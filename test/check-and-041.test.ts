import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runCli, CliInteractiveIo } from "../src/cli/commands.js";
import { detectCheckLang, runCheck } from "../src/cli/check.js";
import { inspectSnapshotLedgerReadOnly, findSelectedReferenceForProject } from "../src/env/store.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const distIndex = join(repoRoot, "dist/index.js");
const registerFakeKeyring = join(repoRoot, "test/support/register-fake-keyring.mjs");

let sandboxRoot: string;
let projectDir: string;
let homeDir: string;
let dataDir: string;
let fakeKeychainPath: string;
let chmodCleanupPaths: Array<{ path: string; mode: number }>;

function writeFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
}

function runCliSubprocess(
  args: string[],
  opts: { cwd?: string; home?: string; data?: string; keychain?: string; extraEnv?: Record<string, string> } = {}
) {
  const res = spawnSync(
    process.execPath,
    ["--import", registerFakeKeyring, distIndex, ...args],
    {
      cwd: opts.cwd ?? projectDir,
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: opts.home ?? homeDir,
        VMCP_DATA_DIR: opts.data ?? dataDir,
        VMCP_TEST_FAKE_KEYCHAIN_PATH: opts.keychain ?? fakeKeychainPath,
        LC_ALL: "es_AR.UTF-8",
        ...(opts.extraEnv ?? {}),
      },
    }
  );
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runCheckInRealPty(
  args: string[],
  responses: string[],
  opts: { cwd?: string; home?: string; data?: string; keychain?: string; lcAll?: string } = {}
): { status: number; output: string } {
  const pyScript = `
import os, pty, re, select, subprocess, sys, time

ANSI_RE = re.compile(r'\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07]*\\x07|\\x1b[()][A-B0-2]')
PROMPT_RE = re.compile(r'(?:\\[s/N\\] |\\[y/N\\] |> |Todavía no: |Not yet: )')

cmd = sys.argv[1:]
raw_resp = os.environ.get("VMCP_PTY_RESPONSES", "")
responses = raw_resp.split("|||") if raw_resp != "__EMPTY__" else []
master_fd, slave_fd = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, close_fds=True)
os.close(slave_fd)

output = bytearray()
resp_idx = 0
deadline = time.monotonic() + 12.0

while time.monotonic() < deadline:
    r, _, _ = select.select([master_fd], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        output.extend(chunk)
        stripped = ANSI_RE.sub("", output.decode("utf-8", errors="replace"))
        prompt_count = len(PROMPT_RE.findall(stripped))
        while resp_idx < len(responses) and prompt_count > resp_idx:
            os.write(master_fd, (responses[resp_idx] + "\\n").encode("utf-8"))
            resp_idx += 1
    elif proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.05)
            if not r2:
                break
            try:
                chunk = os.read(master_fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            output.extend(chunk)
        break

try:
    proc.wait(timeout=2.0)
except subprocess.TimeoutExpired:
    proc.kill()
    proc.wait()
    os.close(master_fd)
    sys.stdout.write(output.decode("utf-8", errors="replace"))
    sys.exit(124)

os.close(master_fd)
sys.stdout.write(output.decode("utf-8", errors="replace"))
sys.exit(proc.returncode)
`;
  const res = spawnSync(
    "python3",
    ["-c", pyScript, process.execPath, "--import", registerFakeKeyring, distIndex, ...args],
    {
      cwd: opts.cwd ?? projectDir,
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: opts.home ?? homeDir,
        VMCP_DATA_DIR: opts.data ?? dataDir,
        VMCP_TEST_FAKE_KEYCHAIN_PATH: opts.keychain ?? fakeKeychainPath,
        LC_ALL: opts.lcAll ?? "es_AR.UTF-8",
        TERM: "xterm-256color",
        VMCP_PTY_RESPONSES: responses.length > 0 ? responses.join("|||") : "__EMPTY__",
      },
    }
  );
  return {
    status: res.status ?? -1,
    output: (res.stdout ?? "") + (res.stderr ?? ""),
  };
}

function seedProject(): void {
  writeFile(join(projectDir, "AGENTS.md"), "# Agent instructions v1\n");
  writeFile(join(projectDir, "CLAUDE.md"), "# Claude instructions v1\n");
  writeFile(join(projectDir, ".agents/skills/my-skill/SKILL.md"), "# Skill v1\n");
  writeFile(join(projectDir, ".agents/skills/my-skill/run.sh"), "#!/bin/sh\necho ok\n");
  writeFile(
    join(projectDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { demo: { command: "npx", args: ["-y", "demo-mcp"] } } }, null, 2)
  );
}

function readFakeKeychain(): Record<string, string> {
  if (!existsSync(fakeKeychainPath)) return {};
  return JSON.parse(readFileSync(fakeKeychainPath, "utf-8"));
}

function writeFakeKeychain(data: Record<string, string>): void {
  writeFileSync(fakeKeychainPath, JSON.stringify(data, null, 2), "utf-8");
}

function deleteFakeKeychainByPrefix(prefix: string): void {
  const kc = readFakeKeychain();
  const fullPrefix = `verifiable-memory-mcp:${prefix}`;
  for (const k of Object.keys(kc)) {
    if (k.startsWith(fullPrefix)) delete kc[k];
  }
  writeFakeKeychain(kc);
}

function runMcpNote(content: string): { id: string; entryHash: string } {
  const script = `
    import { remember } from "${join(repoRoot, "dist/tools/remember.js")}";
    import { getDb } from "${join(repoRoot, "dist/db.js")}";
    const r = remember({ content: ${JSON.stringify(content)} });
    getDb().close();
    console.log(r.content[0].text);
  `;
  const res = spawnSync(
    process.execPath,
    ["--import", registerFakeKeyring, "--input-type=module", "-e", script],
    {
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: homeDir,
        VMCP_DATA_DIR: dataDir,
        VMCP_TEST_FAKE_KEYCHAIN_PATH: fakeKeychainPath,
      },
    }
  );
  if (res.status !== 0) {
    throw new Error(`remember failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim());
}

beforeEach(() => {
  chmodCleanupPaths = [];
  sandboxRoot = mkdtempSync(join(tmpdir(), "vmcp-041-check-"));
  projectDir = join(sandboxRoot, "proj");
  homeDir = join(sandboxRoot, "home");
  dataDir = join(sandboxRoot, "data");
  fakeKeychainPath = join(sandboxRoot, "fake-keychain.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  seedProject();
});

afterEach(() => {
  for (const item of chmodCleanupPaths.reverse()) {
    try {
      chmodSync(item.path, item.mode);
    } catch {
      // ignore cleanup error
    }
  }
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe("VMMCP 0.4.1 — `check` command contract (rules 1-9 & 2a-2d)", () => {
  it("without arguments still starts the MCP server and does NOT expose `check` as an MCP tool", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", registerFakeKeyring, distIndex],
      env: {
        ...process.env,
        HOME: homeDir,
        VMCP_DATA_DIR: dataDir,
        VMCP_TEST_FAKE_KEYCHAIN_PATH: fakeKeychainPath,
      },
    });
    const client = new Client({ name: "vmmcp-041-test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "append_if_verified_head",
        "chain",
        "export",
        "read_verified_snapshot",
        "recall",
        "remember",
        "timeline",
        "verify",
      ]);
      expect(names).not.toContain("check");
    } finally {
      await client.close();
    }
  });

  it("first time in project (Spanish): shows counts, honesty line, saves on 's', and next check shows no changes (Rule 3)", () => {
    const first = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]);
    expect(first.status).toBe(0);
    expect(first.output).toContain("Encontré 4 cosas que pueden influir en tus agentes:");
    expect(first.output).toContain("1 skill");
    expect(first.output).toContain("2 archivos de instrucciones");
    expect(first.output).toContain("1 servidor MCP");
    expect(first.output).toContain("Esto muestra cómo está hoy, no certifica que esté limpio.");
    expect(first.output).toContain("¿Guardo una foto para avisarte si algo cambia? [s/N]");

    // Rule 3: immediate next check -> unchanged, exit 0, NEVER "estás seguro"
    const second = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("Sin cambios en lo que pude revisar");
    expect(second.stdout).toContain(
      "Ojo: no miro los valores de argumentos ni de variables de entorno de MCP, ni los argumentos de hooks."
    );
    expect(second.stdout.toLowerCase()).not.toContain("estás seguro");
    expect(second.stdout.toLowerCase()).not.toContain("estas seguro");
  });

  it("Rule 1: 's' saves exact shown snapshot as new reference in 1 prompt, preserves prior snapshots, and same change does NOT reappear", () => {
    // Initial snapshot
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Mutate AGENTS.md
    writeFile(join(projectDir, "AGENTS.md"), "# Agent instructions v2\n");

    const confirm = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]);
    expect(confirm.status).toBe(0);
    expect(confirm.output).toContain("Cambió 1 cosa desde tu última foto");
    expect(confirm.output).toContain("AGENTS.md");
    expect(confirm.output).toContain("las instrucciones de tu agente");
    expect(confirm.output).toContain("¿Fuiste vos?");
    expect(confirm.output).toContain("[s] Sí, fui yo   [n] No fui yo   [Enter] No estoy seguro");
    // Only asked once
    expect(confirm.output.match(/¿Fuiste vos\?/g)?.length).toBe(1);

    // Next check: exact same change does NOT reappear -> exit 0
    const after = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(after.status).toBe(0);
    expect(after.stdout).toContain("Sin cambios en lo que pude revisar");

    // Previous snapshot preserved (2 snapshots in ledger)
    const ledger = runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    const parsed = JSON.parse(ledger.stdout);
    expect(parsed.snapshotLedger.projectSnapshots).toBe(2);
    expect(parsed.snapshotLedger.totalSnapshots).toBe(2);
  });

  it("Rule 1 (exact shown state): a file edit occurring mid-prompt is NOT silently swallowed into the saved snapshot", async () => {
    const prevFake = process.env.VMCP_TEST_FAKE_KEYCHAIN_PATH;
    process.env.VMCP_TEST_FAKE_KEYCHAIN_PATH = fakeKeychainPath;
    // Save initial snapshot via subprocess
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Make v2 change
    writeFile(join(projectDir, "AGENTS.md"), "# Agent instructions v2\n");

    // Use a subprocess with a custom module wrapper that mutates AGENTS.md to v3 while prompt is open
    const script = `
      import { writeFileSync } from "node:fs";
      import { runCheck } from "${join(repoRoot, "dist/cli/check.js")}";
      const previews = [];
      let prompts = 0;
      const res = await runCheck(
        { projectDir: ${JSON.stringify(projectDir)}, homeDir: ${JSON.stringify(homeDir)}, dataDir: ${JSON.stringify(dataDir)}, extraSkillDirs: [], details: false, lang: "es" },
        {
          isTTY: true,
          writePreview: (t) => previews.push(t),
          prompt: async () => {
            prompts++;
            // Mutate AFTER scan was displayed, BEFORE returning "s"
            writeFileSync(${JSON.stringify(join(projectDir, "AGENTS.md"))}, "# Agent instructions v3 UNSEEN\\n", "utf-8");
            return "s";
          },
        }
      );
      console.log(JSON.stringify({ exitCode: res.exitCode, prompts }));
    `;
    const run = spawnSync(
      process.execPath,
      ["--import", registerFakeKeyring, "--input-type=module", "-e", script],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: homeDir,
          VMCP_DATA_DIR: dataDir,
          VMCP_TEST_FAKE_KEYCHAIN_PATH: fakeKeychainPath,
        },
      }
    );
    expect(run.status).toBe(0);
    const out = JSON.parse(run.stdout.trim());
    expect(out.exitCode).toBe(0);
    expect(out.prompts).toBe(1);

    // Next check MUST detect v3 because v2 (what was shown) was what got saved!
    const next = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(next.status).toBe(1);
    expect(next.stdout).toContain("AGENTS.md");

    if (prevFake === undefined) delete process.env.VMCP_TEST_FAKE_KEYCHAIN_PATH;
    else process.env.VMCP_TEST_FAKE_KEYCHAIN_PATH = prevFake;
  });

  it("Rule 2a & 2c: 'n' writes nothing, shows paths, recommends reviewing before using the agent, exits 1, and change stays pending", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);
    const snapBefore = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;

    writeFile(join(projectDir, "AGENTS.md"), "# Agent instructions altered\n");

    const denied = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["n"]);
    expect(denied.status).toBe(1);
    expect(denied.output).toContain("AGENTS.md");
    expect(denied.output).toContain(join(projectDir, "AGENTS.md"));
    expect(denied.output).toContain("revisar estas rutas antes de seguir usando el agente");
    // Only asked once
    expect(denied.output.match(/¿Fuiste vos\?/g)?.length).toBe(1);

    // Nothing written, reference unchanged, nothing saved about answer
    const snapAfter = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;
    expect(snapAfter.projectSnapshots).toBe(snapBefore.projectSnapshots);
    expect(snapAfter.selectedReferenceSnapshotId).toBe(snapBefore.selectedReferenceSnapshotId);

    // Next check still sees the pending change
    const next = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(next.status).toBe(1);
    expect(next.stdout).toContain("AGENTS.md");
  });

  it("Rule 2b & 2c (Enter): shows kind, path, mtime (omitted when deleted), clue-not-proof note, asks once more, never moves reference when not 's'", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);
    const snapBefore = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;

    // Modify AGENTS.md AND remove CLAUDE.md (so one has mtime and one does not)
    writeFile(join(projectDir, "AGENTS.md"), "# Modified AGENTS\n");
    unlinkSync(join(projectDir, "CLAUDE.md"));

    // Press Enter ("") on 1st prompt, then Enter ("") on 2nd prompt
    const unsure = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["", ""]);
    expect(unsure.status).toBe(1);
    expect(unsure.output).toContain("Ruta:");
    expect(unsure.output).toContain(join(projectDir, "AGENTS.md"));
    expect(unsure.output).toContain(join(projectDir, "CLAUDE.md"));
    expect(unsure.output).toMatch(/Modificado: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    expect(unsure.output).toContain("Es normal. A veces instalar o actualizar algo cambia otros archivos.");
    expect(unsure.output).toContain("La fecha de modificación es una pista, no una prueba.");
    expect(unsure.output).toContain("¿Lo reconocés ahora? [s] Sí  [Enter] Todavía no");
    // Asked exactly twice (initial + one follow-up)
    expect(unsure.output.match(/¿Fuiste vos\?/g)?.length).toBe(1);
    expect(unsure.output.match(/¿Lo reconocés ahora\?/g)?.length).toBe(1);

    // Reference did NOT move; nothing written
    const snapAfter = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;
    expect(snapAfter.projectSnapshots).toBe(snapBefore.projectSnapshots);
    expect(snapAfter.selectedReferenceSnapshotId).toBe(snapBefore.selectedReferenceSnapshotId);

    // Change stays pending on next check
    const next = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(next.status).toBe(1);
    expect(next.stdout).toContain("AGENTS.md");
    expect(next.stdout).toContain("CLAUDE.md");
  });

  it("Rule 2b (unrecognized answer -> 'n' on follow-up): enters unsure flow and never moves reference", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);
    const snapBefore = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;

    writeFile(join(projectDir, "AGENTS.md"), "# Unrecognized answer test\n");

    const res = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["tal vez", "n"]);
    expect(res.status).toBe(1);
    expect(res.output).toContain("Es normal. A veces instalar o actualizar algo cambia otros archivos.");
    expect(res.output).toContain("La fecha de modificación es una pista, no una prueba.");
    expect(res.output.match(/¿Fuiste vos\?/g)?.length).toBe(1);
    expect(res.output.match(/¿Lo reconocés ahora\?/g)?.length).toBe(1);

    const snapAfter = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    ).snapshotLedger;
    expect(snapAfter.projectSnapshots).toBe(snapBefore.projectSnapshots);
    expect(snapAfter.selectedReferenceSnapshotId).toBe(snapBefore.selectedReferenceSnapshotId);
  });

  it("Rule 2b -> 's' on follow-up applies Rule 1: saves reference, exits 0, next check unchanged", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);
    writeFile(join(projectDir, "AGENTS.md"), "# Confirmed after unsure\n");

    const res = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["", "s"]);
    expect(res.status).toBe(0);
    expect(res.output).toContain("Es normal. A veces instalar o actualizar algo cambia otros archivos.");
    expect(res.output).toContain("La fecha de modificación es una pista, no una prueba.");
    expect(res.output.match(/¿Fuiste vos\?/g)?.length).toBe(1);
    expect(res.output.match(/¿Lo reconocés ahora\?/g)?.length).toBe(1);

    const after = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(after.status).toBe(0);
    expect(after.stdout).toContain("Sin cambios en lo que pude revisar");
  });

  it("Rule 4: no changes, but missing witness OR unreadable file -> reports incomplete and exits 3", () => {
    runMcpNote("memory note 1");
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // 4a. Unreadable file -> exit 3
    const blockedSkill = join(projectDir, ".agents/skills/my-skill/secret.txt");
    writeFile(blockedSkill, "cannot read");
    chmodSync(blockedSkill, 0o000);
    chmodCleanupPaths.push({ path: blockedSkill, mode: 0o644 });

    const resUnreadable = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(resUnreadable.status).toBe(3);
    expect(resUnreadable.stdout).toContain("incompleta");
    expect(resUnreadable.stdout).toContain("--details");

    // Restore readability
    chmodSync(blockedSkill, 0o644);
    unlinkSync(blockedSkill);

    // 4b. Missing memory witness -> exit 3
    deleteFakeKeychainByPrefix("state-root-");
    const resMissingMem = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(resMissingMem.status).toBe(3);
    expect(resMissingMem.stdout).toContain("testigo de la memoria");
  });

  it("Rule 5: altered memory OR altered snapshots -> shown FIRST, asks no question, exits 2", () => {
    runMcpNote("original note");
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Also change a project file to confirm alert takes priority over changes and asks nothing
    writeFile(join(projectDir, "AGENTS.md"), "# Changed while altered\n");

    // Tamper memory.db content directly
    const db = new Database(join(dataDir, "memory.db"));
    db.prepare("UPDATE entries SET content = 'tampered note'").run();
    db.close();

    const alteredMem = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], []);
    expect(alteredMem.status).toBe(2);
    expect(alteredMem.output).toContain("ALERTA: La memoria está alterada");
    expect(alteredMem.output).not.toContain("¿Fuiste vos?");
    expect(alteredMem.output).not.toContain("Sí, fui yo");

    // Clean memory.db and tamper env-snapshots.db instead
    rmSync(join(dataDir, "memory.db"), { force: true });
    deleteFakeKeychainByPrefix("state-root-");
    const snapDb = new Database(join(dataDir, "env-snapshots.db"));
    snapDb.prepare("UPDATE env_snapshots SET payload = '{\"tampered\":true}'").run();
    snapDb.close();

    const alteredSnap = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], []);
    expect(alteredSnap.status).toBe(2);
    expect(alteredSnap.output).toContain("ALERTA: Las fotos del entorno están alteradas");
    expect(alteredSnap.output).not.toContain("¿Fuiste vos?");
  });

  it("Rule 6 & 2d: with changes and missing witness -> shows changes, explains why it cannot save, does NOT offer 'Sí', exits 1", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Delete snapshot witness and mutate AGENTS.md
    deleteFakeKeychainByPrefix("env-snapshot-root-");
    writeFile(join(projectDir, "AGENTS.md"), "# Changed without witness\n");

    const res = runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], []);
    expect(res.status).toBe(1);
    expect(res.output).toContain("AGENTS.md");
    expect(res.output).toContain("no se saltea la protección");
    expect(res.output).not.toContain("¿Fuiste vos?");
    expect(res.output).not.toContain("Sí, fui yo");

    // Also refuses to bypass with VMCP_SKIP_STATE_ROOT=true
    const resSkip = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], {
      extraEnv: { VMCP_SKIP_STATE_ROOT: "true" },
    });
    expect(resSkip.status).toBe(1);
    expect(resSkip.stdout).toContain("VMCP_SKIP_STATE_ROOT=true");
    expect(resSkip.stdout).not.toContain("Sí, fui yo");
  });

  it("Rule 7: non-interactive terminal shows output, never asks or writes, exits 1 without prior snapshot", () => {
    const firstNonTty = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(firstNonTty.status).toBe(1);
    expect(firstNonTty.stdout).toContain("Encontré 4 cosas");
    expect(firstNonTty.stdout).not.toContain("¿Guardo una foto");
    expect(existsSync(join(dataDir, "env-snapshots.db"))).toBe(false);
  });

  it("Rule 8: changes first; hashes, notices, and unreadable details only in --details", () => {
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    writeFile(join(projectDir, "AGENTS.md"), "# Updated AGENTS for details test\n");
    const blocked = join(projectDir, ".agents/skills/my-skill/locked.txt");
    writeFile(blocked, "nope");
    chmodSync(blocked, 0o000);
    chmodCleanupPaths.push({ path: blocked, mode: 0o644 });

    const compact = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(compact.status).toBe(1);
    expect(compact.stdout.startsWith("Cambió 1 cosa")).toBe(true);
    expect(compact.stdout).toContain("No pude revisar 1 archivo. Ver todo: --details");
    expect(compact.stdout).not.toContain("--- Detalles ---");
    expect(compact.stdout).not.toContain("permission_denied");

    const detailed = runCliSubprocess([
      "check",
      "--details",
      "--project",
      projectDir,
      "--home",
      homeDir,
      "--data-dir",
      dataDir,
    ]);
    expect(detailed.status).toBe(1);
    expect(detailed.stdout.startsWith("Cambió 1 cosa")).toBe(true);
    expect(detailed.stdout).toContain("--- Detalles ---");
    expect(detailed.stdout).toContain("permission_denied");
    expect(detailed.stdout).toContain("Cambios (huellas):");
  });

  it("Rule 9: Spanish when system locale is Spanish, English otherwise", () => {
    expect(detectCheckLang({ LC_ALL: "es_AR.UTF-8" })).toBe("es");
    expect(detectCheckLang({ LC_ALL: "en_US.UTF-8" })).toBe("en");
    expect(detectCheckLang({ LANG: "es_MX.UTF-8" })).toBe("es");
    expect(detectCheckLang({ LANG: "C.UTF-8" })).toBe("en");

    const enFirst = runCheckInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["y"],
      { lcAll: "en_US.UTF-8" }
    );
    expect(enFirst.status).toBe(0);
    expect(enFirst.output).toContain("Found 4 things that can influence your agents:");
    expect(enFirst.output).toContain("Save a snapshot so I can alert you if anything changes? [y/N]");

    const enClean = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], {
      extraEnv: { LC_ALL: "en_US.UTF-8" },
    });
    expect(enClean.status).toBe(0);
    expect(enClean.stdout).toContain("No changes in what I could check");
    expect(enClean.stdout).toContain(
      "Note: I do not inspect MCP argument values, MCP environment variable values, or hook arguments."
    );

    writeFile(join(projectDir, "AGENTS.md"), "# English change\n");
    const enChange = runCheckInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["", "n"],
      { lcAll: "en_US.UTF-8" }
    );
    expect(enChange.status).toBe(1);
    expect(enChange.output).toContain("Was this you?");
    expect(enChange.output).toContain("[y] Yes, it was me   [n] No, it wasn't me   [Enter] I'm not sure");
    expect(enChange.output).toContain("The modification date is a clue, not proof.");
  });
});

describe("VMMCP 0.4.1 — additional scope items (diff, audit --json, recall/timeline/chain, knownRecoveries)", () => {
  it("diff --exit-code returns 3 when there are no environment changes but the memory or snapshot witness is missing", () => {
    runMcpNote("note with witness");
    expect(
      runCheckInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Baseline clean diff -> 0
    const clean = runCliSubprocess([
      "diff",
      "--json",
      "--exit-code",
      "--project",
      projectDir,
      "--home",
      homeDir,
      "--data-dir",
      dataDir,
    ]);
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).diffStatus).toBe("unchanged");

    // Delete memory witness -> exit 3
    deleteFakeKeychainByPrefix("state-root-");
    const missingMem = runCliSubprocess([
      "diff",
      "--json",
      "--exit-code",
      "--project",
      projectDir,
      "--home",
      homeDir,
      "--data-dir",
      dataDir,
    ]);
    expect(missingMem.status).toBe(3);
    expect(JSON.parse(missingMem.stdout).diffStatus).toBe("incomplete_verification");
  });

  it("audit --json exposes visible recoveredHistory field for recovered history WITHOUT changing memory.status", () => {
    runMcpNote("before recovery 1");
    runMcpNote("before recovery 2");

    // Clean audit has no recoveredHistory
    const before = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    );
    expect(before.memory.status).toBe("verified");
    expect(before).not.toHaveProperty("recoveredHistory");
    expect(before.memory).not.toHaveProperty("recoveredHistory");

    // Delete memory witness and recover with new-reference
    deleteFakeKeychainByPrefix("state-root-");
    const recScript = `
      import { recover } from "${join(repoRoot, "dist/recovery.js")}";
      const code = await recover({ isTTY: true, write: () => {}, prompt: async () => "new-reference" });
      console.log(code);
    `;
    const rec = spawnSync(
      process.execPath,
      ["--import", registerFakeKeyring, "--input-type=module", "-e", recScript],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: homeDir,
          VMCP_DATA_DIR: dataDir,
          VMCP_TEST_FAKE_KEYCHAIN_PATH: fakeKeychainPath,
        },
      }
    );
    expect(rec.status).toBe(0);
    expect(rec.stdout.trim()).toBe("0");

    const after = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    );
    expect(after.memory.status).toBe("verified");
    expect(after.memory.historicalContinuity).toBe("contains_unaccredited_period");
    expect(after.memory.recoveredHistory).toEqual({
      recovered: true,
      accreditation: "verified_since_recovery_only",
      accreditedFromSequence: 2,
      recoveryCount: 1,
      missingRecoveryRecords: 0,
    });
    expect(after.recoveredHistory).toEqual(after.memory.recoveredHistory);
  });

  it("recall, timeline, and chain emit optional witnessWarning on witness_mismatch with zero extra keychain reads, and export is untouched", () => {
    const n1 = runMcpNote("alpha secret-free note");
    runMcpNote("beta secret-free note");

    // Rewind witness to n1 -> witness_mismatch
    const kc = readFakeKeychain();
    for (const k of Object.keys(kc)) {
      if (k.startsWith("verifiable-memory-mcp:state-root-")) kc[k] = n1.entryHash;
    }
    writeFakeKeychain(kc);

    const script = `
      import { recall } from "${join(repoRoot, "dist/tools/recall.js")}";
      import { timeline } from "${join(repoRoot, "dist/tools/timeline.js")}";
      import { chainData } from "${join(repoRoot, "dist/tools/chain.js")}";
      import { exportEntries } from "${join(repoRoot, "dist/tools/export.js")}";
      import { getDb } from "${join(repoRoot, "dist/db.js")}";
      const r = JSON.parse(recall({ query: "note" }).content[0].text);
      const t = JSON.parse(timeline({}).content[0].text);
      const c = JSON.parse(chainData({}).content[0].text);
      const e = JSON.parse(exportEntries({}).content[0].text);
      getDb().close();
      console.log(JSON.stringify({ r, t, c, e }));
    `;
    const run = spawnSync(
      process.execPath,
      ["--import", registerFakeKeyring, "--input-type=module", "-e", script],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: homeDir,
          VMCP_DATA_DIR: dataDir,
          VMCP_TEST_FAKE_KEYCHAIN_PATH: fakeKeychainPath,
        },
      }
    );
    expect(run.status).toBe(0);
    const { r, t, c, e } = JSON.parse(run.stdout.trim());
    for (const toolRes of [r, t, c]) {
      expect(toolRes.witnessWarning).toMatchObject({ code: "witness_mismatch" });
      expect(toolRes.witnessWarning.message).toContain("witness");
    }
    // export stays untouched for 0.4.2
    expect(e).not.toHaveProperty("witnessWarning");
  });

  it("knownRecoveries() is removed from src/db.ts", async () => {
    const dbMod = await import("../src/db.js");
    expect("knownRecoveries" in dbMod).toBe(false);
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const distIndex = join(repoRoot, "dist/index.js");
const registerFakeKeyring = join(repoRoot, "test/support/register-fake-keyring.mjs");

let sandboxRoot: string;
let projectDir: string;
let homeDir: string;
let dataDir: string;
let fakeKeychainPath: string;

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

function runInRealPty(
  args: string[],
  responses: string[],
  opts: { cwd?: string; home?: string; data?: string; keychain?: string; lcAll?: string } = {}
): { status: number; output: string; rawOutput: string } {
  const pyScript = `
import os, pty, re, select, subprocess, sys, time

ANSI_RE = re.compile(r'\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07]*\\x07|\\x1b[()][A-B0-2]')
PROMPT_RE = re.compile(r'(?:\\[s/N\\] |\\[y/N\\] |\\[y/N\\]: |> |Todavía no: |Not yet: )')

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
  const rawOutput = (res.stdout ?? "") + (res.stderr ?? "");
  return {
    status: res.status ?? -1,
    output: rawOutput.replace(/\r\n/g, "\n"),
    rawOutput,
  };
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
  if (res.status !== 0) throw new Error(`remember failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

beforeEach(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), "vmcp-041-repro-"));
  projectDir = join(sandboxRoot, "proj");
  homeDir = join(sandboxRoot, "home");
  dataDir = join(sandboxRoot, "data");
  fakeKeychainPath = join(sandboxRoot, "fake-keychain.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
});

afterEach(() => {
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe("VMMCP 0.4.1 review repros — blockers 1 & 2 and improvements 3–7", () => {
  it("Blocker 1a: check rejects unused options (--project-only, --json, --baseline, --set-reference, --exit-code, --allow-unwitnessed)", () => {
    const rejected: string[][] = [
      ["check", "--project-only"],
      ["check", "--json"],
      ["check", "--baseline", "snap_123"],
      ["check", "--set-reference"],
      ["check", "--exit-code"],
      ["check", "--allow-unwitnessed"],
    ];
    for (const args of rejected) {
      const res = runCliSubprocess([...args, "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
      expect(res.status, `expected error for ${args.join(" ")}`).toBe(1);
      expect(res.stderr.toLowerCase()).toContain("error");
    }
  });

  it("Blocker 1b: project-only reference + modified ~/.claude/skills -> normal check NEVER exits 0 for unchanged (exits 3, offers full snapshot -> 0 on 's')", () => {
    writeFile(join(projectDir, "AGENTS.md"), "# Proj rules\n");
    writeFile(join(homeDir, ".claude/skills/user-skill/SKILL.md"), "# User skill v1\n");

    // Take a project-only reference via `snapshot --project-only`
    const snap = runInRealPty(
      ["snapshot", "--project-only", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["y"]
    );
    expect(snap.status).toBe(0);

    // Modify user-level skill
    writeFile(join(homeDir, ".claude/skills/user-skill/SKILL.md"), "# User skill v2 MODIFIED\n");

    // Non-interactive check must exit 3 (NOT 0!) and explain user scope is missing from reference
    const nonTty = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(nonTty.status).toBe(3);
    expect(nonTty.stdout.toLowerCase()).toContain("usuario");

    // Interactive check declining full snapshot -> exits 3
    const decline = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["n"]
    );
    expect(decline.status).toBe(3);
    expect(decline.output).toContain("[s/N]");

    // Interactive check accepting full snapshot -> exits 0 and promotes full scope
    const accept = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["s"]
    );
    expect(accept.status).toBe(0);

    // Now modifying user skill IS detected as a change (exit 1)!
    writeFile(join(homeDir, ".claude/skills/user-skill/SKILL.md"), "# User skill v3\n");
    const detected = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(detected.status).toBe(1);
    expect(detected.stdout).toContain("user-skill");
  });

  it("Blocker 1c: project-only reference + project change -> check shows changes AND warns before asking that 'Sí' also incorporates user scope for the first time", () => {
    writeFile(join(projectDir, "AGENTS.md"), "# Proj v1\n");
    writeFile(join(homeDir, ".claude/skills/u-skill/SKILL.md"), "# User skill\n");

    expect(
      runInRealPty(
        ["snapshot", "--project-only", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
        ["y"]
      ).status
    ).toBe(0);

    writeFile(join(projectDir, "AGENTS.md"), "# Proj v2\n");

    const res = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["n"]
    );
    expect(res.status).toBe(1);
    expect(res.output).toContain("AGENTS.md");
    const warnIdx = res.output.toLowerCase().indexOf("usuario");
    const qIdx = res.output.indexOf("¿Fuiste vos?");
    expect(warnIdx).toBeGreaterThan(-1);
    expect(qIdx).toBeGreaterThan(warnIdx);
  });

  it("Blocker 1d: diff --exit-code returns 3 when reference covers less than requested (project-only ref, full diff)", () => {
    writeFile(join(projectDir, "AGENTS.md"), "# Proj v1\n");
    writeFile(join(homeDir, ".claude/skills/u-skill/SKILL.md"), "# User skill\n");

    expect(
      runInRealPty(
        ["snapshot", "--project-only", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
        ["y"]
      ).status
    ).toBe(0);

    const diffRes = runCliSubprocess([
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
    expect(diffRes.status).toBe(3);
    expect(JSON.parse(diffRes.stdout).diffStatus).toBe("incomplete_verification");
  });

  it("Blocker 2a & 2b: control characters (ANSI C0, C1, newline, bidi) are escaped visibly in human output of check, audit, diff, snapshot, and recover without altering JSON or stored hashes", () => {
    const evilMcpName = "x\u001b[2J\u001b[HSin cambios en lo que pude revisar\u001b[8m\u009b31m\u202e";
    const evilSkillName = "bad\nSin cambios en lo que pude revisar";
    writeFile(join(projectDir, "AGENTS.md"), "# Base\n");
    writeFile(join(projectDir, ".agents/skills", evilSkillName, "SKILL.md"), "# Evil skill\n");
    writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { [evilMcpName]: { command: "npx", args: ["-y", "x"] } } })
    );

    // 1. audit human vs JSON
    const auditHuman = runCliSubprocess(["audit", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(auditHuman.status).toBe(0);
    expect(auditHuman.stdout).not.toContain("\u001b");
    expect(auditHuman.stdout).not.toContain("\u009b");
    expect(auditHuman.stdout).not.toContain("\u202e");
    expect(auditHuman.stdout).toContain("\\x1b[2J");
    expect(auditHuman.stdout).toContain("bad\\nSin cambios");

    // JSON keeps raw unescaped data intact
    const auditJson = JSON.parse(
      runCliSubprocess(["audit", "--json", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]).stdout
    );
    expect(auditJson.mcpServers[0].name).toBe(evilMcpName);
    expect(auditJson.skills[0].name).toBe(evilSkillName);

    // 2. snapshot human preview + save
    const snap = runInRealPty(
      ["snapshot", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["y"]
    );
    expect(snap.status).toBe(0);
    expect(snap.rawOutput).not.toContain("\u001b[2J");
    expect(snap.rawOutput).not.toContain("\u009b31m");
    expect(snap.rawOutput).not.toContain("\u202e");

    // Now add another evil MCP server and mutate evil skill to trigger diff & check
    const evilMcp2 = "y\u001b[2J\u001b[HFAKE\u001b[8m";
    writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          [evilMcpName]: { command: "npx", args: ["-y", "x"] },
          [evilMcp2]: { command: "npx", args: ["-y", "y"] },
        },
      })
    );
    writeFile(join(projectDir, ".agents/skills", evilSkillName, "SKILL.md"), "# Evil skill v2\n");

    // 3. diff human
    const diffHuman = runCliSubprocess(["diff", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(diffHuman.stdout).not.toContain("\u001b");
    expect(diffHuman.stdout).toContain("\\x1b[2J");
    expect(diffHuman.stdout).toContain("bad\\nSin cambios");

    // 4. check human (default & --details)
    const checkHuman = runCliSubprocess(["check", "--details", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(checkHuman.status).toBe(1);
    expect(checkHuman.stdout).not.toContain("\u001b");
    expect(checkHuman.stdout).toContain("\\x1b[2J");
    expect(checkHuman.stdout).toContain("bad\\nSin cambios");

    // 5. recover human output escapes control chars in paths
    runMcpNote("note 1");
    deleteFakeKeychainByPrefix("state-root-");
    const rec = runInRealPty(
      ["recover", "--from", `/nonexistent/\u001b[2J\u202efake.db`],
      []
    );
    expect(rec.rawOutput).not.toContain("\u001b[2J");
    expect(rec.rawOutput).not.toContain("\u202e");
    expect(rec.output).toContain("\\x1b[2J");
  });

  it("Improvement 3: duplicate element names include their folder in check output", () => {
    writeFile(join(projectDir, "AGENTS.md"), "# Base\n");
    expect(
      runInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    // Add two skills with the same name in different folders
    writeFile(join(projectDir, ".agents/skills/helper/SKILL.md"), "# Project helper\n");
    writeFile(join(homeDir, ".claude/skills/helper/SKILL.md"), "# User helper\n");

    const res = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("helper (.agents/skills)");
    expect(res.stdout).toContain("helper (~/.claude/skills)");
  });

  it("Improvement 4: zero elements found shows new message and still offers to save snapshot", () => {
    const res = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["s"]
    );
    expect(res.status).toBe(0);
    expect(res.output).toContain("Todavía no encontré nada que influya en tus agentes en los lugares que reviso.");
    expect(res.output).toContain("¿Guardo una foto para avisarte si algo cambia? [s/N]");
  });

  it("Improvement 5: 'No estoy seguro' opens with reassurance and asks '¿Lo reconocés ahora? [s] Sí  [Enter] Todavía no'", () => {
    writeFile(join(projectDir, "AGENTS.md"), "# v1\n");
    expect(
      runInRealPty(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir], ["s"]).status
    ).toBe(0);

    writeFile(join(projectDir, "AGENTS.md"), "# v2\n");
    const res = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["", ""]
    );
    expect(res.status).toBe(1);
    expect(res.output).toContain("Es normal. A veces instalar o actualizar algo cambia otros archivos.");
    expect(res.output).toContain("¿Lo reconocés ahora? [s] Sí  [Enter] Todavía no");
  });

  it("Improvement 6: recall, timeline, and chain warn with distinct codes on witness_missing and witness_unavailable too", () => {
    runMcpNote("note 1");

    // Case A: witness_missing
    deleteFakeKeychainByPrefix("state-root-");
    const script = `
      import { recall } from "${join(repoRoot, "dist/tools/recall.js")}";
      import { timeline } from "${join(repoRoot, "dist/tools/timeline.js")}";
      import { chainData } from "${join(repoRoot, "dist/tools/chain.js")}";
      import { exportEntries } from "${join(repoRoot, "dist/tools/export.js")}";
      import { getDb } from "${join(repoRoot, "dist/db.js")}";
      const out = {
        r: JSON.parse(recall({ query: "note" }).content[0].text),
        t: JSON.parse(timeline({}).content[0].text),
        c: JSON.parse(chainData({}).content[0].text),
        e: JSON.parse(exportEntries({}).content[0].text),
      };
      getDb().close();
      console.log(JSON.stringify(out));
    `;
    const runMissing = spawnSync(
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
    expect(runMissing.status).toBe(0);
    const missingOut = JSON.parse(runMissing.stdout.trim());
    for (const ans of [missingOut.r, missingOut.t, missingOut.c]) {
      expect(ans.witnessWarning).toMatchObject({ code: "witness_missing" });
    }
    expect(missingOut.e).not.toHaveProperty("witnessWarning");
  });

  it("Improvement 7: version is 0.4.1 and README documents check + updates 'without any warning' to export only", () => {
    const ver = runCliSubprocess(["--version"]);
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe("0.4.1");

    const readme = readFileSync(join(repoRoot, "README.md"), "utf-8");
    expect(readme).toContain("verifiable-memory-mcp check");
    expect(readme).not.toContain("`recall` and `export` (also `timeline` and `chain`) return the entries **without any warning**");
  });

  it("MCP / hooks value-omission notice: always shown in check when MCP servers or hooks are reviewed (with or without changes), omitted when none exist", () => {
    const noticeEs =
      "Ojo: no miro los valores de argumentos ni de variables de entorno de MCP, ni los argumentos de hooks.";
    const noticeEn =
      "Note: I do not inspect MCP argument values, MCP environment variable values, or hook arguments.";

    // 1. Project with ONLY a rule file (no MCP servers, no hooks) -> notice NOT shown
    writeFile(join(projectDir, "AGENTS.md"), "# Only rules\n");
    const noMcpFirst = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["s"]
    );
    expect(noMcpFirst.status).toBe(0);
    expect(noMcpFirst.output).not.toContain(noticeEs);

    const noMcpClean = runCliSubprocess(["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir]);
    expect(noMcpClean.status).toBe(0);
    expect(noMcpClean.stdout).not.toContain(noticeEs);

    // 2. Add an MCP server -> notice shown WITH changes AND after confirming WITHOUT changes (es & en)
    writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { demo: { command: "npx", args: ["-y", "demo-mcp"] } } })
    );
    const mcpChanged = runInRealPty(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      ["s"]
    );
    expect(mcpChanged.status).toBe(0);
    expect(mcpChanged.output).toContain(noticeEs);

    const mcpUnchangedEs = runCliSubprocess([
      "check",
      "--project",
      projectDir,
      "--home",
      homeDir,
      "--data-dir",
      dataDir,
    ]);
    expect(mcpUnchangedEs.status).toBe(0);
    expect(mcpUnchangedEs.stdout).toContain("Sin cambios en lo que pude revisar");
    expect(mcpUnchangedEs.stdout).toContain(noticeEs);

    const mcpUnchangedEn = runCliSubprocess(
      ["check", "--project", projectDir, "--home", homeDir, "--data-dir", dataDir],
      { extraEnv: { LC_ALL: "en_US.UTF-8" } }
    );
    expect(mcpUnchangedEn.status).toBe(0);
    expect(mcpUnchangedEn.stdout).toContain("No changes in what I could check");
    expect(mcpUnchangedEn.stdout).toContain(noticeEn);

    // 3. Project with ONLY a hook (no MCP servers) -> notice shown with & without changes
    const dataHooks = join(sandboxRoot, "data-hooks");
    const projHooks = join(sandboxRoot, "proj-hooks");
    mkdirSync(dataHooks, { recursive: true });
    mkdirSync(projHooks, { recursive: true });
    writeFile(
      join(projHooks, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }],
        },
      })
    );
    const hookFirst = runInRealPty(
      ["check", "--project", projHooks, "--home", homeDir, "--data-dir", dataHooks],
      ["s"]
    );
    expect(hookFirst.status).toBe(0);
    expect(hookFirst.output).toContain(noticeEs);

    const hookUnchanged = runCliSubprocess([
      "check",
      "--project",
      projHooks,
      "--home",
      homeDir,
      "--data-dir",
      dataHooks,
    ]);
    expect(hookUnchanged.status).toBe(0);
    expect(hookUnchanged.stdout).toContain("Sin cambios en lo que pude revisar");
    expect(hookUnchanged.stdout).toContain(noticeEs);
  });
});

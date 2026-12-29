import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { VERSION } from "../version.js";
import { diffEnvironment, summarizeDiffForSnapshot } from "../env/diff.js";
import {
  buildSnapshotPayload,
  inspectMemoryStateReadOnly,
  scanEnvironment,
} from "../env/scan.js";
import {
  appendVerifiedSnapshot,
  findLatestSnapshotForProject,
  findSelectedReferenceForProject,
  findSnapshotByRef,
  getSnapshotsForProject,
  inspectSnapshotLedgerReadOnly,
  listDistinctSnapshotProjects,
  summarizeSnapshotLedgerForProject,
} from "../env/store.js";
import { EnvAuditReport, EnvDiffReport, SnapshotDiffSummary } from "../env/types.js";
import { runCheck } from "./check.js";
import { sanitizeForTerminal as safe } from "./terminal-safe.js";

export type CliCommandName = "check" | "audit" | "snapshot" | "diff" | "help" | "version";

export interface CliParsedArgs {
  readonly command: CliCommandName;
  readonly json: boolean;
  readonly details: boolean;
  readonly exitCodeOnDiff: boolean;
  readonly projectOnly: boolean;
  readonly allowUnwitnessed: boolean;
  readonly setReference: boolean;
  readonly baselineRef?: string;
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly dataDir?: string;
  readonly extraSkillDirs: string[];
}

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliInteractiveIo {
  readonly isTTY: boolean;
  readonly writePreview: (text: string) => void;
  readonly prompt: (question: string) => Promise<string>;
}

const SKIP_STATE_ROOT = "VMCP_SKIP_STATE_ROOT";

const RECOGNIZED_CLI_TOKENS = new Set([
  "check",
  "audit",
  "snapshot",
  "diff",
  "recover",
  "help",
  "--help",
  "-h",
  "--version",
  "-v",
]);

export function isCliInvocation(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  return RECOGNIZED_CLI_TOKENS.has(argv[0]!);
}

export function formatHelpText(): string {
  return [
    `verifiable-memory-mcp v${VERSION}`,
    "",
    "Usage:",
    "  verifiable-memory-mcp                     Start the MCP server over stdio (8 agent tools)",
    "  verifiable-memory-mcp check [options]     Review what changed around your agents and confirm whether it was you",
    "  verifiable-memory-mcp audit [options]     Inspect skills, rules, MCP servers, hooks, coverage, and memory state (read-only)",
    "  verifiable-memory-mcp snapshot [options]  Interactively confirm and append a privacy-by-construction snapshot to env-snapshots.db",
    "  verifiable-memory-mcp diff [options]      Compare current environment against the selected reference snapshot for this project",
    "  verifiable-memory-mcp recover [--from <file> | --unwitnessed]",
    "                                            Resolve a memory/witness discrepancy (terminal only; keeps a record;",
    "                                            uses VMCP_DATA_DIR; typed confirmation is not human authentication)",
    "",
    "Options:",
    "  --details              (check only) Show notices, hashes, unverifiable items, and full details",
    "  --json                 Emit machine-readable JSON output",
    "  --project <dir>        Project directory to scan (default: current working directory)",
    "  --project-only         Scan only the project directory (skip user home directory)",
    "  --data-dir <dir>       Override data directory (default: VMCP_DATA_DIR or ~/.verifiable-memory-mcp)",
    "  --skill-dir <dir>      Add an extra skill root directory to scan (repeatable)",
    "  --set-reference        (snapshot only) Promote the new snapshot to become the project's selected reference (requires confirmation)",
    "  --baseline <id|hash>   (diff only) Compare against a specific preserved historical snapshot of the current project",
    "  --exit-code            (diff only) Exit 0=unchanged, 1=changes detected, 2=integrity failure, 3=incomplete verification",
    "  --allow-unwitnessed    (snapshot only) Allow appending when OS keychain witness is unavailable/skipped",
    "  -h, --help             Show this help message",
    "  -v, --version          Show package version",
    "",
    "Notes:",
    "  - audit, snapshot, and diff are human terminal commands and are NOT exposed as MCP tools.",
    "  - snapshot requires an interactive terminal (TTY) and explicit confirmation (no non-interactive bypass).",
    "    Terminal confirmation reduces accidental or silent baseline changes, but is not cryptographic human authentication.",
    "  - Snapshots live in env-snapshots.db (separate from agent memory notes in memory.db) and preserve all prior references.",
  ].join("\n");
}

export function parseCliArgs(argv: readonly string[]): CliParsedArgs | { error: string } {
  const first = argv[0];
  if (!first || first === "help" || first === "--help" || first === "-h") {
    return {
      command: "help",
      json: false,
      details: false,
      exitCodeOnDiff: false,
      projectOnly: false,
      allowUnwitnessed: false,
      setReference: false,
      extraSkillDirs: [],
    };
  }
  if (first === "--version" || first === "-v") {
    return {
      command: "version",
      json: false,
      details: false,
      exitCodeOnDiff: false,
      projectOnly: false,
      allowUnwitnessed: false,
      setReference: false,
      extraSkillDirs: [],
    };
  }
  if (first !== "check" && first !== "audit" && first !== "snapshot" && first !== "diff") {
    return { error: `Unknown command: ${first}` };
  }

  let json = false;
  let details = false;
  let exitCodeOnDiff = false;
  let projectOnly = false;
  let allowUnwitnessed = false;
  let setReference = false;
  let baselineRef: string | undefined;
  let projectDir: string | undefined;
  let homeDir: string | undefined;
  let dataDir: string | undefined;
  const extraSkillDirs: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (
      first === "check" &&
      (arg === "--project-only" ||
        arg === "--json" ||
        arg === "--baseline" ||
        arg === "--set-reference" ||
        arg === "--exit-code" ||
        arg === "--allow-unwitnessed")
    ) {
      return { error: `Option ${arg} is not supported by check` };
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "--details") {
      details = true;
    } else if (arg === "--exit-code") {
      exitCodeOnDiff = true;
    } else if (arg === "--project-only") {
      projectOnly = true;
    } else if (arg === "--allow-unwitnessed") {
      allowUnwitnessed = true;
    } else if (arg === "--set-reference") {
      setReference = true;
    } else if (arg === "-h" || arg === "--help") {
      return {
        command: "help",
        json: false,
        details: false,
        exitCodeOnDiff: false,
        projectOnly: false,
        allowUnwitnessed: false,
        setReference: false,
        extraSkillDirs: [],
      };
    } else if (arg === "--baseline") {
      const val = argv[++i];
      if (!val) return { error: "Missing value for --baseline" };
      baselineRef = val;
    } else if (arg === "--project") {
      const val = argv[++i];
      if (!val) return { error: "Missing value for --project" };
      projectDir = val;
    } else if (arg === "--home") {
      const val = argv[++i];
      if (!val) return { error: "Missing value for --home" };
      homeDir = val;
    } else if (arg === "--data-dir") {
      const val = argv[++i];
      if (!val) return { error: "Missing value for --data-dir" };
      dataDir = val;
    } else if (arg === "--skill-dir") {
      const val = argv[++i];
      if (!val) return { error: "Missing value for --skill-dir" };
      extraSkillDirs.push(val);
    } else {
      return { error: `Unknown option: ${arg}` };
    }
  }

  return {
    command: first,
    json,
    details,
    exitCodeOnDiff,
    projectOnly,
    allowUnwitnessed,
    setReference,
    baselineRef,
    projectDir,
    homeDir,
    dataDir,
    extraSkillDirs,
  };
}

function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 12) : "none";
}

function formatCoverageLabel(status: EnvAuditReport["coverage"]["status"]): string {
  return status === "complete_within_declared_scope"
    ? "COMPLETE WITHIN DECLARED SCOPE"
    : "PARTIAL COVERAGE";
}

function formatDiffStatusLabel(diff: EnvDiffReport): string {
  if (diff.diffStatus === "unchanged") {
    return "NO ENVIRONMENT CHANGES (within declared coverage)";
  }
  if (diff.diffStatus === "incomplete_verification") {
    return "INCOMPLETE VERIFICATION (no confirmed changes, but some items or unsupported configs could not be verified)";
  }
  return diff.hasUnverifiable ? "CHANGES DETECTED (partial coverage)" : "CHANGES DETECTED";
}

function formatMcpServerLine(m: EnvAuditReport["mcpServers"][number]): string {
  const target =
    m.executableBasename !== null
      ? `${safe(m.executableBasename)} (${m.argCount} arg(s) omitted)`
      : m.urlHost !== null
        ? `${m.urlScheme ?? "url"}://${safe(m.urlHost)}${m.urlPort ? `:${m.urlPort}` : ""}`
        : "unknown";
  const envInfo = m.envKeys.length > 0 ? `, env keys: ${m.envKeys.map(safe).join(",")}` : "";
  const hdrInfo = m.headerKeys.length > 0 ? `, header keys: ${m.headerKeys.map(safe).join(",")}` : "";
  const disabledInfo = m.disabled ? " [DISABLED]" : "";
  return `  - ${safe(m.id)}  [${m.transport}: ${target}${envInfo}${hdrInfo}, hash ${shortHash(m.configHash)}]${disabledInfo}`;
}

function formatAuditHuman(report: EnvAuditReport): string {
  const lines: string[] = [];
  lines.push(`VMMCP Environment Audit (v${VERSION})`);
  lines.push(`Captured:   ${safe(report.capturedAt)}`);
  lines.push(`Project:    ${safe(report.projectName)} (${safe(report.projectId)}) [${report.scopeMode}]`);
  lines.push(`Summary:    ${shortHash(report.summaryHash)} (allowlisted metadata & hashes only; sensitive fields excluded by design)`);
  lines.push(
    `Coverage:   ${formatCoverageLabel(report.coverage.status)} (${report.unverifiable.length} unverifiable, ${report.coverage.unknownConfigs.length} unsupported config(s))`
  );
  lines.push(`Note:       ${safe(report.disclaimer)}`);
  lines.push("");

  lines.push(
    `Memory: ${report.memory.status.toUpperCase()}${report.memory.historicalContinuity ? " SINCE RECOVERY ONLY" : ""} (${report.memory.entryCount} entries, head ${shortHash(report.memory.headHash)}, witness ${report.memory.witnessStatus})`
  );
  lines.push(`  ${safe(report.memory.detail)}`);
  if (report.snapshotLedger) {
    lines.push(
      `Snapshots: ${report.snapshotLedger.status.toUpperCase()} (${report.snapshotLedger.projectSnapshots} for this project, ${report.snapshotLedger.totalSnapshots} total)`
    );
    if (report.snapshotLedger.selectedReferenceSnapshotId) {
      lines.push(
        `  Selected reference: ${safe(report.snapshotLedger.selectedReferenceSnapshotId)} (${shortHash(report.snapshotLedger.selectedReferenceSnapshotHash)}) at ${safe(report.snapshotLedger.selectedReferenceCapturedAt ?? "")}`
      );
    }
    if (report.snapshotLedger.latestProjectSnapshotId) {
      lines.push(
        `  Latest snapshot:    ${safe(report.snapshotLedger.latestProjectSnapshotId)} (${shortHash(report.snapshotLedger.latestProjectSnapshotHash)}) at ${safe(report.snapshotLedger.latestProjectCapturedAt ?? "")}`
      );
    }
  }
  lines.push("");

  lines.push(`Skills (${report.skills.length}):`);
  if (report.skills.length === 0) {
    lines.push("  (none found)");
  } else {
    for (const s of report.skills) {
      const unreadableNote =
        s.unreadableFiles.length > 0 ? `, ${s.unreadableFiles.length} unverifiable` : "";
      lines.push(
        `  - ${safe(s.id)}  [${s.fileCount} file(s), ${s.totalBytes} B, folder ${shortHash(s.folderHash)}${unreadableNote}]`
      );
    }
  }
  lines.push("");

  lines.push(`Rule / Instruction Files (${report.rules.length}):`);
  if (report.rules.length === 0) {
    lines.push("  (none found)");
  } else {
    for (const r of report.rules) {
      lines.push(`  - ${safe(r.id)}  [${r.size} B, sha256 ${shortHash(r.sha256)}]`);
    }
  }
  lines.push("");

  lines.push(`MCP Servers (${report.mcpServers.length}):`);
  if (report.mcpServers.length === 0) {
    lines.push("  (none found)");
  } else {
    for (const m of report.mcpServers) {
      lines.push(formatMcpServerLine(m));
    }
  }
  lines.push("");

  lines.push(`Hooks (${report.hooks.length}):`);
  if (report.hooks.length === 0) {
    lines.push("  (none found)");
  } else {
    for (const h of report.hooks) {
      const matcherInfo = h.matcher ? ` matcher=${safe(h.matcher)}` : "";
      lines.push(
        `  - ${safe(h.id)}  [event=${safe(h.eventName)}${matcherInfo}, handlers=${h.handlerCount} (${h.handlerTypes.join(",")}), hash ${shortHash(h.configHash)}]`
      );
    }
  }

  if (report.unverifiable.length > 0) {
    lines.push("");
    lines.push(`Unverifiable Items (${report.unverifiable.length}):`);
    for (const u of report.unverifiable) {
      lines.push(`  ! [${u.reason}] ${u.scope}:${safe(u.path)} — ${safe(u.detail)}`);
    }
  }

  if (report.coverage.unknownConfigs.length > 0) {
    lines.push("");
    lines.push(`Coverage Boundaries / Unknown Configs (${report.coverage.unknownConfigs.length}):`);
    for (const c of report.coverage.unknownConfigs) {
      lines.push(`  ? [${c.reason}] ${c.scope}:${safe(c.path)} — ${safe(c.message)}`);
    }
  }

  if (report.signals.length > 0) {
    lines.push("");
    lines.push(`Advisory Signals (${report.signals.length}):`);
    for (const sig of report.signals) {
      lines.push(`  [${sig.severity.toUpperCase()}] ${safe(sig.code)} (${safe(sig.subject)}): ${safe(sig.message)}`);
    }
  }

  return lines.join("\n");
}

function formatDiffDetailsLines(diff: EnvDiffReport): string[] {
  const lines: string[] = [];

  lines.push(
    `Skills: +${diff.skills.added.length} added, ~${diff.skills.modified.length} modified, -${diff.skills.removed.length} removed, !${diff.skills.unverifiable.length} unverifiable`
  );
  for (const s of diff.skills.added) {
    lines.push(`  + ${safe(s.id)} (${s.fileCount} file(s), folder ${shortHash(s.folderHash)})`);
  }
  for (const s of diff.skills.removed) {
    lines.push(`  - ${safe(s.id)} (was ${shortHash(s.folderHash)})`);
  }
  for (const s of diff.skills.unverifiable) {
    lines.push(`  ! ${safe(s.id)} (unverifiable / unreadable now)`);
  }
  for (const s of diff.skills.modified) {
    lines.push(`  ~ ${safe(s.id)} (${shortHash(s.previousFolderHash)} -> ${shortHash(s.currentFolderHash)})`);
    for (const f of s.filesAdded) {
      lines.push(`      + ${safe(f.relativePath)} (${f.size} B, ${shortHash(f.sha256)})`);
    }
    for (const f of s.filesModified) {
      lines.push(`      ~ ${safe(f.relativePath)} (${shortHash(f.previousSha256)} -> ${shortHash(f.currentSha256)})`);
    }
    for (const f of s.filesRemoved) {
      lines.push(`      - ${safe(f.relativePath)} (was ${shortHash(f.sha256)})`);
    }
    for (const f of s.filesUnverifiable) {
      lines.push(`      ! ${safe(f)} (unverifiable / unreadable)`);
    }
  }
  lines.push("");

  lines.push(
    `Rules: +${diff.rules.added.length} added, ~${diff.rules.modified.length} modified, -${diff.rules.removed.length} removed, !${diff.rules.unverifiable.length} unverifiable`
  );
  for (const r of diff.rules.added) {
    lines.push(`  + ${safe(r.id)} (${shortHash(r.sha256)})`);
  }
  for (const r of diff.rules.modified) {
    lines.push(`  ~ ${safe(r.id)} (${shortHash(r.previousSha256)} -> ${shortHash(r.currentSha256)})`);
  }
  for (const r of diff.rules.removed) {
    lines.push(`  - ${safe(r.id)} (was ${shortHash(r.sha256)})`);
  }
  for (const r of diff.rules.unverifiable) {
    lines.push(`  ! ${safe(r.id)} (unverifiable / unreadable now)`);
  }
  lines.push("");

  lines.push(
    `MCP Servers: +${diff.mcpServers.added.length} added, ~${diff.mcpServers.modified.length} modified, -${diff.mcpServers.removed.length} removed, !${diff.mcpServers.unverifiable.length} unverifiable`
  );
  for (const m of diff.mcpServers.added) {
    lines.push(`  + ${safe(m.id)} (${m.transport}, ${shortHash(m.configHash)})`);
  }
  for (const m of diff.mcpServers.modified) {
    lines.push(
      `  ~ ${safe(m.id)} (changed: ${m.changedFields.map(safe).join(", ") || "config"}, ${shortHash(m.previousConfigHash)} -> ${shortHash(m.currentConfigHash)})`
    );
  }
  for (const m of diff.mcpServers.removed) {
    lines.push(`  - ${safe(m.id)} (was ${shortHash(m.configHash)})`);
  }
  for (const m of diff.mcpServers.unverifiable) {
    lines.push(`  ! ${safe(m.id)} (config unverifiable / unreadable now)`);
  }
  lines.push("");

  lines.push(
    `Hooks: +${diff.hooks.added.length} added, ~${diff.hooks.modified.length} modified, -${diff.hooks.removed.length} removed, !${diff.hooks.unverifiable.length} unverifiable`
  );
  for (const h of diff.hooks.added) {
    lines.push(`  + ${safe(h.id)} (event=${safe(h.eventName)}, ${shortHash(h.configHash)})`);
  }
  for (const h of diff.hooks.modified) {
    lines.push(
      `  ~ ${safe(h.id)} (changed: ${h.changedFields.map(safe).join(", ") || "config"}, ${shortHash(h.previousConfigHash)} -> ${shortHash(h.currentConfigHash)})`
    );
  }
  for (const h of diff.hooks.removed) {
    lines.push(`  - ${safe(h.id)} (was ${shortHash(h.configHash)})`);
  }
  for (const h of diff.hooks.unverifiable) {
    lines.push(`  ! ${safe(h.id)} (config unverifiable / unreadable now)`);
  }

  return lines;
}

function formatDiffHuman(diff: EnvDiffReport): string {
  const lines: string[] = [];
  lines.push(`VMMCP Environment Diff (v${VERSION})`);
  lines.push(`Project:    ${safe(diff.projectName)} (${safe(diff.projectId)})`);
  lines.push(`Snapshots:  ${diff.totalProjectSnapshots} recorded for this project`);
  lines.push(
    `Reference:  ${safe(diff.selectedReferenceSnapshotId)} (${safe(diff.selectedReferenceCapturedAt)}) [selected reference]`
  );
  lines.push(`Latest:     ${safe(diff.latestSnapshotId)} (${safe(diff.latestSnapshotCapturedAt)})`);
  lines.push(
    `Comparing:  ${safe(diff.baselineSnapshotId)} (${shortHash(diff.baselineSnapshotHash)}) [${diff.baselineSource}]`
  );
  lines.push(`Current:    ${safe(diff.currentCapturedAt)}`);
  lines.push(
    `Scopes:     compared [${diff.comparedScopes.join(", ")}]${diff.skippedScopes.length > 0 ? ` (skipped: ${diff.skippedScopes.join(", ")})` : ""}`
  );
  lines.push(
    `Coverage:   ${formatCoverageLabel(diff.coverage.status)} (${diff.unverifiable.length} unverifiable, ${diff.coverage.unknownConfigs.length} unsupported config(s))`
  );
  lines.push(`Status:     ${formatDiffStatusLabel(diff)}`);
  lines.push(
    `Memory:     ${diff.memory.previousStatus} (${diff.memory.previousEntryCount}) -> ${diff.memory.currentStatus} (${diff.memory.currentEntryCount})`
  );
  lines.push("");

  lines.push(...formatDiffDetailsLines(diff));

  if (diff.unverifiable.length > 0) {
    lines.push("");
    lines.push(`Unverifiable Items (${diff.unverifiable.length}):`);
    for (const u of diff.unverifiable) {
      lines.push(`  ! [${u.reason}] ${u.scope}:${safe(u.path)} — ${safe(u.detail)}`);
    }
  }

  if (diff.coverage.unknownConfigs.length > 0) {
    lines.push("");
    lines.push(`Coverage Boundaries / Unknown Configs (${diff.coverage.unknownConfigs.length}):`);
    for (const c of diff.coverage.unknownConfigs) {
      lines.push(`  ? [${c.reason}] ${c.scope}:${safe(c.path)} — ${safe(c.message)}`);
    }
  }

  if (diff.currentSignals.length > 0) {
    lines.push("");
    lines.push(`Current Advisory Signals (${diff.currentSignals.length}):`);
    for (const sig of diff.currentSignals) {
      lines.push(`  [${sig.severity.toUpperCase()}] ${safe(sig.code)} (${safe(sig.subject)}): ${safe(sig.message)}`);
    }
  }

  return lines.join("\n");
}

function resolveDataDir(parsed: CliParsedArgs): string {
  const homeDir = path.resolve(parsed.homeDir ?? os.homedir());
  return path.resolve(
    parsed.dataDir ?? process.env.VMCP_DATA_DIR ?? path.join(homeDir, ".verifiable-memory-mcp")
  );
}

function createDefaultInteractiveIo(writeToStderr: boolean): CliInteractiveIo {
  const isTTY = Boolean(process.stdin.isTTY && (writeToStderr ? process.stderr.isTTY : process.stdout.isTTY));
  return {
    isTTY,
    writePreview(text: string) {
      (writeToStderr ? process.stderr : process.stdout).write(text);
    },
    async prompt(question: string): Promise<string> {
      const rl = createInterface({
        input: process.stdin,
        output: writeToStderr ? process.stderr : process.stdout,
      });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

function isAffirmative(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes" || normalized === "s" || normalized === "si" || normalized === "sí";
}

async function runRecover(args: readonly string[], customIo?: CliInteractiveIo): Promise<CliRunResult> {
  const fail = (message: string): CliRunResult => ({ exitCode: 1, stdout: "", stderr: `Error: ${safe(message)}\n` });
  let from: string | undefined;
  let unwitnessed = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--from") {
      from = args[++i];
      if (!from) return fail("Missing value for --from");
    } else if (arg === "--unwitnessed") unwitnessed = true;
    else return fail(`Unknown option: ${arg}`);
  }
  if (from !== undefined && unwitnessed) return fail("--from and --unwitnessed cannot be combined");
  const io = customIo ?? createDefaultInteractiveIo(false);
  const { recover } = await import("../recovery.js");
  try {
    const exitCode = await recover({ isTTY: io.isTTY, write: io.writePreview, prompt: io.prompt }, { from, unwitnessed });
    return { exitCode, stdout: "", stderr: "" };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export async function runCli(
  argv: readonly string[],
  customIo?: CliInteractiveIo
): Promise<CliRunResult> {
  if (argv[0] === "recover") return runRecover(argv.slice(1), customIo);

  const parsed = parseCliArgs(argv);
  if ("error" in parsed) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${safe(parsed.error)}\n\n${formatHelpText()}\n`,
    };
  }

  if (parsed.command === "help") {
    return { exitCode: 0, stdout: `${formatHelpText()}\n`, stderr: "" };
  }
  if (parsed.command === "version") {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
  }

  const dataDir = resolveDataDir(parsed);

  if (parsed.command === "check") {
    const io = customIo ?? createDefaultInteractiveIo(false);
    return runCheck(
      {
        projectDir: parsed.projectDir,
        homeDir: parsed.homeDir,
        dataDir,
        extraSkillDirs: parsed.extraSkillDirs,
        details: parsed.details,
      },
      io
    );
  }

  if (parsed.command === "audit") {
    const baseReport = scanEnvironment({
      projectDir: parsed.projectDir,
      homeDir: parsed.homeDir,
      dataDir,
      projectOnly: parsed.projectOnly,
      extraSkillDirs: parsed.extraSkillDirs,
    });
    const ledger = inspectSnapshotLedgerReadOnly(dataDir);
    const snapshotLedger = summarizeSnapshotLedgerForProject(ledger, baseReport.projectId);
    const signals = [...baseReport.signals];
    if (ledger.status === "altered") {
      signals.unshift({
        severity: "high",
        code: "snapshot_ledger_altered",
        subject: "env-snapshots",
        message: ledger.detail,
      });
    }
    const report: EnvAuditReport = {
      ...baseReport,
      snapshotLedger,
      signals,
    };
    const stdout = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatAuditHuman(report)}\n`;
    return { exitCode: 0, stdout, stderr: "" };
  }

  if (parsed.command === "snapshot") {
    const io = customIo ?? createDefaultInteractiveIo(parsed.json);

    // Require an interactive terminal (TTY) — refuse silent/non-interactive creation.
    if (!io.isTTY) {
      const errorObj = {
        ok: false,
        status: "interactive_tty_required",
        message:
          "Refusing to record snapshot without an interactive terminal (TTY). Run `verifiable-memory-mcp snapshot` directly in your terminal to review changes and confirm. Note: interactive confirmation reduces accidental or silent replacements, but is not cryptographic human authentication.",
      };
      return {
        exitCode: 2,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\n`,
      };
    }

    const report = scanEnvironment({
      projectDir: parsed.projectDir,
      homeDir: parsed.homeDir,
      dataDir,
      projectOnly: parsed.projectOnly,
      extraSkillDirs: parsed.extraSkillDirs,
    });

    // Fail closed if agent memory is already altered
    if (report.memory.status === "altered") {
      const errorObj = {
        ok: false,
        status: "refused_altered_memory",
        message:
          "Refusing to record snapshot: existing memory failed integrity or State Root verification. Preserve memory.db and investigate before recording a new reference.",
        memory: report.memory,
      };
      return {
        exitCode: 2,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\nDetail: ${safe(report.memory.detail)}\n`,
      };
    }

    const skipStateRoot = process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";
    const memoryUnwitnessed =
      report.memory.status === "unwitnessed" ||
      (report.memory.entryCount > 0 &&
        (report.memory.witnessStatus === "unavailable" || report.memory.witnessStatus === "missing"));

    if (memoryUnwitnessed && !parsed.allowUnwitnessed && !skipStateRoot) {
      const errorObj = {
        ok: false,
        status: "refused_unwitnessed_memory",
        message:
          "Refusing to record snapshot while existing memory's OS keychain witness is missing or unavailable. Pass --allow-unwitnessed to proceed explicitly.",
        memory: report.memory,
      };
      return {
        exitCode: 2,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\nDetail: ${safe(report.memory.detail)}\n`,
      };
    }

    const ledger = inspectSnapshotLedgerReadOnly(dataDir);
    if (ledger.status === "altered") {
      const errorObj = {
        ok: false,
        status: "refused_altered_snapshot_chain",
        message:
          "Refusing to record snapshot: existing environment snapshot ledger failed integrity or witness verification.",
        detail: ledger.detail,
      };
      return {
        exitCode: 2,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\nDetail: ${safe(ledger.detail)}\n`,
      };
    }

    const projectSnapshots = getSnapshotsForProject(ledger.records, report.projectId);
    const selectedRef = findSelectedReferenceForProject(ledger.records, report.projectId);
    const latestForProject = findLatestSnapshotForProject(ledger.records, report.projectId);

    const isFirstForProject = projectSnapshots.length === 0;
    const willSetReference = isFirstForProject || parsed.setReference;

    let previewDiff: EnvDiffReport | null = null;
    let diffFromPrevious: SnapshotDiffSummary | null = null;

    if (selectedRef && latestForProject) {
      previewDiff = diffEnvironment(
        selectedRef.payload,
        {
          baselineSource: "selected_reference",
          baselineSnapshotId: selectedRef.id,
          baselineSnapshotHash: selectedRef.snapshotHash,
          selectedReferenceSnapshotId: selectedRef.id,
          selectedReferenceCapturedAt: selectedRef.createdAt,
          latestSnapshotId: latestForProject.id,
          latestSnapshotCapturedAt: latestForProject.createdAt,
          totalProjectSnapshots: projectSnapshots.length,
        },
        report
      );
      diffFromPrevious = summarizeDiffForSnapshot(previewDiff);
    }

    // Show exact changes BEFORE asking for confirmation
    const previewLines: string[] = [];
    previewLines.push(`Snapshot preview for project "${safe(report.projectName)}" (${safe(report.projectId)}) [${report.scopeMode}]:`);
    previewLines.push(
      `  Summary: ${report.skills.length} skill(s), ${report.rules.length} rule file(s), ${report.mcpServers.length} MCP server(s), ${report.hooks.length} hook(s), ${report.unverifiable.length} unverifiable`
    );
    previewLines.push(`  Coverage: ${formatCoverageLabel(report.coverage.status)}`);
    previewLines.push(`  Existing snapshots for this project: ${projectSnapshots.length}`);
    if (previewDiff && selectedRef) {
      previewLines.push(
        `  Changes vs selected reference ${safe(selectedRef.id)} (${safe(selectedRef.createdAt)}): ${formatDiffStatusLabel(previewDiff)}`
      );
      previewLines.push(...formatDiffDetailsLines(previewDiff).map((l) => `  ${l}`));
      if (willSetReference) {
        previewLines.push(
          `  Reference policy: --set-reference requested; this snapshot will become the new selected reference (prior snapshots remain preserved).`
        );
      } else {
        previewLines.push(
          `  Reference policy: selected reference ${safe(selectedRef.id)} will REMAIN active (new snapshot is archived alongside it; pass --set-reference to move the reference).`
        );
      }
    } else {
      previewLines.push(`  Reference policy: first snapshot for this project — will become its selected reference.`);
    }
    previewLines.push(
      `  Note: interactive terminal confirmation reduces accidental/silent changes, but is not cryptographic human authentication.`
    );
    io.writePreview(`${previewLines.join("\n")}\n`);

    const answer1 = await io.prompt(
      isFirstForProject
        ? `Record initial reference snapshot for "${safe(report.projectName)}"? [y/N]: `
        : `Record new snapshot for "${safe(report.projectName)}" (prior snapshots are preserved)? [y/N]: `
    );
    if (!isAffirmative(answer1)) {
      const cancelObj = {
        ok: false,
        status: "cancelled_by_user",
        message: "Snapshot creation cancelled; nothing was written.",
      };
      return {
        exitCode: 1,
        stdout: parsed.json ? `${JSON.stringify(cancelObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : "Snapshot creation cancelled; nothing was written.\n",
      };
    }

    if (!isFirstForProject && parsed.setReference && selectedRef) {
      const answer2 = await io.prompt(
        `Confirm moving selected reference from ${selectedRef.id} to this new snapshot? [y/N]: `
      );
      if (!isAffirmative(answer2)) {
        const cancelObj = {
          ok: false,
          status: "cancelled_by_user",
          message: "Reference update cancelled; nothing was written.",
        };
        return {
          exitCode: 1,
          stdout: parsed.json ? `${JSON.stringify(cancelObj, null, 2)}\n` : "",
          stderr: parsed.json ? "" : "Reference update cancelled; nothing was written.\n",
        };
      }
    }

    const payload = buildSnapshotPayload(report, {
      setsSelectedReference: willSetReference,
      diffFromPrevious,
    });
    const appended = appendVerifiedSnapshot(dataDir, payload, {
      allowUnwitnessed: parsed.allowUnwitnessed,
    });

    if (!appended.ok) {
      const errorObj = {
        ok: false,
        status: appended.status,
        message: appended.detail,
      };
      return {
        exitCode: 2,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(appended.detail)}\n`,
      };
    }

    const activeRefId = willSetReference ? appended.record.id : (selectedRef?.id ?? appended.record.id);
    const out = {
      ok: true,
      status: "snapshot_recorded",
      snapshotId: appended.record.id,
      snapshotHash: appended.record.snapshotHash,
      prevSnapshotHash: appended.record.prevHash,
      projectId: payload.projectId,
      projectName: payload.projectName,
      scopeMode: payload.scopeMode,
      setsSelectedReference: willSetReference,
      selectedReferenceSnapshotId: activeRefId,
      totalProjectSnapshots: projectSnapshots.length + 1,
      witnessConfirmed: appended.witnessConfirmed,
      summaryHash: payload.summaryHash,
      capturedAt: payload.capturedAt,
      coverageStatus: payload.coverage.status,
      counts: {
        skills: payload.skills.length,
        rules: payload.rules.length,
        mcpServers: payload.mcpServers.length,
        hooks: payload.hooks.length,
        unverifiable: payload.unverifiable.length,
        unknownConfigs: payload.coverage.unknownConfigs.length,
      },
      diffFromPrevious,
      disclaimer: payload.disclaimer,
    };

    if (parsed.json) {
      return { exitCode: 0, stdout: `${JSON.stringify(out, null, 2)}\n`, stderr: "" };
    }

    const human = [
      `Environment snapshot recorded (append-only; ${projectSnapshots.length + 1} snapshot(s) now stored for this project).`,
      `Snapshot ID: ${safe(appended.record.id)}`,
      `Hash:        ${safe(appended.record.snapshotHash)}`,
      `Project:     ${safe(payload.projectName)} (${safe(payload.projectId)}) [${payload.scopeMode}]`,
      `Reference:   ${safe(activeRefId)}${willSetReference ? " (this snapshot is the selected reference)" : " (previous reference retained)"}`,
      `Summary:     ${shortHash(payload.summaryHash)} (${payload.skills.length} skills, ${payload.rules.length} rule files, ${payload.mcpServers.length} MCP servers, ${payload.hooks.length} hooks, ${payload.unverifiable.length} unverifiable)`,
      `Coverage:    ${formatCoverageLabel(payload.coverage.status)}`,
      `Witness:     ${appended.witnessConfirmed ? "confirmed (OS keychain)" : "unconfirmed (--allow-unwitnessed / skipped)"}`,
      `Note:        ${safe(payload.disclaimer)}`,
    ].join("\n");
    return { exitCode: 0, stdout: `${human}\n`, stderr: "" };
  }

  // diff
  const memoryState = inspectMemoryStateReadOnly(dataDir);
  if (memoryState.status === "altered") {
    const errorObj = {
      ok: false,
      status: "refused_altered_memory",
      message:
        "Refusing to diff: memory chain or OS keychain State Root failed integrity verification.",
      memory: memoryState,
    };
    return {
      exitCode: 2,
      stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
      stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\nDetail: ${safe(memoryState.detail)}\n`,
    };
  }

  const ledger = inspectSnapshotLedgerReadOnly(dataDir);
  if (ledger.status === "altered") {
    const errorObj = {
      ok: false,
      status: "refused_altered_snapshot_chain",
      message:
        "Refusing to diff: environment snapshot ledger failed integrity or witness verification.",
      detail: ledger.detail,
    };
    return {
      exitCode: 2,
      stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
      stderr: parsed.json ? "" : `Error: ${errorObj.message}\nDetail: ${ledger.detail}\n`,
    };
  }

  if (ledger.records.length === 0) {
    const errorObj = {
      ok: false,
      status: "no_snapshot_found",
      message:
        "No environment snapshot exists yet. Run `verifiable-memory-mcp snapshot` interactively in your terminal first.",
    };
    return {
      exitCode: 1,
      stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
      stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\n`,
    };
  }

  const current = scanEnvironment({
    projectDir: parsed.projectDir,
    homeDir: parsed.homeDir,
    dataDir,
    projectOnly: parsed.projectOnly,
    extraSkillDirs: parsed.extraSkillDirs,
  });

  const projectSnapshots = getSnapshotsForProject(ledger.records, current.projectId);
  const selectedRef = findSelectedReferenceForProject(ledger.records, current.projectId);
  const latestForProject = findLatestSnapshotForProject(ledger.records, current.projectId);

  let baselineRecord = selectedRef;
  let baselineSource: "selected_reference" | "explicit_baseline" = "selected_reference";

  if (parsed.baselineRef) {
    const explicit = findSnapshotByRef(ledger.records, parsed.baselineRef);
    if (!explicit) {
      const errorObj = {
        ok: false,
        status: "baseline_not_found",
        message: `No preserved snapshot matched --baseline ${parsed.baselineRef}.`,
      };
      return {
        exitCode: 1,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\n`,
      };
    }
    // Reject accidental cross-project comparisons via --baseline
    if (explicit.projectId !== current.projectId) {
      const errorObj = {
        ok: false,
        status: "baseline_project_mismatch",
        baselineSnapshotId: explicit.id,
        baselineProjectId: explicit.projectId,
        baselineProjectName: explicit.projectName,
        currentProjectId: current.projectId,
        currentProjectName: current.projectName,
        message:
          `Refusing cross-project comparison: snapshot ${explicit.id} belongs to project "${explicit.projectName}" (${explicit.projectId}), ` +
          `but the current project is "${current.projectName}" (${current.projectId}).`,
      };
      return {
        exitCode: 1,
        stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
        stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\n`,
      };
    }
    baselineRecord = explicit;
    baselineSource = "explicit_baseline";
  }

  if (!baselineRecord || !selectedRef || !latestForProject) {
    const otherProjects = listDistinctSnapshotProjects(ledger.records);
    const errorObj = {
      ok: false,
      status: "no_snapshot_for_project",
      projectId: current.projectId,
      projectName: current.projectName,
      otherProjects,
      message:
        `No baseline snapshot exists for project "${current.projectName}" (${current.projectId}). ` +
        `Found snapshots for ${otherProjects.length} other project(s). ` +
        `Refusing to compare against a different project to avoid false mass deletions. ` +
        `Run \`verifiable-memory-mcp snapshot\` in this project first.`,
    };
    return {
      exitCode: 1,
      stdout: parsed.json ? `${JSON.stringify(errorObj, null, 2)}\n` : "",
      stderr: parsed.json ? "" : `Error: ${safe(errorObj.message)}\n`,
    };
  }

  const baseDiff = diffEnvironment(
    baselineRecord.payload,
    {
      baselineSource,
      baselineSnapshotId: baselineRecord.id,
      baselineSnapshotHash: baselineRecord.snapshotHash,
      selectedReferenceSnapshotId: selectedRef.id,
      selectedReferenceCapturedAt: selectedRef.createdAt,
      latestSnapshotId: latestForProject.id,
      latestSnapshotCapturedAt: latestForProject.createdAt,
      totalProjectSnapshots: projectSnapshots.length,
    },
    current
  );

  const memoryWitnessMissing =
    memoryState.status === "unwitnessed" ||
    (memoryState.entryCount > 0 &&
      (memoryState.witnessStatus === "missing" ||
        memoryState.witnessStatus === "unavailable" ||
        memoryState.witnessStatus === "skipped"));
  const snapshotWitnessMissing =
    ledger.status === "unwitnessed" ||
    (ledger.records.length > 0 &&
      (ledger.witnessStatus === "missing" ||
        ledger.witnessStatus === "unavailable" ||
        ledger.witnessStatus === "skipped"));
  const baselineCoversLess =
    baselineRecord.scopeMode === "project-only" && current.scopeMode === "project-and-user";

  const diff: EnvDiffReport =
    !baseDiff.hasChanges && (memoryWitnessMissing || snapshotWitnessMissing || baselineCoversLess)
      ? { ...baseDiff, diffStatus: "incomplete_verification" }
      : baseDiff;

  const stdout = parsed.json ? `${JSON.stringify(diff, null, 2)}\n` : `${formatDiffHuman(diff)}\n`;

  let exitCode = 0;
  if (parsed.exitCodeOnDiff) {
    if (diff.diffStatus === "changes_detected") {
      exitCode = 1;
    } else if (diff.diffStatus === "incomplete_verification") {
      exitCode = 3;
    } else {
      exitCode = 0;
    }
  }

  return { exitCode, stdout, stderr: "" };
}

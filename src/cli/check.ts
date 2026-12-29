import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { diffEnvironment, summarizeDiffForSnapshot } from "../env/diff.js";
import { buildSnapshotPayload, scanEnvironment } from "../env/scan.js";
import {
  appendVerifiedSnapshot,
  findLatestSnapshotForProject,
  findSelectedReferenceForProject,
  getSnapshotDbPath,
  getSnapshotsForProject,
  inspectSnapshotLedgerReadOnly,
  SnapshotLedgerInspection,
} from "../env/store.js";
import { EnvAuditReport, EnvDiffReport, EnvScope } from "../env/types.js";
import { sha256 } from "../hashing.js";
import { WitnessEntry } from "../witness.js";
import type { CliInteractiveIo, CliRunResult } from "./commands.js";
import { sanitizeForTerminal as safe } from "./terminal-safe.js";

export type CheckLang = "es" | "en";

export interface CheckOptions {
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly dataDir: string;
  readonly extraSkillDirs: readonly string[];
  readonly details: boolean;
  readonly lang?: CheckLang;
  readonly now?: () => Date;
}

type ChangeAction = "added" | "modified" | "removed";
type ChangeCategory = "skill" | "rule" | "mcp" | "hook";

interface CheckChangeItem {
  readonly category: ChangeCategory;
  readonly action: ChangeAction;
  readonly label: string;
  readonly folderHint: string;
  readonly displayPath: string;
  readonly absPath: string | null;
  readonly mtimeProbePaths: readonly string[];
  readonly detailLine: string;
  readonly subLines: readonly string[];
}

const SERVICE_NAME = "verifiable-memory-mcp";
const SKIP_STATE_ROOT = "VMCP_SKIP_STATE_ROOT";

export function detectCheckLang(env: NodeJS.ProcessEnv = process.env): CheckLang {
  const raw = (env.LC_ALL || env.LC_MESSAGES || env.LANG || "").trim();
  if (raw) {
    return raw.toLowerCase().startsWith("es") ? "es" : "en";
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (locale && locale.toLowerCase().startsWith("es")) return "es";
  } catch {
    // ignore locale resolution failures
  }
  return "en";
}

function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 12) : "none";
}

function parseYesNoAnswer(answer: string, lang: CheckLang): "yes" | "no" | "unsure" {
  const n = answer.trim().toLowerCase();
  if (lang === "es") {
    if (n === "s" || n === "si" || n === "sí") return "yes";
  } else {
    if (n === "y" || n === "yes") return "yes";
  }
  if (n === "n" || n === "no") return "no";
  return "unsure";
}

function formatRelativeTime(isoDate: string, now: Date, lang: CheckLang): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return safe(isoDate);
  const diffMs = Math.max(0, now.getTime() - parsed);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) {
    return lang === "es" ? "hace menos de un minuto" : "less than a minute ago";
  }
  if (mins < 60) {
    if (lang === "es") return mins === 1 ? "hace 1 minuto" : `hace ${mins} minutos`;
    return mins === 1 ? "1 minute ago" : `${mins} minutes ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    if (lang === "es") return hours === 1 ? "hace 1 hora" : `hace ${hours} horas`;
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  const days = Math.floor(hours / 24);
  if (lang === "es") return days === 1 ? "hace 1 día" : `hace ${days} días`;
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function formatTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function probeMtime(paths: readonly string[]): Date | null {
  let latest: Date | null = null;
  for (const p of paths) {
    try {
      const st = statSync(p);
      if (!latest || st.mtimeMs > latest.getTime()) {
        latest = st.mtime;
      }
    } catch {
      // missing or unreadable — omit mtime cleanly
    }
  }
  return latest;
}

function resolveDiskPath(
  scope: EnvScope,
  rawPath: string,
  projectDir: string,
  homeDir: string,
  extraRootByLabel: ReadonlyMap<string, string>
): string | null {
  const cleaned = rawPath.replace(/\[project\]$/, "");
  if (cleaned.startsWith("~/")) {
    return path.join(homeDir, cleaned.slice(2));
  }
  if (path.isAbsolute(cleaned)) {
    return cleaned;
  }
  if (scope === "extra") {
    const slash = cleaned.indexOf("/");
    const label = slash === -1 ? cleaned : cleaned.slice(0, slash);
    const rest = slash === -1 ? "" : cleaned.slice(slash + 1);
    const base = extraRootByLabel.get(label);
    if (!base) return null;
    return rest ? path.join(base, rest) : base;
  }
  if (scope === "user") {
    return path.join(homeDir, cleaned);
  }
  return path.join(projectDir, cleaned);
}

function humanKind(item: CheckChangeItem, lang: CheckLang): string {
  if (lang === "es") {
    if (item.category === "rule") {
      if (item.action === "added") return "las instrucciones de tu agente (nuevo)";
      if (item.action === "removed") return "las instrucciones de tu agente (borrado)";
      return "las instrucciones de tu agente";
    }
    if (item.category === "skill") {
      if (item.action === "added") return "skill agregada";
      if (item.action === "removed") return "skill borrada";
      return "skill modificada";
    }
    if (item.category === "mcp") {
      if (item.action === "added") return "servidor MCP agregado";
      if (item.action === "removed") return "servidor MCP borrado";
      return "servidor MCP modificado";
    }
    if (item.action === "added") return "hook agregado";
    if (item.action === "removed") return "hook borrado";
    return "hook modificado";
  }

  if (item.category === "rule") {
    if (item.action === "added") return "your agent's instructions (added)";
    if (item.action === "removed") return "your agent's instructions (removed)";
    return "your agent's instructions";
  }
  if (item.category === "skill") {
    if (item.action === "added") return "added skill";
    if (item.action === "removed") return "removed skill";
    return "modified skill";
  }
  if (item.category === "mcp") {
    if (item.action === "added") return "added MCP server";
    if (item.action === "removed") return "removed MCP server";
    return "modified MCP server";
  }
  if (item.action === "added") return "added hook";
  if (item.action === "removed") return "removed hook";
  return "modified hook";
}

function buildChangeItems(
  diff: EnvDiffReport,
  projectDir: string,
  homeDir: string,
  extraRootByLabel: ReadonlyMap<string, string>
): CheckChangeItem[] {
  const items: CheckChangeItem[] = [];

  for (const r of diff.rules.modified) {
    const abs = resolveDiskPath(r.scope, r.relativePath, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "rule",
      action: "modified",
      label: r.relativePath,
      folderHint: path.dirname(r.relativePath),
      displayPath: abs ?? r.relativePath,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `~ rule ${safe(r.id)} (${shortHash(r.previousSha256)} -> ${shortHash(r.currentSha256)})`,
      subLines: [],
    });
  }
  for (const r of diff.rules.added) {
    const abs = resolveDiskPath(r.scope, r.relativePath, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "rule",
      action: "added",
      label: r.relativePath,
      folderHint: path.dirname(r.relativePath),
      displayPath: abs ?? r.relativePath,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `+ rule ${safe(r.id)} (${shortHash(r.sha256)})`,
      subLines: [],
    });
  }
  for (const r of diff.rules.removed) {
    const abs = resolveDiskPath(r.scope, r.relativePath, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "rule",
      action: "removed",
      label: r.relativePath,
      folderHint: path.dirname(r.relativePath),
      displayPath: abs ?? r.relativePath,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `- rule ${safe(r.id)} (was ${shortHash(r.sha256)})`,
      subLines: [],
    });
  }

  for (const s of diff.skills.modified) {
    if (s.filesAdded.length === 0 && s.filesModified.length === 0 && s.filesRemoved.length === 0) {
      continue;
    }
    const relSkill = `${s.rootLabel}/${s.name}`;
    const abs = resolveDiskPath(s.scope, relSkill, projectDir, homeDir, extraRootByLabel);
    const probePaths: string[] = [];
    if (abs) {
      for (const f of s.filesModified) probePaths.push(path.join(abs, f.relativePath));
      for (const f of s.filesAdded) probePaths.push(path.join(abs, f.relativePath));
      if (probePaths.length === 0) probePaths.push(abs);
    }
    const subLines: string[] = [
      ...s.filesAdded.map((f) => `+ ${safe(f.relativePath)} (${shortHash(f.sha256)})`),
      ...s.filesModified.map(
        (f) => `~ ${safe(f.relativePath)} (${shortHash(f.previousSha256)} -> ${shortHash(f.currentSha256)})`
      ),
      ...s.filesRemoved.map((f) => `- ${safe(f.relativePath)} (was ${shortHash(f.sha256)})`),
      ...s.filesUnverifiable.map((f) => `! ${safe(f)} (unverifiable)`),
    ];
    items.push({
      category: "skill",
      action: "modified",
      label: s.name,
      folderHint: s.rootLabel,
      displayPath: abs ?? relSkill,
      absPath: abs,
      mtimeProbePaths: probePaths,
      detailLine: `~ skill ${safe(s.id)} (${shortHash(s.previousFolderHash)} -> ${shortHash(s.currentFolderHash)})`,
      subLines,
    });
  }
  for (const s of diff.skills.added) {
    const relSkill = `${s.rootLabel}/${s.name}`;
    const abs = resolveDiskPath(s.scope, relSkill, projectDir, homeDir, extraRootByLabel);
    const probePaths: string[] = [];
    if (abs) {
      for (const f of s.files) probePaths.push(path.join(abs, f.relativePath));
      if (probePaths.length === 0) probePaths.push(abs);
    }
    items.push({
      category: "skill",
      action: "added",
      label: s.name,
      folderHint: s.rootLabel,
      displayPath: abs ?? relSkill,
      absPath: abs,
      mtimeProbePaths: probePaths,
      detailLine: `+ skill ${safe(s.id)} (${s.fileCount} file(s), ${shortHash(s.folderHash)})`,
      subLines: [],
    });
  }
  for (const s of diff.skills.removed) {
    const relSkill = `${s.rootLabel}/${s.name}`;
    const abs = resolveDiskPath(s.scope, relSkill, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "skill",
      action: "removed",
      label: s.name,
      folderHint: s.rootLabel,
      displayPath: abs ?? relSkill,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `- skill ${safe(s.id)} (was ${shortHash(s.folderHash)})`,
      subLines: [],
    });
  }

  for (const m of diff.mcpServers.modified) {
    const abs = resolveDiskPath(m.scope, m.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "mcp",
      action: "modified",
      label: m.name,
      folderHint: m.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? m.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `~ mcp ${safe(m.id)} (changed: ${m.changedFields.map(safe).join(", ") || "config"}, ${shortHash(m.previousConfigHash)} -> ${shortHash(m.currentConfigHash)})`,
      subLines: [],
    });
  }
  for (const m of diff.mcpServers.added) {
    const abs = resolveDiskPath(m.scope, m.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "mcp",
      action: "added",
      label: m.name,
      folderHint: m.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? m.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `+ mcp ${safe(m.id)} (${m.transport}, ${shortHash(m.configHash)})`,
      subLines: [],
    });
  }
  for (const m of diff.mcpServers.removed) {
    const abs = resolveDiskPath(m.scope, m.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "mcp",
      action: "removed",
      label: m.name,
      folderHint: m.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? m.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `- mcp ${safe(m.id)} (was ${shortHash(m.configHash)})`,
      subLines: [],
    });
  }

  for (const h of diff.hooks.modified) {
    const abs = resolveDiskPath(h.scope, h.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "hook",
      action: "modified",
      label: h.eventName,
      folderHint: h.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? h.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `~ hook ${safe(h.id)} (changed: ${h.changedFields.map(safe).join(", ") || "config"}, ${shortHash(h.previousConfigHash)} -> ${shortHash(h.currentConfigHash)})`,
      subLines: [],
    });
  }
  for (const h of diff.hooks.added) {
    const abs = resolveDiskPath(h.scope, h.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "hook",
      action: "added",
      label: h.eventName,
      folderHint: h.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? h.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `+ hook ${safe(h.id)} (event=${safe(h.eventName)}, ${shortHash(h.configHash)})`,
      subLines: [],
    });
  }
  for (const h of diff.hooks.removed) {
    const abs = resolveDiskPath(h.scope, h.sourceFile, projectDir, homeDir, extraRootByLabel);
    items.push({
      category: "hook",
      action: "removed",
      label: h.eventName,
      folderHint: h.sourceFile.replace(/\[project\]$/, ""),
      displayPath: abs ?? h.sourceFile,
      absPath: abs,
      mtimeProbePaths: abs ? [abs] : [],
      detailLine: `- hook ${safe(h.id)} (was ${shortHash(h.configHash)})`,
      subLines: [],
    });
  }

  return items;
}

function formatItemLabel(item: CheckChangeItem, labelCounts: ReadonlyMap<string, number>): string {
  const base = safe(item.label);
  if ((labelCounts.get(item.label) ?? 0) > 1 && item.folderHint) {
    return `${base} (${safe(item.folderHint)})`;
  }
  return base;
}

function formatUnreadableHint(count: number, lang: CheckLang): string {
  if (lang === "es") {
    const noun = count === 1 ? "1 archivo" : `${count} archivos`;
    return `No pude revisar ${noun}. Ver todo: --details`;
  }
  const noun = count === 1 ? "1 file" : `${count} files`;
  return `Could not check ${noun}. See all: --details`;
}

function formatMcpHookScopeNotice(lang: CheckLang): string {
  return lang === "es"
    ? "Ojo: no miro los valores de argumentos ni de variables de entorno de MCP, ni los argumentos de hooks."
    : "Note: I do not inspect MCP argument values, MCP environment variable values, or hook arguments.";
}

function hasReviewedMcpOrHooks(report: EnvAuditReport, diff: EnvDiffReport | null): boolean {
  if (report.mcpServers.length > 0 || report.hooks.length > 0) return true;
  if (!diff) return false;
  return (
    diff.mcpServers.removed.length > 0 ||
    diff.mcpServers.unverifiable.length > 0 ||
    diff.hooks.removed.length > 0 ||
    diff.hooks.unverifiable.length > 0
  );
}

function formatFirstTimeCounts(report: EnvAuditReport, lang: CheckLang): string[] {
  const total =
    report.skills.length + report.rules.length + report.mcpServers.length + report.hooks.length;

  if (total === 0) {
    return lang === "es"
      ? [
          "Todavía no encontré nada que influya en tus agentes en los lugares que reviso.",
          "Esto muestra cómo está hoy, no certifica que esté limpio.",
        ]
      : [
          "I didn't find anything that influences your agents in the locations I check yet.",
          "This shows how things look today; it does not certify they are clean.",
        ];
  }

  const parts: string[] = [];

  if (lang === "es") {
    if (report.skills.length > 0) {
      parts.push(report.skills.length === 1 ? "1 skill" : `${report.skills.length} skills`);
    }
    if (report.rules.length > 0) {
      parts.push(
        report.rules.length === 1
          ? "1 archivo de instrucciones"
          : `${report.rules.length} archivos de instrucciones`
      );
    }
    if (report.mcpServers.length > 0) {
      parts.push(
        report.mcpServers.length === 1
          ? "1 servidor MCP"
          : `${report.mcpServers.length} servidores MCP`
      );
    }
    if (report.hooks.length > 0) {
      parts.push(report.hooks.length === 1 ? "1 hook" : `${report.hooks.length} hooks`);
    }

    const header =
      total === 1
        ? "Encontré 1 cosa que puede influir en tus agentes:"
        : `Encontré ${total} cosas que pueden influir en tus agentes:`;
    return [header, `  ${parts.join("   ")}`, "Esto muestra cómo está hoy, no certifica que esté limpio."];
  }

  if (report.skills.length > 0) {
    parts.push(report.skills.length === 1 ? "1 skill" : `${report.skills.length} skills`);
  }
  if (report.rules.length > 0) {
    parts.push(
      report.rules.length === 1
        ? "1 instruction file"
        : `${report.rules.length} instruction files`
    );
  }
  if (report.mcpServers.length > 0) {
    parts.push(
      report.mcpServers.length === 1 ? "1 MCP server" : `${report.mcpServers.length} MCP servers`
    );
  }
  if (report.hooks.length > 0) {
    parts.push(report.hooks.length === 1 ? "1 hook" : `${report.hooks.length} hooks`);
  }

  const header =
    total === 1
      ? "Found 1 thing that can influence your agents:"
      : `Found ${total} things that can influence your agents:`;
  return [
    header,
    `  ${parts.join("   ")}`,
    "This shows how things look today; it does not certify they are clean.",
  ];
}

function countUserScopeItems(report: EnvAuditReport): number {
  return (
    report.skills.filter((s) => s.scope === "user").length +
    report.rules.filter((r) => r.scope === "user").length +
    report.mcpServers.filter((m) => m.scope === "user").length +
    report.hooks.filter((h) => h.scope === "user").length
  );
}

function formatDetailsBlock(
  report: EnvAuditReport,
  ledger: SnapshotLedgerInspection,
  changes: readonly CheckChangeItem[] | null,
  lang: CheckLang
): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push(lang === "es" ? "--- Detalles ---" : "--- Details ---");
  lines.push(`Project: ${safe(report.projectName)} (${safe(report.projectId)}) [${report.scopeMode}]`);
  lines.push(`Summary: ${shortHash(report.summaryHash)}`);
  lines.push(
    `Memory:  ${report.memory.status} (${report.memory.entryCount} entries, head ${shortHash(report.memory.headHash)}, witness ${report.memory.witnessStatus})`
  );
  if (report.memory.recoveredHistory) {
    lines.push(
      `Recovery: ${report.memory.recoveredHistory.accreditation} (${report.memory.recoveredHistory.recoveryCount} boundary record(s), accredited from #${report.memory.recoveredHistory.accreditedFromSequence})`
    );
  }
  lines.push(
    `Snapshots: ${ledger.status} (${ledger.records.length} total, head ${shortHash(ledger.headHash)}, witness ${ledger.witnessStatus})`
  );

  if (changes && changes.length > 0) {
    lines.push(lang === "es" ? "Cambios (huellas):" : "Changes (hashes):");
    for (const c of changes) {
      lines.push(`  ${c.detailLine}`);
      for (const s of c.subLines) lines.push(`    ${s}`);
    }
  } else if (changes === null) {
    for (const s of report.skills) {
      lines.push(`  skill  ${safe(s.id)} (${s.fileCount} file(s), ${shortHash(s.folderHash)})`);
    }
    for (const r of report.rules) {
      lines.push(`  rule   ${safe(r.id)} (${shortHash(r.sha256)})`);
    }
    for (const m of report.mcpServers) {
      lines.push(`  mcp    ${safe(m.id)} (${m.transport}, ${shortHash(m.configHash)})`);
    }
    for (const h of report.hooks) {
      lines.push(`  hook   ${safe(h.id)} (event=${safe(h.eventName)}, ${shortHash(h.configHash)})`);
    }
  }

  if (report.unverifiable.length > 0) {
    lines.push(lang === "es" ? "No pude revisar:" : "Could not check:");
    for (const u of report.unverifiable) {
      lines.push(`  ! [${u.reason}] ${u.scope}:${safe(u.path)} — ${safe(u.detail)}`);
    }
  }

  if (report.coverage.unknownConfigs.length > 0) {
    lines.push(lang === "es" ? "Configuraciones fuera de cobertura:" : "Unsupported configs:");
    for (const c of report.coverage.unknownConfigs) {
      lines.push(`  ? [${c.reason}] ${c.scope}:${safe(c.path)} — ${safe(c.message)}`);
    }
  }

  if (report.signals.length > 0) {
    lines.push(lang === "es" ? "Avisos:" : "Notices:");
    for (const sig of report.signals) {
      lines.push(
        `  [${sig.severity.toUpperCase()}] ${safe(sig.code)} (${safe(sig.subject)}): ${safe(sig.message)}`
      );
    }
  }

  return lines;
}

function checkWitnessBlockers(
  report: EnvAuditReport,
  ledger: SnapshotLedgerInspection,
  dataDir: string,
  lang: CheckLang
): { readonly reasons: readonly string[]; readonly hasBlocker: boolean } {
  const skipStateRoot = process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";
  const reasons: string[] = [];

  if (skipStateRoot) {
    reasons.push(
      lang === "es"
        ? "La verificación del testigo está desactivada (VMCP_SKIP_STATE_ROOT=true)."
        : "Witness verification is disabled (VMCP_SKIP_STATE_ROOT=true)."
    );
  }

  const memoryUnwitnessed =
    !skipStateRoot &&
    (report.memory.status === "unwitnessed" ||
      (report.memory.entryCount > 0 &&
        (report.memory.witnessStatus === "missing" ||
          report.memory.witnessStatus === "unavailable")));

  if (memoryUnwitnessed) {
    reasons.push(
      lang === "es"
        ? report.memory.witnessStatus === "unavailable"
          ? "El testigo de la memoria en el llavero del sistema no está disponible."
          : "Falta el testigo de la memoria en el llavero del sistema."
        : report.memory.witnessStatus === "unavailable"
          ? "The memory witness in the OS keychain is unavailable."
          : "The memory witness is missing from the OS keychain."
    );
  }

  const snapshotUnwitnessed =
    !skipStateRoot &&
    (ledger.status === "unwitnessed" ||
      (ledger.records.length > 0 &&
        (ledger.witnessStatus === "missing" || ledger.witnessStatus === "unavailable")));

  if (snapshotUnwitnessed) {
    reasons.push(
      lang === "es"
        ? ledger.witnessStatus === "unavailable"
          ? "El testigo de las fotos en el llavero del sistema no está disponible."
          : "Falta el testigo de las fotos en el llavero del sistema."
        : ledger.witnessStatus === "unavailable"
          ? "The snapshot witness in the OS keychain is unavailable."
          : "The snapshot witness is missing from the OS keychain."
    );
  }

  // When no snapshot ledger exists yet, verify read-only that the OS keychain can be queried.
  if (!skipStateRoot && !ledger.dbExists && !snapshotUnwitnessed) {
    const snapPath = getSnapshotDbPath(dataDir);
    const snapAccount = `env-snapshot-root-${sha256(snapPath).slice(0, 16)}`;
    try {
      new WitnessEntry(SERVICE_NAME, snapAccount).resolve();
    } catch {
      reasons.push(
        lang === "es"
          ? "El llavero del sistema no está disponible para proteger la foto."
          : "The OS keychain is unavailable to witness the snapshot."
      );
    }
  }

  return { reasons, hasBlocker: reasons.length > 0 };
}

export async function runCheck(
  options: CheckOptions,
  io: CliInteractiveIo
): Promise<CliRunResult> {
  const lang = options.lang ?? detectCheckLang();
  const now = options.now ?? (() => new Date());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const extraRootByLabel = new Map<string, string>();
  for (const extra of options.extraSkillDirs) {
    const resolved = path.resolve(extra);
    extraRootByLabel.set(path.basename(resolved), resolved);
  }

  // Single full scan (project + user) & read-only ledger inspection up front so that
  // confirming "Sí" saves the exact state displayed to the operator.
  const report = scanEnvironment({
    projectDir: options.projectDir,
    homeDir,
    dataDir: options.dataDir,
    projectOnly: false,
    extraSkillDirs: [...options.extraSkillDirs],
  });
  const projectDir = report.projectDir;
  const ledger = inspectSnapshotLedgerReadOnly(options.dataDir);

  // Rule 5: Altered memory or snapshots — show FIRST, do NOT ask, exit 2.
  if (report.memory.status === "altered" || ledger.status === "altered") {
    const lines: string[] = [];
    if (report.memory.status === "altered") {
      lines.push(
        lang === "es"
          ? "ALERTA: La memoria está alterada o no coincide con su testigo."
          : "ALERT: Memory is altered or does not match its witness."
      );
    }
    if (ledger.status === "altered") {
      lines.push(
        lang === "es"
          ? "ALERTA: Las fotos del entorno están alteradas o no coinciden con su testigo."
          : "ALERT: Environment snapshots are altered or do not match their witness."
      );
    }
    lines.push(
      lang === "es"
        ? "No se guardó nada. Revisá antes de continuar. Ver todo: --details"
        : "Nothing was saved. Review before continuing. See all: --details"
    );
    if (options.details) {
      lines.push(...formatDetailsBlock(report, ledger, null, lang));
    }
    return { exitCode: 2, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  const unreadableCount = report.unverifiable.length + report.coverage.unknownConfigs.length;
  const witnessCheck = checkWitnessBlockers(report, ledger, options.dataDir, lang);
  const projectSnapshots = getSnapshotsForProject(ledger.records, report.projectId);
  const selectedRef = findSelectedReferenceForProject(ledger.records, report.projectId);
  const latestForProject = findLatestSnapshotForProject(ledger.records, report.projectId);

  // FIRST TIME IN PROJECT (no prior snapshot for this project)
  if (projectSnapshots.length === 0 || !selectedRef || !latestForProject) {
    const lines = formatFirstTimeCounts(report, lang);
    if (unreadableCount > 0) {
      lines.push(formatUnreadableHint(unreadableCount, lang));
    }
    if (hasReviewedMcpOrHooks(report, null)) {
      lines.push(formatMcpHookScopeNotice(lang));
    }
    if (options.details) {
      lines.push(...formatDetailsBlock(report, ledger, null, lang));
    }

    // Rule 6 / 2d: Cannot save when witness protection is unavailable/skipped.
    if (witnessCheck.hasBlocker) {
      lines.push(
        lang === "es"
          ? "No puedo guardar la foto sin testigo (no se saltea la protección):"
          : "Cannot save a snapshot without a witness (protection is not bypassed):"
      );
      for (const r of witnessCheck.reasons) lines.push(`  - ${safe(r)}`);
      return { exitCode: 1, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    // Rule 7: Non-interactive terminal — show only, never ask or save, exit 1.
    if (!io.isTTY) {
      return { exitCode: 1, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    io.writePreview(`${lines.join("\n")}\n`);
    const question =
      lang === "es"
        ? "¿Guardo una foto para avisarte si algo cambia? [s/N] "
        : "Save a snapshot so I can alert you if anything changes? [y/N] ";
    const answer = await io.prompt(question);
    if (parseYesNoAnswer(answer, lang) !== "yes") {
      io.writePreview(
        lang === "es" ? "No guardé ninguna foto.\n" : "No snapshot was saved.\n"
      );
      return { exitCode: 1, stdout: "", stderr: "" };
    }

    const payload = buildSnapshotPayload(report, {
      setsSelectedReference: true,
      diffFromPrevious: null,
    });
    const appended = appendVerifiedSnapshot(options.dataDir, payload, {
      allowUnwitnessed: false,
    });
    if (!appended.ok) {
      io.writePreview(
        lang === "es"
          ? `No se pudo guardar la foto: ${safe(appended.detail)}\n`
          : `Could not save snapshot: ${safe(appended.detail)}\n`
      );
      return {
        exitCode: appended.status === "refused_altered_snapshot_chain" ? 2 : 1,
        stdout: "",
        stderr: "",
      };
    }

    io.writePreview(
      lang === "es"
        ? "Foto guardada como referencia.\n"
        : "Snapshot saved as reference.\n"
    );
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  // EXISTING REFERENCE — compare with diff
  const diff = diffEnvironment(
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

  const referenceMissingUserScope =
    selectedRef.scopeMode === "project-only" && report.scopeMode === "project-and-user";
  const userItemCount = countUserScopeItems(report);

  const saveConfirmedSnapshot = (
    diffSummary: ReturnType<typeof summarizeDiffForSnapshot> | null,
    confirmMsgEs: string,
    confirmMsgEn: string
  ): CliRunResult => {
    const payload = buildSnapshotPayload(report, {
      setsSelectedReference: true,
      diffFromPrevious: diffSummary,
    });
    const appended = appendVerifiedSnapshot(options.dataDir, payload, {
      allowUnwitnessed: false,
    });
    if (!appended.ok) {
      io.writePreview(
        lang === "es"
          ? `No se pudo guardar la foto: ${safe(appended.detail)}\n`
          : `Could not save snapshot: ${safe(appended.detail)}\n`
      );
      return {
        exitCode: appended.status === "refused_altered_snapshot_chain" ? 2 : 1,
        stdout: "",
        stderr: "",
      };
    }
    io.writePreview(lang === "es" ? `${confirmMsgEs}\n` : `${confirmMsgEn}\n`);
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  // NO CHANGES IN COMPARED SCOPE
  if (!diff.hasChanges) {
    // Reference did not include user scope -> explain, NEVER exit 0 for "unchanged",
    // offer to save a full snapshot (exit 0 if accepted and saved; otherwise exit 3).
    if (referenceMissingUserScope) {
      const lines: string[] = [];
      if (lang === "es") {
        lines.push(
          "Sin cambios en el proyecto, pero tu foto de referencia no incluye el alcance de usuario."
        );
        lines.push(
          userItemCount === 1
            ? "No pude comprobar lo del usuario (hoy encontré 1 cosa en tu carpeta de usuario)."
            : `No pude comprobar lo del usuario (hoy encontré ${userItemCount} cosas en tu carpeta de usuario).`
        );
      } else {
        lines.push(
          "No changes in the project, but your reference snapshot does not include user scope."
        );
        lines.push(
          userItemCount === 1
            ? "I could not verify user-level items (found 1 item in your user directory today)."
            : `I could not verify user-level items (found ${userItemCount} items in your user directory today).`
        );
      }
      if (unreadableCount > 0) {
        lines.push(formatUnreadableHint(unreadableCount, lang));
      }
      if (hasReviewedMcpOrHooks(report, diff)) {
        lines.push(formatMcpHookScopeNotice(lang));
      }
      if (options.details) {
        lines.push(...formatDetailsBlock(report, ledger, [], lang));
      }

      if (witnessCheck.hasBlocker) {
        lines.push(
          lang === "es"
            ? "No puedo guardar una foto completa sin testigo (no se saltea la protección):"
            : "Cannot save a full snapshot without a witness (protection is not bypassed):"
        );
        for (const r of witnessCheck.reasons) lines.push(`  - ${safe(r)}`);
        return { exitCode: 3, stdout: `${lines.join("\n")}\n`, stderr: "" };
      }

      if (!io.isTTY) {
        return { exitCode: 3, stdout: `${lines.join("\n")}\n`, stderr: "" };
      }

      io.writePreview(`${lines.join("\n")}\n`);
      const q =
        lang === "es"
          ? "¿Guardo una foto completa (proyecto y usuario) como nueva referencia? [s/N] "
          : "Save a complete snapshot (project and user) as the new reference? [y/N] ";
      const answer = await io.prompt(q);
      if (parseYesNoAnswer(answer, lang) === "yes") {
        return saveConfirmedSnapshot(
          summarizeDiffForSnapshot(diff),
          "Foto completa guardada como nueva referencia (las anteriores se conservan).",
          "Complete snapshot saved as the new reference (previous snapshots are preserved)."
        );
      }
      io.writePreview(
        lang === "es" ? "No guardé nada.\n" : "Nothing was saved.\n"
      );
      return { exitCode: 3, stdout: "", stderr: "" };
    }

    const incomplete =
      diff.diffStatus === "incomplete_verification" ||
      unreadableCount > 0 ||
      witnessCheck.hasBlocker;

    if (!incomplete) {
      // Rule 3: No changes and everything checked -> exit 0, NEVER "estás seguro".
      const lines = [
        lang === "es" ? "Sin cambios en lo que pude revisar" : "No changes in what I could check",
      ];
      if (hasReviewedMcpOrHooks(report, diff)) {
        lines.push(formatMcpHookScopeNotice(lang));
      }
      if (options.details) {
        lines.push(...formatDetailsBlock(report, ledger, [], lang));
      }
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    // Rule 4: No changes, but missing witness or unreadable items -> exit 3.
    const lines = [
      lang === "es"
        ? "Sin cambios en lo que pude revisar, pero la comprobación quedó incompleta:"
        : "No changes in what I could check, but verification is incomplete:",
    ];
    for (const r of witnessCheck.reasons) {
      lines.push(`  - ${safe(r)}`);
    }
    if (unreadableCount > 0) {
      lines.push(`  - ${formatUnreadableHint(unreadableCount, lang)}`);
    } else if (diff.diffStatus === "incomplete_verification") {
      lines.push(
        lang === "es"
          ? "  - Algunos elementos no pudieron comprobarse. Ver todo: --details"
          : "  - Some items could not be verified. See all: --details"
      );
    }
    if (hasReviewedMcpOrHooks(report, diff)) {
      lines.push(formatMcpHookScopeNotice(lang));
    }
    if (options.details) {
      lines.push(...formatDetailsBlock(report, ledger, [], lang));
    }
    return { exitCode: 3, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  // CHANGES DETECTED (Rules 1, 2a, 2b, 2c, 2d, 6, 7, 8)
  const changes = buildChangeItems(diff, projectDir, homeDir, extraRootByLabel);
  const labelCounts = new Map<string, number>();
  for (const c of changes) {
    labelCounts.set(c.label, (labelCounts.get(c.label) ?? 0) + 1);
  }

  const relTime = formatRelativeTime(selectedRef.createdAt, now(), lang);
  const changeCount = changes.length;

  const header =
    lang === "es"
      ? changeCount === 1
        ? `Cambió 1 cosa desde tu última foto (${relTime})`
        : `Cambiaron ${changeCount} cosas desde tu última foto (${relTime})`
      : changeCount === 1
        ? `1 thing changed since your last snapshot (${relTime})`
        : `${changeCount} things changed since your last snapshot (${relTime})`;

  const lines: string[] = [header];
  for (const c of changes) {
    lines.push(`  ${formatItemLabel(c, labelCounts)}   ${humanKind(c, lang)}`);
  }
  if (unreadableCount > 0) {
    lines.push(formatUnreadableHint(unreadableCount, lang));
  }
  if (referenceMissingUserScope) {
    lines.push(
      lang === "es"
        ? `Tu foto anterior no incluía el alcance de usuario. Si respondés «Sí», también incorpora por primera vez lo del usuario (${userItemCount} ${userItemCount === 1 ? "cosa" : "cosas"}).`
        : `Your previous snapshot did not include user scope. Answering "Yes" will also include user-level items for the first time (${userItemCount} ${userItemCount === 1 ? "item" : "items"}).`
    );
  }
  if (hasReviewedMcpOrHooks(report, diff)) {
    lines.push(formatMcpHookScopeNotice(lang));
  }
  if (options.details) {
    lines.push(...formatDetailsBlock(report, ledger, changes, lang));
  }

  // Rule 6 & Rule 2d: With changes and missing/unavailable witness — show changes,
  // explain why it cannot save, NEVER offer "Sí", never bypass protection, exit 1.
  if (witnessCheck.hasBlocker) {
    lines.push(
      lang === "es"
        ? "No puedo guardar una foto nueva porque falta protección de testigo (no se saltea la protección):"
        : "Cannot save a new snapshot because witness protection is missing (protection is not bypassed):"
    );
    for (const r of witnessCheck.reasons) lines.push(`  - ${safe(r)}`);
    lines.push(lang === "es" ? "Rutas:" : "Paths:");
    for (const c of changes) lines.push(`  - ${safe(c.displayPath)}`);
    return { exitCode: 1, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  // Rule 7: Non-interactive terminal — show only, never ask or save, exit 1.
  if (!io.isTTY) {
    return { exitCode: 1, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  io.writePreview(`${lines.join("\n")}\n`);
  const promptHeader =
    lang === "es"
      ? "¿Fuiste vos?\n  [s] Sí, fui yo   [n] No fui yo   [Enter] No estoy seguro\n> "
      : "Was this you?\n  [y] Yes, it was me   [n] No, it wasn't me   [Enter] I'm not sure\n> ";
  const firstAnswer = await io.prompt(promptHeader);
  const parsedFirst = parseYesNoAnswer(firstAnswer, lang);

  // Rule 1: Sí -> save exact shown state and promote to reference in one question, exit 0.
  if (parsedFirst === "yes") {
    return saveConfirmedSnapshot(
      summarizeDiffForSnapshot(diff),
      "Foto guardada como nueva referencia (las anteriores se conservan).",
      "Snapshot saved as the new reference (previous snapshots are preserved)."
    );
  }

  // Rule 2a: No -> write nothing, show paths, recommend reviewing before continuing, exit 1.
  if (parsedFirst === "no") {
    const noLines: string[] = [
      lang === "es"
        ? "No guardé nada. Te recomiendo revisar estas rutas antes de seguir usando el agente:"
        : "Nothing was saved. Review these paths before continuing to use the agent:",
    ];
    for (const c of changes) {
      noLines.push(`  - ${safe(c.displayPath)}`);
    }
    io.writePreview(`${noLines.join("\n")}\n`);
    return { exitCode: 1, stdout: "", stderr: "" };
  }

  // Rule 2b: "No estoy seguro" (also Enter or unrecognized answer) -> write nothing,
  // reassure, show what each change is, path, and mtime if it exists; clarify date is a clue
  // not proof; never claim who or what caused it; ask ONE more time only.
  const unsureLines: string[] = [
    lang === "es"
      ? "Es normal. A veces instalar o actualizar algo cambia otros archivos."
      : "That's normal. Sometimes installing or updating something changes other files.",
  ];
  for (const c of changes) {
    unsureLines.push(`  ${formatItemLabel(c, labelCounts)} — ${humanKind(c, lang)}`);
    unsureLines.push(
      lang === "es" ? `    Ruta: ${safe(c.displayPath)}` : `    Path: ${safe(c.displayPath)}`
    );
    const mtime = probeMtime(c.mtimeProbePaths);
    if (mtime) {
      unsureLines.push(
        lang === "es"
          ? `    Modificado: ${formatTimestamp(mtime)}`
          : `    Modified: ${formatTimestamp(mtime)}`
      );
    }
  }
  unsureLines.push(
    lang === "es"
      ? "La fecha de modificación es una pista, no una prueba."
      : "The modification date is a clue, not proof."
  );
  io.writePreview(`${unsureLines.join("\n")}\n`);

  const secondQuestion =
    lang === "es"
      ? "¿Lo reconocés ahora? [s] Sí  [Enter] Todavía no: "
      : "Do you recognize it now? [y] Yes  [Enter] Not yet: ";
  const secondAnswer = await io.prompt(secondQuestion);
  if (parseYesNoAnswer(secondAnswer, lang) === "yes") {
    return saveConfirmedSnapshot(
      summarizeDiffForSnapshot(diff),
      "Foto guardada como nueva referencia (las anteriores se conservan).",
      "Snapshot saved as the new reference (previous snapshots are preserved)."
    );
  }

  // Rule 2c: Change remains pending for next check; nothing recorded about the response.
  io.writePreview(
    lang === "es"
      ? "No guardé nada. El cambio queda pendiente para el próximo check.\n"
      : "Nothing was saved. The change remains pending for the next check.\n"
  );
  return { exitCode: 1, stdout: "", stderr: "" };
}

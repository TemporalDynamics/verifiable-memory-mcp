import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { readHashList, WitnessEntry } from "../witness.js";
import { continuityOf, historicalContinuityOf } from "../trust.js";
import { buildEntryCanonical, hashContent, hashEntry, sha256 } from "../hashing.js";
import { parseTomlStrict } from "./toml.js";
import {
  AdvisorySignal,
  AllowedUrlScheme,
  CoverageReport,
  ENV_SNAPSHOT_SCHEMA,
  EnvAuditReport,
  EnvScope,
  EnvScopeMode,
  EnvSnapshotPayload,
  HookHandlerType,
  HookRecord,
  McpServerRecord,
  McpTransportKind,
  MemoryStateSummary,
  RuleFileRecord,
  SkillFileRecord,
  SkillRecord,
  SNAPSHOT_HONESTY_DISCLAIMER,
  SnapshotDiffSummary,
  UnknownConfigNotice,
  UnverifiableCategory,
  UnverifiableItem,
  UnverifiableReason,
} from "./types.js";

const SERVICE_NAME = "verifiable-memory-mcp";
const SKIP_STATE_ROOT = "VMCP_SKIP_STATE_ROOT";

const IGNORED_DIR_NAMES = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const IGNORED_FILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

const SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".ps1",
  ".bat",
  ".cmd",
  ".rb",
  ".pl",
]);

const MAX_SIGNAL_SCAN_BYTES = 512 * 1024;
const STREAM_HASH_CHUNK_BYTES = 64 * 1024;

interface AdvisoryPattern {
  readonly code: string;
  readonly regex: RegExp;
  readonly message: string;
}

const ADVISORY_TEXT_PATTERNS: readonly AdvisoryPattern[] = [
  {
    code: "pipe_to_shell",
    regex: /\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sh|bash|zsh|python3?|node)\b/i,
    message: "Contains a download-and-pipe-to-shell pattern (review manually).",
  },
  {
    code: "encoded_shell_exec",
    regex: /\bbase64\s+(?:-d|--decode)\b[^\n|]{0,120}\|\s*(?:sh|bash|zsh)\b/i,
    message: "Contains a base64-decoded pipe-to-shell pattern (review manually).",
  },
  {
    code: "bidi_override_char",
    regex: /[\u202A-\u202E\u2066-\u2069]/,
    message: "Contains Unicode bidirectional override characters that can hide text visually.",
  },
  {
    code: "instruction_override_phrase",
    regex: /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
    message: "Contains an instruction-override phrase (review manually).",
  },
];

const PROJECT_PARENT_DIRS = [
  ".claude",
  ".agents",
  ".gemini",
  ".cursor",
  ".codex",
  ".vscode",
  ".zed",
  ".github",
] as const;

const USER_PARENT_DIRS = [
  ".claude",
  ".agents",
  ".gemini",
  ".gemini/config",
  ".gemini/antigravity",
  ".cursor",
  ".codex",
  ".codeium",
  ".config",
] as const;

const PROJECT_SKILL_ROOTS = [
  ".claude/skills",
  ".agents/skills",
  ".gemini/skills",
  ".cursor/skills",
  ".codex/skills",
] as const;

const USER_SKILL_ROOTS = [
  ".claude/skills",
  ".agents/skills",
  ".gemini/skills",
  ".gemini/config/skills",
  ".gemini/antigravity/skills",
  ".cursor/skills",
  ".codex/skills",
] as const;

const PROJECT_RULE_FILES = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  "GEMINI.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  ".github/copilot-instructions.md",
] as const;

const PROJECT_RULE_DIRS = [
  ".claude/rules",
  ".cursor/rules",
  ".gemini/rules",
] as const;

const USER_RULE_FILES = [
  ".claude/CLAUDE.md",
  ".codex/AGENTS.md",
  ".gemini/GEMINI.md",
] as const;

const USER_RULE_DIRS = [
  ".claude/rules",
  ".gemini/antigravity/rules",
] as const;

const PROJECT_MCP_CONFIGS = [
  ".mcp.json",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".gemini/settings.json",
  ".codex/config.toml",
  ".zed/settings.json",
] as const;

const USER_MCP_CONFIGS = [
  ".claude.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".cursor/mcp.json",
  ".gemini/config/mcp_config.json",
  ".gemini/antigravity/mcp_config.json",
  ".gemini/settings.json",
  ".codex/config.toml",
  ".codeium/windsurf/mcp_config.json",
  "Library/Application Support/Claude/claude_desktop_config.json",
  ".config/Claude/claude_desktop_config.json",
  "Library/Application Support/Code/User/mcp.json",
  ".config/Code/User/mcp.json",
  ".config/zed/settings.json",
] as const;

const PROJECT_HOOK_CONFIGS = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".gemini/settings.json",
] as const;

const USER_HOOK_CONFIGS = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".gemini/settings.json",
] as const;

const PROJECT_UNKNOWN_CONFIG_CANDIDATES = [
  ".mcp.yaml",
  ".mcp.yml",
  ".mcp.toml",
  "mcp.yaml",
  "mcp.yml",
  "mcp.toml",
  "opencode.json",
  ".claude/mcp.yaml",
  ".claude/mcp.yml",
  ".cursor/mcp.yaml",
  ".cursor/mcp.yml",
  ".continue/config.yaml",
  ".continue/config.json",
] as const;

const USER_UNKNOWN_CONFIG_CANDIDATES = [
  ".config/opencode/opencode.json",
  ".continue/config.yaml",
  ".continue/config.json",
  ".cline/mcp_settings.json",
] as const;

const EXCLUDED_BY_DESIGN: readonly string[] = [
  "MCP argument values (only argCount is stored)",
  "MCP command paths and compound shell strings (only safe single-token executableBasename is stored)",
  "MCP URL userinfo, path, query string, and fragment (only urlScheme, urlHost, and urlPort are stored)",
  "MCP env values and HTTP header values (only sorted key names are stored)",
  "Hook command arguments, inline scripts, prompts, and URL paths/queries (only eventName, safe matcher, handlerTypes, executable basenames, and URL hosts are stored)",
  "cwd fields, node_modules inside skills, .claude/agents, nested subdirectory AGENTS.md files, and internal contents of unsupported formats such as .mcp.yaml",
];

const COVERAGE_LIMITS: readonly string[] = [
  "Coverage status applies strictly to the declared local skill roots, rule files, MCP configs, and hooks listed in this report.",
  "Because sensitive fields are excluded by construction, changes limited to MCP argument values, env values, URL paths/queries, or inline hook flags are intentionally not detectable.",
  "Does not inspect runtime-only in-memory settings, cloud/remote SaaS settings, or arbitrary tool-specific formats outside the declared locations.",
];

// Strict allowlist validators (privacy by construction — never regex-blacklisting secrets)
const SAFE_BASENAME_REGEX = /^[A-Za-z0-9._+-]{1,48}$/;
const SAFE_HOSTNAME_REGEX = /^(?:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|\[[0-9a-f:]+\])$/;
const SAFE_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const SAFE_HEADER_KEY_REGEX = /^[A-Za-z0-9_-]{1,127}$/;
const SAFE_MATCHER_REGEX = /^[A-Za-z0-9_.*|,-]{1,64}$/;
const SAFE_EVENT_NAME_REGEX = /^[A-Za-z0-9_.-]{1,64}$/;

const KNOWN_SAFE_TOKEN_REJECT =
  /^(?:sk[-_]|pk_|rk_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|npm_|vercel_|sb_secret_|sbp_|eyJ)/i;

export interface ScanEnvironmentOptions {
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly dataDir?: string;
  readonly projectOnly?: boolean;
  readonly extraSkillDirs?: readonly string[];
  readonly now?: Date;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

export function computeProjectId(projectDir: string): {
  readonly projectId: string;
  readonly projectName: string;
  readonly canonicalDir: string;
  readonly rawResolvedDir: string;
} {
  const rawResolvedDir = path.resolve(projectDir);
  let canonicalDir = rawResolvedDir;
  try {
    canonicalDir = realpathSync(rawResolvedDir);
  } catch {
    canonicalDir = rawResolvedDir;
  }
  return {
    projectId: sha256(canonicalDir).slice(0, 16),
    projectName: path.basename(canonicalDir) || canonicalDir,
    canonicalDir,
    rawResolvedDir,
  };
}

function classifyFsError(error: unknown): UnverifiableReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  return "read_error";
}

function formatFsError(error: unknown): string {
  const err = error as NodeJS.ErrnoException | undefined;
  if (err?.code === "EACCES" || err?.code === "EPERM") {
    return "Permission denied (unreadable by current user).";
  }
  return err?.message ?? String(error);
}

type PathProbeResult =
  | { readonly state: "ok"; readonly stat: Stats }
  | { readonly state: "missing" }
  | { readonly state: "inaccessible"; readonly reason: UnverifiableReason; readonly detail: string };

/**
 * Unlike `fs.existsSync` (which silently returns `false` on `EACCES` when a
 * parent directory like `~/.claude` is `chmod 000`), `probePath` separates
 * genuine absence (`ENOENT`/`ENOTDIR`) from permission/read failures.
 */
function probePath(fullPath: string): PathProbeResult {
  try {
    return { state: "ok", stat: statSync(fullPath) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { state: "missing" };
    }
    return {
      state: "inaccessible",
      reason: classifyFsError(error),
      detail: formatFsError(error),
    };
  }
}

function recordUnverifiable(
  unverifiable: UnverifiableItem[],
  seenKeys: Set<string>,
  item: UnverifiableItem,
  signals: AdvisorySignal[],
  signalCode?: string
): void {
  const key = `${item.scope}|${item.category}|${item.path}|${item.reason}`;
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  unverifiable.push(item);
  signals.push({
    severity: "medium",
    code: signalCode ?? `unverifiable_${item.reason}`,
    subject: `${item.scope}:${item.path}`,
    message: item.detail,
  });
}

function probeParentDirectory(
  fullDir: string,
  scope: EnvScope,
  displayPath: string,
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): boolean {
  const probe = probePath(fullDir);
  if (probe.state === "missing") return false;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "directory",
        scope,
        path: displayPath,
        reason: probe.reason,
        detail: `Directory cannot be inspected: ${probe.detail}`,
      },
      signals
    );
    return false;
  }
  if (!probe.stat.isDirectory()) return false;

  try {
    accessSync(fullDir, fsConstants.R_OK | fsConstants.X_OK);
    return true;
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "directory",
        scope,
        path: displayPath,
        reason: classifyFsError(error),
        detail: `Directory is inaccessible (permission denied): ${formatFsError(error)}`,
      },
      signals
    );
    return false;
  }
}

function isCoveredByInaccessibleDirectory(
  scope: EnvScope,
  displayPath: string,
  unverifiable: readonly UnverifiableItem[]
): boolean {
  return unverifiable.some(
    (u) =>
      u.category === "directory" &&
      u.scope === scope &&
      (displayPath === u.path || displayPath.startsWith(`${u.path}/`))
  );
}

function hashFileSha256Safe(
  filePath: string
): { ok: true; hash: string } | { ok: false; reason: UnverifiableReason; detail: string } {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (error) {
    return { ok: false, reason: classifyFsError(error), detail: formatFsError(error) };
  }
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
    return { ok: true, hash: hash.digest("hex") };
  } catch (error) {
    return { ok: false, reason: classifyFsError(error), detail: formatFsError(error) };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function inspectTextForAdvisorySignals(
  filePath: string,
  size: number,
  subject: string,
  signals: AdvisorySignal[]
): void {
  if (size <= 0 || size > MAX_SIGNAL_SCAN_BYTES) return;
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    return;
  }
  if (buf.includes(0)) return;
  const text = buf.toString("utf-8");
  for (const pattern of ADVISORY_TEXT_PATTERNS) {
    if (pattern.regex.test(text)) {
      signals.push({
        severity: "medium",
        code: pattern.code,
        subject,
        message: pattern.message,
      });
    }
  }
}

function scanSkillFolder(
  skillDir: string,
  name: string,
  scope: EnvScope,
  rootLabel: string,
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): SkillRecord | null {
  const skillDisplayPath = `${rootLabel}/${name}`;
  const skillId = `${scope}:${skillDisplayPath}`;
  let rootReal: string;
  try {
    rootReal = realpathSync(skillDir);
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "skill_root",
        scope,
        path: skillDisplayPath,
        reason: classifyFsError(error),
        detail: `Skill folder could not be inspected: ${formatFsError(error)}`,
      },
      signals
    );
    return null;
  }

  // If the skill folder itself is unreadable (`chmod 000`), record it as an
  // unverifiable skill_root so diff classifies the entire skill as unverifiable
  // rather than listing its files as deleted.
  try {
    accessSync(skillDir, fsConstants.R_OK | fsConstants.X_OK);
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "skill_root",
        scope,
        path: skillDisplayPath,
        reason: classifyFsError(error),
        detail: `Skill folder cannot be listed: ${formatFsError(error)}`,
      },
      signals
    );
    return null;
  }

  const files: SkillFileRecord[] = [];
  const unreadableFiles: string[] = [];
  const visitedDirs = new Set<string>([rootReal]);
  let scriptOrExecCount = 0;

  function recordFile(fullPath: string, relPath: string, size: number, mode: number, entryName: string): void {
    const hashed = hashFileSha256Safe(fullPath);
    if (!hashed.ok) {
      unreadableFiles.push(relPath);
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "skill_file",
          scope,
          path: `${skillDisplayPath}/${relPath}`,
          reason: hashed.reason,
          detail: `Skill file could not be read: ${hashed.detail}`,
        },
        signals
      );
      return;
    }

    const executable = (mode & 0o111) !== 0;
    const ext = path.extname(entryName).toLowerCase();
    if (executable || SCRIPT_EXTENSIONS.has(ext)) scriptOrExecCount++;

    files.push({
      relativePath: relPath,
      sha256: hashed.hash,
      size,
      executable,
    });
    inspectTextForAdvisorySignals(fullPath, size, `${skillId}:${relPath}`, signals);
  }

  function walk(currentDir: string): void {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      const relDir = toPosixPath(path.relative(skillDir, currentDir)) || ".";
      unreadableFiles.push(relDir);
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "skill_file",
          scope,
          path: relDir === "." ? skillDisplayPath : `${skillDisplayPath}/${relDir}`,
          reason: classifyFsError(error),
          detail: `Directory inside skill folder could not be listed: ${formatFsError(error)}`,
        },
        signals
      );
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (IGNORED_FILE_NAMES.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = toPosixPath(path.relative(skillDir, fullPath));
      let lstat;
      try {
        lstat = lstatSync(fullPath);
      } catch (error) {
        unreadableFiles.push(relPath);
        recordUnverifiable(
          unverifiable,
          seenUnverifiable,
          {
            category: "skill_file",
            scope,
            path: `${skillDisplayPath}/${relPath}`,
            reason: classifyFsError(error),
            detail: formatFsError(error),
          },
          signals
        );
        continue;
      }

      if (lstat.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync(fullPath);
        } catch {
          recordUnverifiable(
            unverifiable,
            seenUnverifiable,
            {
              category: "skill_file",
              scope,
              path: `${skillDisplayPath}/${relPath}`,
              reason: "broken_symlink",
              detail: `Broken symlink skipped inside skill folder: ${relPath}`,
            },
            signals,
            "skill_broken_symlink"
          );
          continue;
        }
        if (!isWithinRoot(targetReal, rootReal)) {
          recordUnverifiable(
            unverifiable,
            seenUnverifiable,
            {
              category: "skill_file",
              scope,
              path: `${skillDisplayPath}/${relPath}`,
              reason: "symlink_escaped",
              detail: `Symlink pointing outside skill folder was skipped: ${relPath}`,
            },
            signals,
            "skill_symlink_escaped"
          );
          continue;
        }
        const targetProbe = probePath(targetReal);
        if (targetProbe.state !== "ok") {
          if (targetProbe.state === "inaccessible") {
            unreadableFiles.push(relPath);
            recordUnverifiable(
              unverifiable,
              seenUnverifiable,
              {
                category: "skill_file",
                scope,
                path: `${skillDisplayPath}/${relPath}`,
                reason: targetProbe.reason,
                detail: targetProbe.detail,
              },
              signals
            );
          }
          continue;
        }
        if (targetProbe.stat.isDirectory()) {
          if (!visitedDirs.has(targetReal)) {
            visitedDirs.add(targetReal);
            walk(fullPath);
          }
          continue;
        }
        if (targetProbe.stat.isFile()) {
          recordFile(fullPath, relPath, targetProbe.stat.size, targetProbe.stat.mode, entry.name);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name)) continue;
        let dirReal: string;
        try {
          dirReal = realpathSync(fullPath);
        } catch (error) {
          unreadableFiles.push(relPath);
          recordUnverifiable(
            unverifiable,
            seenUnverifiable,
            {
              category: "skill_file",
              scope,
              path: `${skillDisplayPath}/${relPath}`,
              reason: classifyFsError(error),
              detail: formatFsError(error),
            },
            signals
          );
          continue;
        }
        if (!visitedDirs.has(dirReal)) {
          visitedDirs.add(dirReal);
          walk(fullPath);
        }
        continue;
      }

      if (!lstat.isFile()) continue;
      recordFile(fullPath, relPath, lstat.size, lstat.mode, entry.name);
    }
  }

  walk(skillDir);

  if (files.length === 0 && unreadableFiles.length === 0) return null;

  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  unreadableFiles.sort();

  const folderHash = sha256(
    canonicalJson({
      files: files.map((f) => [f.relativePath, f.sha256, f.size, f.executable]),
      unreadableFiles,
    })
  );
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);

  if (scriptOrExecCount > 0) {
    signals.push({
      severity: "info",
      code: "skill_contains_scripts",
      subject: skillId,
      message: `Skill folder contains ${scriptOrExecCount} script or executable file(s); full folder is hashed.`,
    });
  }

  return {
    id: skillId,
    name,
    scope,
    rootLabel,
    folderHash,
    fileCount: files.length,
    totalBytes,
    files,
    unreadableFiles,
  };
}

function scanSkillRoot(
  rootPath: string,
  scope: EnvScope,
  rootLabel: string,
  seenSkillRealPaths: Set<string>,
  skills: SkillRecord[],
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): void {
  if (isCoveredByInaccessibleDirectory(scope, rootLabel, unverifiable)) return;

  const probe = probePath(rootPath);
  if (probe.state === "missing") return;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "skill_root",
        scope,
        path: rootLabel,
        reason: probe.reason,
        detail: `Skill root could not be accessed: ${probe.detail}`,
      },
      signals
    );
    return;
  }
  if (!probe.stat.isDirectory()) return;

  const skillMdProbe = probePath(path.join(rootPath, "SKILL.md"));
  if (skillMdProbe.state === "ok") {
    let real: string;
    try {
      real = realpathSync(rootPath);
    } catch {
      return;
    }
    if (!seenSkillRealPaths.has(real)) {
      seenSkillRealPaths.add(real);
      const record = scanSkillFolder(
        rootPath,
        path.basename(rootPath),
        scope,
        rootLabel,
        unverifiable,
        seenUnverifiable,
        signals
      );
      if (record) skills.push(record);
    }
    return;
  }

  let children;
  try {
    children = readdirSync(rootPath, { withFileTypes: true });
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "skill_root",
        scope,
        path: rootLabel,
        reason: classifyFsError(error),
        detail: `Skill root directory could not be listed: ${formatFsError(error)}`,
      },
      signals
    );
    return;
  }
  children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const child of children) {
    if (IGNORED_DIR_NAMES.has(child.name) || IGNORED_FILE_NAMES.has(child.name)) continue;
    const childPath = path.join(rootPath, child.name);
    const childProbe = probePath(childPath);
    if (childProbe.state === "missing") continue;
    if (childProbe.state === "inaccessible") {
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "skill_root",
          scope,
          path: `${rootLabel}/${child.name}`,
          reason: childProbe.reason,
          detail: childProbe.detail,
        },
        signals
      );
      continue;
    }
    if (!childProbe.stat.isDirectory()) continue;
    let childReal: string;
    try {
      childReal = realpathSync(childPath);
    } catch {
      continue;
    }
    if (seenSkillRealPaths.has(childReal)) continue;
    seenSkillRealPaths.add(childReal);

    const record = scanSkillFolder(
      childPath,
      child.name,
      scope,
      rootLabel,
      unverifiable,
      seenUnverifiable,
      signals
    );
    if (record) skills.push(record);
  }
}

function collectRuleFile(
  filePath: string,
  scope: EnvScope,
  relativePath: string,
  seenRuleRealPaths: Set<string>,
  rules: RuleFileRecord[],
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): void {
  const normalizedRel = toPosixPath(relativePath);
  if (isCoveredByInaccessibleDirectory(scope, normalizedRel, unverifiable)) return;

  const probe = probePath(filePath);
  if (probe.state === "missing") return;
  const id = `${scope}:${normalizedRel}`;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "rule",
        scope,
        path: normalizedRel,
        reason: probe.reason,
        detail: `Rule file could not be inspected: ${probe.detail}`,
      },
      signals
    );
    return;
  }
  if (!probe.stat.isFile()) return;

  let real: string;
  try {
    real = realpathSync(filePath);
  } catch {
    return;
  }
  if (seenRuleRealPaths.has(real)) return;
  seenRuleRealPaths.add(real);

  const hashed = hashFileSha256Safe(filePath);
  if (!hashed.ok) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "rule",
        scope,
        path: normalizedRel,
        reason: hashed.reason,
        detail: `Rule file is unreadable and unverifiable: ${hashed.detail}`,
      },
      signals
    );
    return;
  }

  rules.push({
    id,
    scope,
    relativePath: normalizedRel,
    sha256: hashed.hash,
    size: probe.stat.size,
  });
  inspectTextForAdvisorySignals(filePath, probe.stat.size, id, signals);
}

function collectRuleDir(
  baseDir: string,
  relDir: string,
  scope: EnvScope,
  pathPrefix: string,
  seenRuleRealPaths: Set<string>,
  rules: RuleFileRecord[],
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): void {
  const displayDir = `${pathPrefix}${relDir}`;
  if (isCoveredByInaccessibleDirectory(scope, displayDir, unverifiable)) return;

  const fullDir = path.join(baseDir, relDir);
  const probe = probePath(fullDir);
  if (probe.state === "missing") return;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "rule",
        scope,
        path: displayDir,
        reason: probe.reason,
        detail: `Rule directory could not be accessed: ${probe.detail}`,
      },
      signals
    );
    return;
  }
  if (!probe.stat.isDirectory()) return;

  let rootReal: string;
  try {
    rootReal = realpathSync(fullDir);
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "rule",
        scope,
        path: displayDir,
        reason: classifyFsError(error),
        detail: formatFsError(error),
      },
      signals
    );
    return;
  }

  const visited = new Set<string>([rootReal]);
  function walk(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const rel = `${pathPrefix}${toPosixPath(path.relative(baseDir, dir))}`;
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "rule",
          scope,
          path: rel,
          reason: classifyFsError(error),
          detail: `Rule directory could not be listed: ${formatFsError(error)}`,
        },
        signals
      );
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (IGNORED_FILE_NAMES.has(entry.name) || IGNORED_DIR_NAMES.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const entryProbe = probePath(fullPath);
      if (entryProbe.state === "missing") continue;
      if (entryProbe.state === "inaccessible") {
        const rel = `${pathPrefix}${toPosixPath(path.relative(baseDir, fullPath))}`;
        recordUnverifiable(
          unverifiable,
          seenUnverifiable,
          {
            category: "rule",
            scope,
            path: rel,
            reason: entryProbe.reason,
            detail: entryProbe.detail,
          },
          signals
        );
        continue;
      }
      if (entryProbe.stat.isDirectory()) {
        let dirReal: string;
        try {
          dirReal = realpathSync(fullPath);
        } catch {
          continue;
        }
        if (isWithinRoot(dirReal, rootReal) && !visited.has(dirReal)) {
          visited.add(dirReal);
          walk(fullPath);
        }
      } else if (entryProbe.stat.isFile()) {
        const rel = `${pathPrefix}${toPosixPath(path.relative(baseDir, fullPath))}`;
        collectRuleFile(fullPath, scope, rel, seenRuleRealPaths, rules, unverifiable, seenUnverifiable, signals);
      }
    }
  }

  walk(fullDir);
}

/**
 * Privacy-by-construction allowlist extractor for executable binary names.
 * Rejects compound commands, spaces, assignments, URIs, and secret-like tokens.
 */
export function extractSafeExecutableBasename(raw: unknown): {
  readonly basename: string | null;
  readonly omittedPathOrCommand: boolean;
} {
  if (typeof raw !== "string") return { basename: null, omittedPathOrCommand: false };
  const trimmed = raw.trim();
  if (!trimmed) return { basename: null, omittedPathOrCommand: false };

  // Compound shell commands, inline env assignments, flags, or URIs are never kept
  if (/[\s=;|&$`'"()<>:]/.test(trimmed)) {
    return { basename: "[omitted]", omittedPathOrCommand: true };
  }

  const base = path.posix.basename(trimmed.replace(/\\/g, "/"));
  const hadPathPrefix = base !== trimmed;

  if (!SAFE_BASENAME_REGEX.test(base) || KNOWN_SAFE_TOKEN_REJECT.test(base)) {
    return { basename: "[omitted]", omittedPathOrCommand: true };
  }

  // Reject high-entropy secret-like basenames (e.g. random 24+ char mixed/hex strings without normal binary shape)
  const hasUpper = /[A-Z]/.test(base);
  const hasLower = /[a-z]/.test(base);
  const hasDigit = /[0-9]/.test(base);
  if ((base.length >= 20 && hasUpper && hasLower && hasDigit) || /^[0-9a-f]{24,}$/i.test(base)) {
    return { basename: "[omitted]", omittedPathOrCommand: true };
  }

  return { basename: base, omittedPathOrCommand: hadPathPrefix };
}

/**
 * Privacy-by-construction allowlist extractor for URLs.
 * Keeps ONLY allowlisted scheme, bare hostname, and explicit port.
 * NEVER stores username, password, pathname, query string, or fragment.
 */
export function extractSafeUrlParts(rawUrl: unknown): {
  readonly urlScheme: AllowedUrlScheme | null;
  readonly urlHost: string | null;
  readonly urlPort: number | null;
  readonly omittedUrlParts: boolean;
} {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { urlScheme: null, urlHost: null, urlPort: null, omittedUrlParts: false };
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { urlScheme: null, urlHost: null, urlPort: null, omittedUrlParts: true };
  }

  const proto = parsed.protocol.replace(/:$/, "").toLowerCase();
  const urlScheme: AllowedUrlScheme =
    proto === "https" || proto === "http" || proto === "wss" || proto === "ws"
      ? proto
      : "other";

  const rawHost = parsed.hostname.toLowerCase();
  const hostSafe =
    rawHost.length > 0 && SAFE_HOSTNAME_REGEX.test(rawHost) && !KNOWN_SAFE_TOKEN_REJECT.test(rawHost);
  const urlHost = hostSafe ? rawHost : "[omitted]";
  const urlPort = parsed.port ? Number(parsed.port) : null;

  const hasOmitted =
    !hostSafe ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    (parsed.pathname.length > 0 && parsed.pathname !== "/") ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0;

  return {
    urlScheme,
    urlHost,
    urlPort: Number.isSafeInteger(urlPort) ? urlPort : null,
    omittedUrlParts: hasOmitted,
  };
}

function extractSafeKeyNames(obj: unknown, keyRegex: RegExp): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const keys = Object.keys(obj as Record<string, unknown>);
  const out = keys.map((k) => (keyRegex.test(k) && !KNOWN_SAFE_TOKEN_REJECT.test(k) ? k : "[omitted_key]"));
  return [...new Set(out)].sort();
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside JSON strings so VS Code / Cursor / Zed JSONC files parse cleanly.
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out.replace(/,\s*([}\]])/g, "$1");
}

function buildAllowedMcpServer(
  name: string,
  rawConfig: Record<string, unknown>,
  scope: EnvScope,
  sourceFile: string
): McpServerRecord {
  const rawCommand =
    typeof rawConfig.command === "string"
      ? rawConfig.command
      : typeof rawConfig.command === "object" &&
          rawConfig.command !== null &&
          typeof (rawConfig.command as Record<string, unknown>).path === "string"
        ? ((rawConfig.command as Record<string, unknown>).path as string)
        : null;

  const { basename: executableBasename, omittedPathOrCommand } =
    extractSafeExecutableBasename(rawCommand);

  const rawUrl = rawConfig.url ?? rawConfig.serverUrl ?? rawConfig.httpUrl;
  const { urlScheme, urlHost, urlPort, omittedUrlParts } = extractSafeUrlParts(rawUrl);

  const rawType = typeof rawConfig.type === "string" ? rawConfig.type.toLowerCase() : null;
  let transport: McpTransportKind = "unknown";
  if (rawType === "stdio" || (rawCommand !== null && !rawType)) {
    transport = "stdio";
  } else if (rawType === "sse") {
    transport = "sse";
  } else if (rawType === "http" || rawType === "streamable-http" || rawType === "streamablehttp") {
    transport = "http";
  } else if (urlScheme !== null) {
    transport = "http";
  }

  const rawArgs =
    Array.isArray(rawConfig.args)
      ? rawConfig.args
      : typeof rawConfig.command === "object" &&
          rawConfig.command !== null &&
          Array.isArray((rawConfig.command as Record<string, unknown>).args)
        ? ((rawConfig.command as Record<string, unknown>).args as unknown[])
        : null;
  const argCount =
    typeof rawConfig.__argCount === "number"
      ? rawConfig.__argCount
      : rawArgs
        ? rawArgs.length
        : 0;

  const envObj =
    rawConfig.env && typeof rawConfig.env === "object" && !Array.isArray(rawConfig.env)
      ? rawConfig.env
      : typeof rawConfig.command === "object" &&
          rawConfig.command !== null &&
          (rawConfig.command as Record<string, unknown>).env
        ? (rawConfig.command as Record<string, unknown>).env
        : null;
  const envKeys = extractSafeKeyNames(envObj, SAFE_ENV_KEY_REGEX);

  const headerObj =
    rawConfig.headers && typeof rawConfig.headers === "object" && !Array.isArray(rawConfig.headers)
      ? rawConfig.headers
      : rawConfig.http_headers &&
          typeof rawConfig.http_headers === "object" &&
          !Array.isArray(rawConfig.http_headers)
        ? rawConfig.http_headers
        : null;
  const headerKeys = extractSafeKeyNames(headerObj, SAFE_HEADER_KEY_REGEX);

  const disabled = rawConfig.disabled === true || rawConfig.enabled === false;

  const omittedFields: string[] = [];
  if (omittedPathOrCommand) omittedFields.push("command_path_or_flags");
  if (argCount > 0) omittedFields.push("args");
  if (omittedUrlParts) omittedFields.push("url_path_query_or_auth");
  if (envKeys.length > 0) omittedFields.push("env_values");
  if (headerKeys.length > 0) omittedFields.push("header_values");
  if (typeof rawConfig.cwd === "string") omittedFields.push("cwd");
  omittedFields.sort();

  const allowlistedCore = {
    name,
    transport,
    executableBasename,
    argCount,
    urlScheme,
    urlHost,
    urlPort,
    envKeys,
    headerKeys,
    disabled,
  };
  const configHash = sha256(canonicalJson(allowlistedCore));
  const id = `${scope}:${sourceFile}#${name}`;

  return {
    id,
    name,
    scope,
    sourceFile,
    transport,
    executableBasename,
    argCount,
    urlScheme,
    urlHost,
    urlPort,
    envKeys,
    headerKeys,
    disabled,
    omittedFields,
    configHash,
  };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseCodexTomlMcpServers(
  content: string,
  scope: EnvScope,
  sourceFile: string
): { readonly ok: true; readonly servers: McpServerRecord[] } | { readonly ok: false } {
  const parsed = parseTomlStrict(content);
  if (!parsed.ok) {
    return { ok: false };
  }

  const rawServers = parsed.value.mcp_servers;
  if (rawServers === undefined) {
    return { ok: true, servers: [] };
  }
  if (!isPlainRecord(rawServers)) {
    return { ok: false };
  }

  const servers: McpServerRecord[] = [];
  for (const name of Object.keys(rawServers).sort()) {
    const cfg = rawServers[name];
    if (!isPlainRecord(cfg)) {
      return { ok: false };
    }
    if (cfg.env !== undefined && !isPlainRecord(cfg.env)) return { ok: false };
    if (cfg.http_headers !== undefined && !isPlainRecord(cfg.http_headers)) return { ok: false };
    if (cfg.headers !== undefined && !isPlainRecord(cfg.headers)) return { ok: false };
    if (cfg.args !== undefined && !Array.isArray(cfg.args)) return { ok: false };

    // Reject nested objects inside env/headers (ambiguous structure — fail closed)
    for (const mapVal of [cfg.env, cfg.http_headers, cfg.headers]) {
      if (isPlainRecord(mapVal)) {
        for (const v of Object.values(mapVal)) {
          if (typeof v === "object" && v !== null) {
            return { ok: false };
          }
        }
      }
    }

    servers.push(buildAllowedMcpServer(name, cfg, scope, sourceFile));
  }

  return { ok: true, servers };
}

function scanHooksFromObject(
  obj: Record<string, unknown>,
  scope: EnvScope,
  sourceFile: string,
  hooks: HookRecord[]
): void {
  const rawHooks = obj.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) return;

  const eventNames = Object.keys(rawHooks as Record<string, unknown>).sort();
  for (const rawEventName of eventNames) {
    const eventName = SAFE_EVENT_NAME_REGEX.test(rawEventName) ? rawEventName : "[omitted_event]";
    const entries = (rawHooks as Record<string, unknown>)[rawEventName];
    if (!Array.isArray(entries)) continue;

    for (let idx = 0; idx < entries.length; idx++) {
      const entry = entries[idx];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const entryObj = entry as Record<string, unknown>;

      const rawMatcher = entryObj.matcher;
      const matcher =
        typeof rawMatcher === "string"
          ? SAFE_MATCHER_REGEX.test(rawMatcher) && !KNOWN_SAFE_TOKEN_REJECT.test(rawMatcher)
            ? rawMatcher
            : "[omitted]"
          : null;

      const rawHandlers: unknown[] = Array.isArray(entryObj.hooks) ? entryObj.hooks : [entryObj];
      const handlerTypes: HookHandlerType[] = [];
      const handlerExecutables: string[] = [];
      const handlerUrlHosts: string[] = [];

      for (const h of rawHandlers) {
        if (!h || typeof h !== "object" || Array.isArray(h)) continue;
        const hObj = h as Record<string, unknown>;
        const rawType = typeof hObj.type === "string" ? hObj.type.toLowerCase() : "unknown";
        const hType: HookHandlerType =
          rawType === "command" || rawType === "prompt" || rawType === "http" || rawType === "agent"
            ? rawType
            : "unknown";
        handlerTypes.push(hType);

        if (hType === "command" && typeof hObj.command === "string") {
          const firstToken = hObj.command.trim().split(/\s+/)[0] ?? "";
          const { basename } = extractSafeExecutableBasename(firstToken);
          handlerExecutables.push(basename ?? "[omitted]");
        } else if (hType === "http" && typeof hObj.url === "string") {
          const { urlHost } = extractSafeUrlParts(hObj.url);
          handlerUrlHosts.push(urlHost ?? "[omitted]");
        }
      }

      const allowlistedCore = {
        eventName,
        matcher,
        handlerCount: handlerTypes.length,
        handlerTypes,
        handlerExecutables,
        handlerUrlHosts,
      };
      const configHash = sha256(canonicalJson(allowlistedCore));
      const id = `${scope}:${sourceFile}#${eventName}[${idx}]`;

      hooks.push({
        id,
        scope,
        sourceFile,
        eventName,
        matcher,
        handlerCount: handlerTypes.length,
        handlerTypes,
        handlerExecutables,
        handlerUrlHosts,
        configHash,
      });
    }
  }
}

function normalizePathKeyForCompare(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  try {
    return realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

function scanMcpConfigFile(
  filePath: string,
  scope: EnvScope,
  sourceFile: string,
  options: {
    readonly projectCanonicalDir: string;
    readonly projectRawDir: string;
    readonly includeUserLevel: boolean;
    readonly scanHooks: boolean;
  },
  servers: McpServerRecord[],
  hooks: HookRecord[],
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  unknownConfigs: UnknownConfigNotice[],
  signals: AdvisorySignal[]
): void {
  if (isCoveredByInaccessibleDirectory(scope, sourceFile, unverifiable)) return;

  const probe = probePath(filePath);
  if (probe.state === "missing") return;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "mcp_config",
        scope,
        path: sourceFile,
        reason: probe.reason,
        detail: `MCP config could not be accessed: ${probe.detail}`,
      },
      signals
    );
    return;
  }
  if (!probe.stat.isFile()) return;

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf-8");
  } catch (error) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "mcp_config",
        scope,
        path: sourceFile,
        reason: classifyFsError(error),
        detail: `MCP config file is unreadable and unverifiable: ${formatFsError(error)}`,
      },
      signals
    );
    return;
  }

  if (filePath.endsWith(".toml")) {
    const tomlRes = parseCodexTomlMcpServers(rawText, scope, sourceFile);
    if (!tomlRes.ok) {
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "mcp_config",
          scope,
          path: sourceFile,
          reason: "parse_error",
          detail:
            "MCP TOML configuration file is malformed, ambiguous, or unsupported and could not be verified (no raw content persisted).",
        },
        signals,
        "mcp_config_parse_error"
      );
      return;
    }
    servers.push(...tomlRes.servers);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(rawText));
  } catch {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "mcp_config",
        scope,
        path: sourceFile,
        reason: "parse_error",
        detail: "MCP configuration file could not be parsed as JSON/JSONC.",
      },
      signals,
      "mcp_config_parse_error"
    );
    return;
  }

  if (!isPlainRecord(parsed)) {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "mcp_config",
        scope,
        path: sourceFile,
        reason: "parse_error",
        detail:
          "MCP JSON configuration root is not a JSON object (e.g. array, null, or primitive) and could not be verified (no raw content persisted).",
      },
      signals,
      "mcp_config_parse_error"
    );
    return;
  }
  const obj = parsed;

  // Special handling for ~/.claude.json:
  // `claude mcp add` (without --scope user) writes under `projects[<projectDir>].mcpServers`.
  if (sourceFile === "~/.claude.json") {
    if (
      (options.includeUserLevel && obj.mcpServers !== undefined && !isPlainRecord(obj.mcpServers)) ||
      (obj.projects !== undefined && !isPlainRecord(obj.projects))
    ) {
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "mcp_config",
          scope,
          path: sourceFile,
          reason: "parse_error",
          detail:
            "Claude configuration has an ambiguous or invalid mcpServers/projects structure and could not be verified (no raw content persisted).",
        },
        signals,
        "mcp_config_parse_error"
      );
      return;
    }

    if (options.includeUserLevel && isPlainRecord(obj.mcpServers)) {
      const group = obj.mcpServers as Record<string, unknown>;
      for (const name of Object.keys(group).sort()) {
        const cfg = group[name];
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
        servers.push(buildAllowedMcpServer(name, cfg as Record<string, unknown>, "user", sourceFile));
      }
    }

    if (obj.projects && typeof obj.projects === "object" && !Array.isArray(obj.projects)) {
      const projectsObj = obj.projects as Record<string, unknown>;
      const targetCanonical = options.projectCanonicalDir.replace(/[\\/]+$/, "");
      const targetRaw = options.projectRawDir.replace(/[\\/]+$/, "");
      for (const [projKey, projVal] of Object.entries(projectsObj)) {
        if (!projVal || typeof projVal !== "object" || Array.isArray(projVal)) continue;
        const normKey = normalizePathKeyForCompare(projKey);
        if (normKey !== targetCanonical && normKey !== targetRaw) continue;
        const projMcp = (projVal as Record<string, unknown>).mcpServers;
        if (!projMcp || typeof projMcp !== "object" || Array.isArray(projMcp)) continue;
        const group = projMcp as Record<string, unknown>;
        for (const name of Object.keys(group).sort()) {
          const cfg = group[name];
          if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
          servers.push(
            buildAllowedMcpServer(name, cfg as Record<string, unknown>, "project", "~/.claude.json[project]")
          );
        }
      }
    }
    return;
  }

  if (options.scanHooks) {
    scanHooksFromObject(obj, scope, sourceFile, hooks);
  }

  for (const key of ["mcpServers", "servers", "context_servers"] as const) {
    if (obj[key] !== undefined && !isPlainRecord(obj[key])) {
      recordUnverifiable(
        unverifiable,
        seenUnverifiable,
        {
          category: "mcp_config",
          scope,
          path: sourceFile,
          reason: "parse_error",
          detail:
            "MCP JSON configuration has an ambiguous or invalid server map structure and could not be verified (no raw content persisted).",
        },
        signals,
        "mcp_config_parse_error"
      );
      return;
    }
  }

  const serverGroups: Array<Record<string, unknown>> = [];
  if (isPlainRecord(obj.mcpServers)) serverGroups.push(obj.mcpServers);
  if (isPlainRecord(obj.servers)) serverGroups.push(obj.servers);
  if (isPlainRecord(obj.context_servers)) serverGroups.push(obj.context_servers);

  const isDedicatedMcpFile = /(?:^|\/)\.?mcp[^/]*\.json$/i.test(sourceFile);
  if (isDedicatedMcpFile && serverGroups.length === 0 && Object.keys(obj).length > 0) {
    unknownConfigs.push({
      scope,
      path: sourceFile,
      reason: "unrecognized_schema",
      sha256: sha256(rawText),
      size: probe.stat.size,
      message:
        "MCP config file uses an unrecognized JSON structure (expected `mcpServers`, `servers`, or `context_servers`); coverage is partial.",
    });
    signals.push({
      severity: "info",
      code: "unknown_config_schema",
      subject: `${scope}:${sourceFile}`,
      message: "MCP config file uses an unrecognized schema; its servers were not parsed.",
    });
    return;
  }

  for (const group of serverGroups) {
    const names = Object.keys(group).sort();
    for (const name of names) {
      const cfg = group[name];
      if (!isPlainRecord(cfg)) {
        recordUnverifiable(
          unverifiable,
          seenUnverifiable,
          {
            category: "mcp_config",
            scope,
            path: sourceFile,
            reason: "parse_error",
            detail:
              "MCP JSON configuration contains an invalid or ambiguous server entry and could not be verified (no raw content persisted).",
          },
          signals,
          "mcp_config_parse_error"
        );
        return;
      }
      if (
        (cfg.env !== undefined && !isPlainRecord(cfg.env)) ||
        (cfg.headers !== undefined && !isPlainRecord(cfg.headers)) ||
        (cfg.http_headers !== undefined && !isPlainRecord(cfg.http_headers)) ||
        (cfg.args !== undefined && !Array.isArray(cfg.args))
      ) {
        recordUnverifiable(
          unverifiable,
          seenUnverifiable,
          {
            category: "mcp_config",
            scope,
            path: sourceFile,
            reason: "parse_error",
            detail:
              "MCP JSON configuration contains an ambiguous field type and could not be verified (no raw content persisted).",
          },
          signals,
          "mcp_config_parse_error"
        );
        return;
      }
      servers.push(buildAllowedMcpServer(name, cfg, scope, sourceFile));
    }
  }
}

function detectUnknownConfigFile(
  filePath: string,
  scope: EnvScope,
  displayPath: string,
  unknownConfigs: UnknownConfigNotice[],
  unverifiable: UnverifiableItem[],
  seenUnverifiable: Set<string>,
  signals: AdvisorySignal[]
): void {
  if (isCoveredByInaccessibleDirectory(scope, displayPath, unverifiable)) return;

  const probe = probePath(filePath);
  if (probe.state === "missing") return;
  if (probe.state === "inaccessible") {
    recordUnverifiable(
      unverifiable,
      seenUnverifiable,
      {
        category: "mcp_config",
        scope,
        path: displayPath,
        reason: probe.reason,
        detail: probe.detail,
      },
      signals
    );
    return;
  }
  if (!probe.stat.isFile()) return;

  const hashed = hashFileSha256Safe(filePath);
  unknownConfigs.push({
    scope,
    path: displayPath,
    reason: "unsupported_format",
    sha256: hashed.ok ? hashed.hash : null,
    size: probe.stat.size,
    message:
      "Configuration file detected, but this format/tool is outside VMMCP 0.4.0's parser coverage.",
  });
  signals.push({
    severity: "info",
    code: "unknown_config_format",
    subject: `${scope}:${displayPath}`,
    message: "Unsupported configuration format detected; reported as a coverage boundary.",
  });
}

export function inspectMemoryStateReadOnly(dataDir: string): MemoryStateSummary {
  const dbPath = path.join(dataDir, "memory.db");
  const accountName = `state-root-${sha256(dbPath).slice(0, 16)}`;

  const probe = probePath(dbPath);
  if (probe.state === "missing") {
    return {
      status: "not_initialized",
      dbExists: false,
      entryCount: 0,
      headHash: null,
      chainValid: null,
      witnessStatus: "not_initialized",
      detail: "No memory database exists yet at this data directory.",
    };
  }
  if (probe.state === "inaccessible") {
    return {
      status: "altered",
      dbExists: true,
      entryCount: 0,
      headHash: null,
      chainValid: false,
      witnessStatus: "unavailable",
      detail: `Memory database is inaccessible: ${probe.detail}`,
    };
  }

  let database: Database.Database | null = null;
  let rows: Array<{
    content: string;
    content_hash: string;
    prev_hash: string | null;
    entry_hash: string;
    created_at: string;
  }> = [];

  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries'")
      .get() as { name: string } | undefined;
    if (!table) {
      return {
        status: "empty",
        dbExists: true,
        entryCount: 0,
        headHash: null,
        chainValid: true,
        witnessStatus: "empty",
        detail: "Database exists but has no entries table yet.",
      };
    }
    rows = database
      .prepare("SELECT content, content_hash, prev_hash, entry_hash, created_at FROM entries ORDER BY rowid ASC")
      .all() as typeof rows;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      status: "altered",
      dbExists: true,
      entryCount: 0,
      headHash: null,
      chainValid: false,
      witnessStatus: "unavailable",
      detail: `Failed to read memory database: ${msg}`,
    };
  } finally {
    try {
      database?.close();
    } catch {
      // ignore close errors
    }
  }

  let expectedPrev: string | null = null;
  let chainValid = true;
  let firstBrokenIndex: number | null = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const contentOk = hashContent(row.content) === row.content_hash;
    const linkOk = row.prev_hash === expectedPrev;
    const entryOk =
      hashEntry(buildEntryCanonical(row.content_hash, row.prev_hash, row.created_at)) === row.entry_hash;
    if (!contentOk || !linkOk || !entryOk) {
      chainValid = false;
      firstBrokenIndex = i;
      break;
    }
    expectedPrev = row.entry_hash;
  }

  const headHash = rows.length > 0 ? rows[rows.length - 1]!.entry_hash : null;
  const skipStateRoot = process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";

  if (!chainValid) {
    return {
      status: "altered",
      dbExists: true,
      entryCount: rows.length,
      headHash,
      chainValid: false,
      witnessStatus: skipStateRoot ? "skipped" : "mismatch",
      detail: `Hash chain verification failed at entry index ${firstBrokenIndex}.`,
    };
  }

  if (skipStateRoot) {
    if (rows.length === 0) {
      return {
        status: "empty",
        dbExists: true,
        entryCount: 0,
        headHash: null,
        chainValid: true,
        witnessStatus: "skipped",
        detail: "Memory database is empty (State Root check skipped by VMCP_SKIP_STATE_ROOT=true).",
      };
    }
    return {
      status: "unwitnessed",
      dbExists: true,
      entryCount: rows.length,
      headHash,
      chainValid: true,
      witnessStatus: "skipped",
      detail: "Hash chain is intact, but OS keychain State Root check was skipped (VMCP_SKIP_STATE_ROOT=true).",
    };
  }

  let keychainRoot: string | null;
  try {
    keychainRoot = new WitnessEntry(SERVICE_NAME, accountName).resolve();
  } catch {
    if (rows.length === 0) {
      return {
        status: "empty",
        dbExists: true,
        entryCount: 0,
        headHash: null,
        chainValid: true,
        witnessStatus: "unavailable",
        detail: "Memory database is empty; OS keychain witness is unavailable.",
      };
    }
    return {
      status: "unwitnessed",
      dbExists: true,
      entryCount: rows.length,
      headHash,
      chainValid: true,
      witnessStatus: "unavailable",
      detail: "Hash chain is intact, but the OS keychain witness is unavailable.",
    };
  }

  // Only outcomes that would read as good depend on the list of recoveries.
  const log = readHashList(new WitnessEntry(SERVICE_NAME, `recovery-log-${sha256(dbPath).slice(0, 16)}`));
  const missing = continuityOf(rows.map((r) => ({ content: r.content, entryHash: r.entry_hash })), log.hashes)
    ?.missingRecoveryRecords.length;
  const good = keychainRoot === (rows.length ? headHash : null);
  if (good && !log.complete && !missing) {
    return {
      status: rows.length ? "unwitnessed" : "empty",
      dbExists: true,
      entryCount: rows.length,
      headHash: rows.length ? headHash : null,
      chainValid: true,
      witnessStatus: "unavailable",
      detail: "The list of recoveries in the OS keychain cannot be read, so this history cannot be verified.",
    };
  }

  if (rows.length === 0) {
    if (keychainRoot !== null) {
      return {
        status: "altered",
        dbExists: true,
        entryCount: 0,
        headHash: null,
        chainValid: true,
        witnessStatus: "unexpected_when_empty",
        detail: "Memory database is empty, but an OS keychain State Root is still present (possible deletion).",
      };
    }
    return {
      status: "empty",
      dbExists: true,
      entryCount: 0,
      headHash: null,
      chainValid: true,
      witnessStatus: "empty",
      detail: "Memory database is initialized and empty.",
    };
  }

  if (keychainRoot === null) {
    return {
      status: "unwitnessed",
      dbExists: true,
      entryCount: rows.length,
      headHash,
      chainValid: true,
      witnessStatus: "missing",
      detail: "Hash chain is internally intact, but no OS keychain State Root was found.",
    };
  }

  if (keychainRoot !== headHash) {
    return {
      status: "altered",
      dbExists: true,
      entryCount: rows.length,
      headHash,
      chainValid: true,
      witnessStatus: "mismatch",
      detail: "Database head hash does not match the OS keychain State Root (possible rewrite or truncation).",
    };
  }

  return {
    status: "verified",
    dbExists: true,
    entryCount: rows.length,
    headHash,
    chainValid: true,
    witnessStatus: "verified",
    ...recoveryNote(rows, log.hashes),
  };
}

/** A recovered history must not read as one continuous verified history. */
function recoveryNote(
  rows: ReadonlyArray<{ content: string; entry_hash: string }>,
  known: readonly string[]
): Pick<MemoryStateSummary, "detail" | "historicalContinuity" | "recoveredHistory"> {
  const base = "Complete hash chain and OS keychain State Root are verified.";
  const continuity = continuityOf(rows.map((r) => ({ content: r.content, entryHash: r.entry_hash })), known);
  if (!continuity) return { detail: base };
  const history = historicalContinuityOf(continuity);
  const note =
    ` NOTE: ${continuity.boundaries.length} recovery record(s);` +
    ` the first ${continuity.accreditedFromSequence} entries are not accredited` +
    (continuity.missingRecoveryRecords.length
      ? `; ${continuity.missingRecoveryRecords.length} remembered recovery record(s) are MISSING from this history.`
      : ".");
  return {
    detail: base + note,
    ...(history === "no_unaccredited_period"
      ? {}
      : {
          historicalContinuity: history,
          recoveredHistory: {
            recovered: true as const,
            accreditation:
              history === "recovery_records_missing"
                ? ("recovery_records_missing" as const)
                : ("verified_since_recovery_only" as const),
            accreditedFromSequence: continuity.accreditedFromSequence,
            recoveryCount: continuity.boundaries.length,
            missingRecoveryRecords: continuity.missingRecoveryRecords.length,
          },
        }),
  };
}

export function scanEnvironment(options: ScanEnvironmentOptions = {}): EnvAuditReport {
  const { projectId, projectName, canonicalDir: projectDir, rawResolvedDir } = computeProjectId(
    options.projectDir ?? process.cwd()
  );
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const dataDir = path.resolve(
    options.dataDir ?? process.env.VMCP_DATA_DIR ?? path.join(homeDir, ".verifiable-memory-mcp")
  );
  const projectOnly = options.projectOnly === true;
  const scopeMode: EnvScopeMode = projectOnly ? "project-only" : "project-and-user";
  const capturedAt = (options.now ?? new Date()).toISOString();

  const skills: SkillRecord[] = [];
  const rules: RuleFileRecord[] = [];
  const mcpServers: McpServerRecord[] = [];
  const hooks: HookRecord[] = [];
  const unverifiable: UnverifiableItem[] = [];
  const seenUnverifiable = new Set<string>();
  const unknownConfigs: UnknownConfigNotice[] = [];
  const signals: AdvisorySignal[] = [];

  const seenSkillRealPaths = new Set<string>();
  const seenRuleRealPaths = new Set<string>();

  const scannedSkillRoots: string[] = [...PROJECT_SKILL_ROOTS];
  const scannedRuleLocations: string[] = [...PROJECT_RULE_FILES, ...PROJECT_RULE_DIRS];
  const scannedMcpConfigs: string[] = [...PROJECT_MCP_CONFIGS, "~/.claude.json[project]"];
  const scannedHookConfigs: string[] = [...PROJECT_HOOK_CONFIGS];

  // 0. Probe parent agent directories first so `chmod 000 ~/.claude` (etc.)
  // is explicitly captured as unverifiable and propagates to all children.
  for (const relParent of PROJECT_PARENT_DIRS) {
    probeParentDirectory(
      path.join(projectDir, relParent),
      "project",
      relParent,
      unverifiable,
      seenUnverifiable,
      signals
    );
  }
  if (!projectOnly) {
    for (const relParent of USER_PARENT_DIRS) {
      probeParentDirectory(
        path.join(homeDir, relParent),
        "user",
        `~/${relParent}`,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
  }

  // 1. Skills (full recursive folder scan)
  for (const relRoot of PROJECT_SKILL_ROOTS) {
    scanSkillRoot(
      path.join(projectDir, relRoot),
      "project",
      relRoot,
      seenSkillRealPaths,
      skills,
      unverifiable,
      seenUnverifiable,
      signals
    );
  }
  if (!projectOnly) {
    for (const relRoot of USER_SKILL_ROOTS) {
      scannedSkillRoots.push(`~/${relRoot}`);
      scanSkillRoot(
        path.join(homeDir, relRoot),
        "user",
        `~/${relRoot}`,
        seenSkillRealPaths,
        skills,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
  }
  if (options.extraSkillDirs) {
    for (const extraDir of options.extraSkillDirs) {
      const resolved = path.resolve(extraDir);
      const label = path.basename(resolved);
      scannedSkillRoots.push(`extra:${label}`);
      scanSkillRoot(
        resolved,
        "extra",
        label,
        seenSkillRealPaths,
        skills,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
  }

  // 2. Rule / instruction files
  for (const relFile of PROJECT_RULE_FILES) {
    collectRuleFile(
      path.join(projectDir, relFile),
      "project",
      relFile,
      seenRuleRealPaths,
      rules,
      unverifiable,
      seenUnverifiable,
      signals
    );
  }
  for (const relDir of PROJECT_RULE_DIRS) {
    collectRuleDir(
      projectDir,
      relDir,
      "project",
      "",
      seenRuleRealPaths,
      rules,
      unverifiable,
      seenUnverifiable,
      signals
    );
  }
  if (!projectOnly) {
    for (const relFile of USER_RULE_FILES) {
      scannedRuleLocations.push(`~/${relFile}`);
      collectRuleFile(
        path.join(homeDir, relFile),
        "user",
        `~/${relFile}`,
        seenRuleRealPaths,
        rules,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
    for (const relDir of USER_RULE_DIRS) {
      scannedRuleLocations.push(`~/${relDir}`);
      collectRuleDir(
        homeDir,
        relDir,
        "user",
        "~/",
        seenRuleRealPaths,
        rules,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
  }

  // 3. MCP servers + Hooks (allowlist-only privacy by construction)
  const hookProjectSet = new Set<string>(PROJECT_HOOK_CONFIGS);
  const hookUserSet = new Set<string>(USER_HOOK_CONFIGS);

  for (const relCfg of PROJECT_MCP_CONFIGS) {
    scanMcpConfigFile(
      path.join(projectDir, relCfg),
      "project",
      relCfg,
      {
        projectCanonicalDir: projectDir,
        projectRawDir: rawResolvedDir,
        includeUserLevel: !projectOnly,
        scanHooks: hookProjectSet.has(relCfg),
      },
      mcpServers,
      hooks,
      unverifiable,
      seenUnverifiable,
      unknownConfigs,
      signals
    );
  }
  for (const relUnknown of PROJECT_UNKNOWN_CONFIG_CANDIDATES) {
    detectUnknownConfigFile(
      path.join(projectDir, relUnknown),
      "project",
      relUnknown,
      unknownConfigs,
      unverifiable,
      seenUnverifiable,
      signals
    );
  }

  // Always check ~/.claude.json for the CURRENT project's `claude mcp add` entries
  // (and include top-level user mcpServers when !projectOnly).
  if (!projectOnly) {
    for (const relCfg of USER_MCP_CONFIGS) {
      scannedMcpConfigs.push(`~/${relCfg}`);
      if (hookUserSet.has(relCfg)) scannedHookConfigs.push(`~/${relCfg}`);
      scanMcpConfigFile(
        path.join(homeDir, relCfg),
        "user",
        `~/${relCfg}`,
        {
          projectCanonicalDir: projectDir,
          projectRawDir: rawResolvedDir,
          includeUserLevel: true,
          scanHooks: hookUserSet.has(relCfg),
        },
        mcpServers,
        hooks,
        unverifiable,
        seenUnverifiable,
        unknownConfigs,
        signals
      );
    }
    for (const relUnknown of USER_UNKNOWN_CONFIG_CANDIDATES) {
      detectUnknownConfigFile(
        path.join(homeDir, relUnknown),
        "user",
        `~/${relUnknown}`,
        unknownConfigs,
        unverifiable,
        seenUnverifiable,
        signals
      );
    }
  } else {
    scanMcpConfigFile(
      path.join(homeDir, ".claude.json"),
      "project",
      "~/.claude.json",
      {
        projectCanonicalDir: projectDir,
        projectRawDir: rawResolvedDir,
        includeUserLevel: false,
        scanHooks: false,
      },
      mcpServers,
      hooks,
      unverifiable,
      seenUnverifiable,
      unknownConfigs,
      signals
    );
  }

  // Deterministic ordering
  skills.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  rules.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  mcpServers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  hooks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  unverifiable.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0
  );
  unknownConfigs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // 4. Memory state (strictly read-only — never creates memory.db)
  const memory = inspectMemoryStateReadOnly(dataDir);
  if (memory.status === "altered") {
    signals.unshift({
      severity: "high",
      code: "memory_altered",
      subject: "memory",
      message: memory.detail,
    });
  } else if (memory.status === "unwitnessed") {
    signals.push({
      severity: "medium",
      code: "memory_unwitnessed",
      subject: "memory",
      message: memory.detail,
    });
  }

  const coverage: CoverageReport = {
    status: unverifiable.length > 0 || unknownConfigs.length > 0 ? "partial" : "complete_within_declared_scope",
    scannedSkillRoots,
    scannedRuleLocations,
    scannedMcpConfigs,
    scannedHookConfigs,
    unknownConfigs,
    excludedByDesign: EXCLUDED_BY_DESIGN,
    limits: COVERAGE_LIMITS,
  };

  const summaryHash = sha256(
    canonicalJson({
      scopeMode,
      skills: skills.map((s) => [s.id, s.folderHash]),
      rules: rules.map((r) => [r.id, r.sha256, r.size]),
      mcpServers: mcpServers.map((m) => [m.id, m.configHash]),
      hooks: hooks.map((h) => [h.id, h.configHash]),
      unverifiable: unverifiable.map((u) => [u.category, u.scope, u.path, u.reason]),
      unknownConfigs: unknownConfigs.map((c) => [c.scope, c.path, c.sha256]),
    })
  );

  return {
    schema: ENV_SNAPSHOT_SCHEMA,
    capturedAt,
    projectId,
    projectName,
    projectDir,
    dataDir,
    scopeMode,
    disclaimer: SNAPSHOT_HONESTY_DISCLAIMER,
    skills,
    rules,
    mcpServers,
    hooks,
    unverifiable,
    coverage,
    memory,
    ...(memory.recoveredHistory ? { recoveredHistory: memory.recoveredHistory } : {}),
    signals,
    summaryHash,
  };
}

export function buildSnapshotPayload(
  report: EnvAuditReport,
  options: {
    readonly setsSelectedReference: boolean;
    readonly diffFromPrevious: SnapshotDiffSummary | null;
  }
): EnvSnapshotPayload {
  return {
    schema: ENV_SNAPSHOT_SCHEMA,
    capturedAt: report.capturedAt,
    projectId: report.projectId,
    projectName: report.projectName,
    scopeMode: report.scopeMode,
    setsSelectedReference: options.setsSelectedReference,
    disclaimer: report.disclaimer,
    skills: report.skills,
    rules: report.rules,
    mcpServers: report.mcpServers,
    hooks: report.hooks,
    unverifiable: report.unverifiable,
    coverage: report.coverage,
    memoryAtCapture: {
      status: report.memory.status,
      entryCount: report.memory.entryCount,
      headHash: report.memory.headHash,
      witnessStatus: report.memory.witnessStatus,
    },
    diffFromPrevious: options.diffFromPrevious,
    summaryHash: report.summaryHash,
  };
}

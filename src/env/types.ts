export const ENV_SNAPSHOT_SCHEMA = "vmmcp.env.snapshot.v1" as const;

export const SNAPSHOT_HONESTY_DISCLAIMER =
  "The first snapshot records how the environment looked at capture time, not that it is clean or safe.";

export type EnvScope = "project" | "user" | "extra";

export type EnvScopeMode = "project-and-user" | "project-only";

export interface SkillFileRecord {
  readonly relativePath: string;
  readonly sha256: string;
  readonly size: number;
  readonly executable: boolean;
}

export interface SkillRecord {
  readonly id: string;
  readonly name: string;
  readonly scope: EnvScope;
  readonly rootLabel: string;
  readonly folderHash: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: readonly SkillFileRecord[];
  readonly unreadableFiles: readonly string[];
}

export interface RuleFileRecord {
  readonly id: string;
  readonly scope: EnvScope;
  readonly relativePath: string;
  readonly sha256: string;
  readonly size: number;
}

export type McpTransportKind = "stdio" | "http" | "sse" | "unknown";

export type AllowedUrlScheme = "https" | "http" | "wss" | "ws" | "other";

/**
 * Privacy-by-construction allowlist representation of an MCP server.
 *
 * Raw `args`, raw `command` paths/strings, raw URLs (path/query/userinfo),
 * `env` values, and HTTP header values are NEVER stored or directly hashed.
 */
export interface McpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly scope: EnvScope;
  readonly sourceFile: string;
  readonly transport: McpTransportKind;
  /** Safe single-token binary basename only (e.g. "npx", "node"), or "[omitted]" if unsafe/compound. */
  readonly executableBasename: string | null;
  /** Number of arguments configured; raw argument strings are never persisted. */
  readonly argCount: number;
  readonly urlScheme: AllowedUrlScheme | null;
  /** Bare hostname only (never userinfo, path, query, or fragment). */
  readonly urlHost: string | null;
  readonly urlPort: number | null;
  /** Sorted environment variable key names only (values are never persisted). */
  readonly envKeys: readonly string[];
  /** Sorted HTTP header key names only (values are never persisted). */
  readonly headerKeys: readonly string[];
  readonly disabled: boolean;
  /** Categories of sensitive/unstructured fields intentionally excluded from storage. */
  readonly omittedFields: readonly string[];
  /** SHA-256 over the allowlisted safe fields above only (never over raw secrets). */
  readonly configHash: string;
}

export type HookHandlerType = "command" | "prompt" | "http" | "agent" | "unknown";

/**
 * Privacy-by-construction allowlist representation of a settings.json hook group.
 * Raw hook commands, raw prompts, and URL paths/queries/headers are NEVER stored.
 */
export interface HookRecord {
  readonly id: string;
  readonly scope: EnvScope;
  readonly sourceFile: string;
  readonly eventName: string;
  /** Safe short matcher token only, or "[omitted]" if complex/unsafe. */
  readonly matcher: string | null;
  readonly handlerCount: number;
  readonly handlerTypes: readonly HookHandlerType[];
  /** Safe binary basenames for command handlers, or "[omitted]". */
  readonly handlerExecutables: readonly string[];
  readonly handlerUrlHosts: readonly string[];
  readonly configHash: string;
}

export type UnverifiableCategory =
  | "directory"
  | "skill_root"
  | "skill_file"
  | "rule"
  | "mcp_config"
  | "hooks_config"
  | "memory";

export type UnverifiableReason =
  | "permission_denied"
  | "read_error"
  | "parse_error"
  | "symlink_escaped"
  | "broken_symlink";

export interface UnverifiableItem {
  readonly category: UnverifiableCategory;
  readonly scope: EnvScope;
  readonly path: string;
  readonly reason: UnverifiableReason;
  readonly detail: string;
}

export interface UnknownConfigNotice {
  readonly scope: EnvScope;
  readonly path: string;
  readonly reason: "unsupported_format" | "unrecognized_schema";
  readonly sha256: string | null;
  readonly size: number | null;
  readonly message: string;
}

export interface CoverageReport {
  readonly status: "complete_within_declared_scope" | "partial";
  readonly scannedSkillRoots: readonly string[];
  readonly scannedRuleLocations: readonly string[];
  readonly scannedMcpConfigs: readonly string[];
  readonly scannedHookConfigs: readonly string[];
  readonly unknownConfigs: readonly UnknownConfigNotice[];
  readonly excludedByDesign: readonly string[];
  readonly limits: readonly string[];
}

export type MemoryStateStatus =
  | "not_initialized"
  | "empty"
  | "verified"
  | "unwitnessed"
  | "altered";

export interface RecoveredHistorySummary {
  readonly recovered: true;
  readonly accreditation: "verified_since_recovery_only" | "recovery_records_missing";
  readonly accreditedFromSequence: number;
  readonly recoveryCount: number;
  readonly missingRecoveryRecords: number;
}

export interface MemoryStateSummary {
  readonly status: MemoryStateStatus;
  readonly dbExists: boolean;
  readonly entryCount: number;
  readonly headHash: string | null;
  readonly chainValid: boolean | null;
  /** Present only when a recovery leaves part of the history unaccredited. */
  readonly historicalContinuity?: "contains_unaccredited_period" | "recovery_records_missing";
  /** Visible summary present whenever this memory has recorded recoveries, without altering `status`. */
  readonly recoveredHistory?: RecoveredHistorySummary;
  readonly witnessStatus:
    | "not_initialized"
    | "empty"
    | "verified"
    | "missing"
    | "mismatch"
    | "unexpected_when_empty"
    | "unavailable"
    | "skipped";
  readonly detail: string;
}

export type SignalSeverity = "high" | "medium" | "info";

export interface AdvisorySignal {
  readonly severity: SignalSeverity;
  readonly code: string;
  readonly subject: string;
  readonly message: string;
}

export interface SnapshotDiffSummary {
  readonly comparedAgainstSnapshotId: string;
  readonly comparedAgainstSnapshotHash: string;
  readonly hasChanges: boolean;
  readonly skillsAdded: number;
  readonly skillsRemoved: number;
  readonly skillsModified: number;
  readonly rulesAdded: number;
  readonly rulesRemoved: number;
  readonly rulesModified: number;
  readonly mcpServersAdded: number;
  readonly mcpServersRemoved: number;
  readonly mcpServersModified: number;
  readonly hooksAdded: number;
  readonly hooksRemoved: number;
  readonly hooksModified: number;
  readonly unverifiableCount: number;
}

export interface EnvSnapshotPayload {
  readonly schema: typeof ENV_SNAPSHOT_SCHEMA;
  readonly capturedAt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly scopeMode: EnvScopeMode;
  readonly setsSelectedReference: boolean;
  readonly disclaimer: string;
  readonly skills: readonly SkillRecord[];
  readonly rules: readonly RuleFileRecord[];
  readonly mcpServers: readonly McpServerRecord[];
  readonly hooks: readonly HookRecord[];
  readonly unverifiable: readonly UnverifiableItem[];
  readonly coverage: CoverageReport;
  readonly memoryAtCapture: {
    readonly status: MemoryStateStatus;
    readonly entryCount: number;
    readonly headHash: string | null;
    readonly witnessStatus: MemoryStateSummary["witnessStatus"];
  };
  readonly diffFromPrevious: SnapshotDiffSummary | null;
  readonly summaryHash: string;
}

export interface SnapshotLedgerSummary {
  readonly status: MemoryStateStatus;
  readonly dbExists: boolean;
  readonly totalSnapshots: number;
  readonly projectSnapshots: number;
  readonly selectedReferenceSnapshotId: string | null;
  readonly selectedReferenceSnapshotHash: string | null;
  readonly selectedReferenceCapturedAt: string | null;
  readonly latestProjectSnapshotId: string | null;
  readonly latestProjectSnapshotHash: string | null;
  readonly latestProjectCapturedAt: string | null;
  readonly witnessStatus: MemoryStateSummary["witnessStatus"];
  readonly detail: string;
}

export interface EnvAuditReport {
  readonly schema: typeof ENV_SNAPSHOT_SCHEMA;
  readonly capturedAt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectDir: string;
  readonly dataDir: string;
  readonly scopeMode: EnvScopeMode;
  readonly disclaimer: string;
  readonly skills: readonly SkillRecord[];
  readonly rules: readonly RuleFileRecord[];
  readonly mcpServers: readonly McpServerRecord[];
  readonly hooks: readonly HookRecord[];
  readonly unverifiable: readonly UnverifiableItem[];
  readonly coverage: CoverageReport;
  readonly memory: MemoryStateSummary;
  /** Top-level visible field in `audit --json` when memory history contains recoveries (without changing `memory.status`). */
  readonly recoveredHistory?: RecoveredHistorySummary;
  readonly snapshotLedger?: SnapshotLedgerSummary;
  readonly signals: readonly AdvisorySignal[];
  readonly summaryHash: string;
}

export interface SkillFileChange {
  readonly relativePath: string;
  readonly previousSha256: string;
  readonly currentSha256: string;
  readonly previousSize: number;
  readonly currentSize: number;
}

export interface SkillDiff {
  readonly id: string;
  readonly name: string;
  readonly scope: EnvScope;
  readonly rootLabel: string;
  readonly previousFolderHash: string;
  readonly currentFolderHash: string;
  readonly filesAdded: readonly SkillFileRecord[];
  readonly filesRemoved: readonly SkillFileRecord[];
  readonly filesModified: readonly SkillFileChange[];
  readonly filesUnverifiable: readonly string[];
}

export interface RuleDiff {
  readonly id: string;
  readonly scope: EnvScope;
  readonly relativePath: string;
  readonly previousSha256: string;
  readonly currentSha256: string;
  readonly previousSize: number;
  readonly currentSize: number;
}

export interface McpServerDiff {
  readonly id: string;
  readonly name: string;
  readonly scope: EnvScope;
  readonly sourceFile: string;
  readonly previousConfigHash: string;
  readonly currentConfigHash: string;
  readonly changedFields: readonly string[];
}

export interface HookDiff {
  readonly id: string;
  readonly scope: EnvScope;
  readonly sourceFile: string;
  readonly eventName: string;
  readonly previousConfigHash: string;
  readonly currentConfigHash: string;
  readonly changedFields: readonly string[];
}

export type DiffVerdictStatus = "unchanged" | "changes_detected" | "incomplete_verification";

export interface EnvDiffReport {
  readonly diffStatus: DiffVerdictStatus;
  readonly baselineSource: "selected_reference" | "explicit_baseline";
  readonly baselineSnapshotId: string;
  readonly baselineSnapshotHash: string;
  readonly baselineCapturedAt: string;
  readonly selectedReferenceSnapshotId: string;
  readonly selectedReferenceCapturedAt: string;
  readonly latestSnapshotId: string;
  readonly latestSnapshotCapturedAt: string;
  readonly totalProjectSnapshots: number;
  readonly currentCapturedAt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly baselineProjectId: string;
  readonly baselineProjectName: string;
  readonly comparedScopes: readonly EnvScope[];
  readonly skippedScopes: readonly EnvScope[];
  readonly hasChanges: boolean;
  readonly hasUnverifiable: boolean;
  readonly skills: {
    readonly added: readonly SkillRecord[];
    readonly removed: readonly SkillRecord[];
    readonly modified: readonly SkillDiff[];
    readonly unverifiable: readonly SkillRecord[];
  };
  readonly rules: {
    readonly added: readonly RuleFileRecord[];
    readonly removed: readonly RuleFileRecord[];
    readonly modified: readonly RuleDiff[];
    readonly unverifiable: readonly RuleFileRecord[];
  };
  readonly mcpServers: {
    readonly added: readonly McpServerRecord[];
    readonly removed: readonly McpServerRecord[];
    readonly modified: readonly McpServerDiff[];
    readonly unverifiable: readonly McpServerRecord[];
  };
  readonly hooks: {
    readonly added: readonly HookRecord[];
    readonly removed: readonly HookRecord[];
    readonly modified: readonly HookDiff[];
    readonly unverifiable: readonly HookRecord[];
  };
  readonly unverifiable: readonly UnverifiableItem[];
  readonly coverage: CoverageReport;
  readonly memory: {
    readonly previousStatus: MemoryStateStatus;
    readonly currentStatus: MemoryStateStatus;
    readonly previousEntryCount: number;
    readonly currentEntryCount: number;
    readonly previousHeadHash: string | null;
    readonly currentHeadHash: string | null;
  };
  readonly currentSignals: readonly AdvisorySignal[];
}

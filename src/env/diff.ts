import {
  DiffVerdictStatus,
  EnvAuditReport,
  EnvDiffReport,
  EnvScope,
  EnvScopeMode,
  EnvSnapshotPayload,
  HookDiff,
  HookRecord,
  McpServerDiff,
  McpServerRecord,
  RuleDiff,
  RuleFileRecord,
  SkillDiff,
  SkillFileChange,
  SkillFileRecord,
  SkillRecord,
  SnapshotDiffSummary,
  UnverifiableItem,
} from "./types.js";

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scopesForMode(mode: EnvScopeMode): EnvScope[] {
  return mode === "project-only" ? ["project", "extra"] : ["project", "user", "extra"];
}

/**
 * Propagates any inaccessible directory or file up/down the path tree so
 * `chmod 000 ~/.claude` or `chmod 000 <skill-folder>` ALWAYS classifies
 * dependent items as unverifiable — NEVER as deleted.
 */
function isPathCoveredByUnverifiable(
  scope: EnvScope,
  targetPath: string,
  unverifiable: readonly UnverifiableItem[]
): boolean {
  const normalizedTarget = targetPath.replace(/\[project\]$/, "");
  return unverifiable.some((u) => {
    if (u.scope !== scope && !(scope === "project" && u.scope === "user" && normalizedTarget.startsWith("~/"))) {
      return false;
    }
    return (
      u.path === normalizedTarget ||
      normalizedTarget.startsWith(`${u.path}/`) ||
      u.path.startsWith(`${normalizedTarget}/`)
    );
  });
}

function isSkillFileUnderUnreadable(relPath: string, unreadableSet: ReadonlySet<string>): boolean {
  if (unreadableSet.has(".") || unreadableSet.has(relPath)) return true;
  for (const dir of unreadableSet) {
    if (relPath.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function diffSkill(previous: SkillRecord, current: SkillRecord): SkillDiff {
  const prevFiles = new Map<string, SkillFileRecord>(previous.files.map((f) => [f.relativePath, f]));
  const currFiles = new Map<string, SkillFileRecord>(current.files.map((f) => [f.relativePath, f]));
  const unreadableSet = new Set<string>(current.unreadableFiles ?? []);

  const filesAdded: SkillFileRecord[] = [];
  const filesRemoved: SkillFileRecord[] = [];
  const filesModified: SkillFileChange[] = [];
  const filesUnverifiableSet = new Set<string>(unreadableSet);

  for (const [relPath, curr] of currFiles) {
    const prev = prevFiles.get(relPath);
    if (!prev) {
      filesAdded.push(curr);
    } else if (
      prev.sha256 !== curr.sha256 ||
      prev.size !== curr.size ||
      prev.executable !== curr.executable
    ) {
      filesModified.push({
        relativePath: relPath,
        previousSha256: prev.sha256,
        currentSha256: curr.sha256,
        previousSize: prev.size,
        currentSize: curr.size,
      });
    }
  }

  for (const [relPath, prev] of prevFiles) {
    if (!currFiles.has(relPath)) {
      if (isSkillFileUnderUnreadable(relPath, unreadableSet)) {
        filesUnverifiableSet.add(relPath);
      } else {
        filesRemoved.push(prev);
      }
    }
  }

  filesAdded.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
  filesRemoved.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
  filesModified.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
  const filesUnverifiable = [...filesUnverifiableSet].sort();

  return {
    id: current.id,
    name: current.name,
    scope: current.scope,
    rootLabel: current.rootLabel,
    previousFolderHash: previous.folderHash,
    currentFolderHash: current.folderHash,
    filesAdded,
    filesRemoved,
    filesModified,
    filesUnverifiable,
  };
}

function detectMcpChangedFields(previous: McpServerRecord, current: McpServerRecord): string[] {
  const changed: string[] = [];
  if (previous.transport !== current.transport) changed.push("transport");
  if (previous.executableBasename !== current.executableBasename) changed.push("executableBasename");
  if (previous.argCount !== current.argCount) changed.push("argCount");
  if (previous.urlScheme !== current.urlScheme) changed.push("urlScheme");
  if (previous.urlHost !== current.urlHost) changed.push("urlHost");
  if (previous.urlPort !== current.urlPort) changed.push("urlPort");
  if (!arraysEqual(previous.envKeys, current.envKeys)) changed.push("envKeys");
  if (!arraysEqual(previous.headerKeys, current.headerKeys)) changed.push("headerKeys");
  if (previous.disabled !== current.disabled) changed.push("disabled");
  return changed;
}

function detectHookChangedFields(previous: HookRecord, current: HookRecord): string[] {
  const changed: string[] = [];
  if (previous.matcher !== current.matcher) changed.push("matcher");
  if (previous.handlerCount !== current.handlerCount) changed.push("handlerCount");
  if (!arraysEqual(previous.handlerTypes, current.handlerTypes)) changed.push("handlerTypes");
  if (!arraysEqual(previous.handlerExecutables, current.handlerExecutables)) {
    changed.push("handlerExecutables");
  }
  if (!arraysEqual(previous.handlerUrlHosts, current.handlerUrlHosts)) {
    changed.push("handlerUrlHosts");
  }
  return changed;
}

export interface DiffContextMetadata {
  readonly baselineSource: "selected_reference" | "explicit_baseline";
  readonly baselineSnapshotId: string;
  readonly baselineSnapshotHash: string;
  readonly selectedReferenceSnapshotId: string;
  readonly selectedReferenceCapturedAt: string;
  readonly latestSnapshotId: string;
  readonly latestSnapshotCapturedAt: string;
  readonly totalProjectSnapshots: number;
}

export function diffEnvironment(
  baseline: EnvSnapshotPayload,
  meta: DiffContextMetadata,
  current: EnvAuditReport
): EnvDiffReport {
  const baseScopes = new Set(scopesForMode(baseline.scopeMode));
  const currScopes = new Set(scopesForMode(current.scopeMode));

  const comparedScopes: EnvScope[] = (["project", "user", "extra"] as const).filter(
    (s) => baseScopes.has(s) && currScopes.has(s)
  );
  const skippedScopes: EnvScope[] = (["project", "user", "extra"] as const).filter(
    (s) => baseScopes.has(s) !== currScopes.has(s)
  );
  const allowed = new Set<EnvScope>(comparedScopes);

  // Skills
  const prevSkills = new Map<string, SkillRecord>(
    baseline.skills.filter((s) => allowed.has(s.scope)).map((s) => [s.id, s])
  );
  const currSkills = new Map<string, SkillRecord>(
    current.skills.filter((s) => allowed.has(s.scope)).map((s) => [s.id, s])
  );
  const skillsAdded: SkillRecord[] = [];
  const skillsRemoved: SkillRecord[] = [];
  const skillsModified: SkillDiff[] = [];
  const skillsUnverifiable: SkillRecord[] = [];

  for (const [id, curr] of currSkills) {
    const prev = prevSkills.get(id);
    if (!prev) {
      skillsAdded.push(curr);
    } else if (prev.folderHash !== curr.folderHash) {
      const sDiff = diffSkill(prev, curr);
      // Only treat as modified if there are real added/modified/removed files;
      // if the ONLY difference is a file becoming unreadable, still include it so
      // `filesUnverifiable` is visible while `hasChanges` stays accurate.
      skillsModified.push(sDiff);
    }
  }
  for (const [id, prev] of prevSkills) {
    if (!currSkills.has(id)) {
      const skillPath = `${prev.rootLabel}/${prev.name}`;
      if (isPathCoveredByUnverifiable(prev.scope, skillPath, current.unverifiable)) {
        skillsUnverifiable.push(prev);
      } else {
        skillsRemoved.push(prev);
      }
    }
  }

  // Rules
  const prevRules = new Map<string, RuleFileRecord>(
    baseline.rules.filter((r) => allowed.has(r.scope)).map((r) => [r.id, r])
  );
  const currRules = new Map<string, RuleFileRecord>(
    current.rules.filter((r) => allowed.has(r.scope)).map((r) => [r.id, r])
  );
  const rulesAdded: RuleFileRecord[] = [];
  const rulesRemoved: RuleFileRecord[] = [];
  const rulesModified: RuleDiff[] = [];
  const rulesUnverifiable: RuleFileRecord[] = [];

  for (const [id, curr] of currRules) {
    const prev = prevRules.get(id);
    if (!prev) {
      rulesAdded.push(curr);
    } else if (prev.sha256 !== curr.sha256 || prev.size !== curr.size) {
      rulesModified.push({
        id,
        scope: curr.scope,
        relativePath: curr.relativePath,
        previousSha256: prev.sha256,
        currentSha256: curr.sha256,
        previousSize: prev.size,
        currentSize: curr.size,
      });
    }
  }
  for (const [id, prev] of prevRules) {
    if (!currRules.has(id)) {
      if (isPathCoveredByUnverifiable(prev.scope, prev.relativePath, current.unverifiable)) {
        rulesUnverifiable.push(prev);
      } else {
        rulesRemoved.push(prev);
      }
    }
  }

  // MCP servers
  const prevServers = new Map<string, McpServerRecord>(
    baseline.mcpServers.filter((m) => allowed.has(m.scope)).map((m) => [m.id, m])
  );
  const currServers = new Map<string, McpServerRecord>(
    current.mcpServers.filter((m) => allowed.has(m.scope)).map((m) => [m.id, m])
  );
  const mcpAdded: McpServerRecord[] = [];
  const mcpRemoved: McpServerRecord[] = [];
  const mcpModified: McpServerDiff[] = [];
  const mcpUnverifiable: McpServerRecord[] = [];

  for (const [id, curr] of currServers) {
    const prev = prevServers.get(id);
    if (!prev) {
      mcpAdded.push(curr);
    } else if (prev.configHash !== curr.configHash) {
      mcpModified.push({
        id,
        name: curr.name,
        scope: curr.scope,
        sourceFile: curr.sourceFile,
        previousConfigHash: prev.configHash,
        currentConfigHash: curr.configHash,
        changedFields: detectMcpChangedFields(prev, curr),
      });
    }
  }
  for (const [id, prev] of prevServers) {
    if (!currServers.has(id)) {
      if (isPathCoveredByUnverifiable(prev.scope, prev.sourceFile, current.unverifiable)) {
        mcpUnverifiable.push(prev);
      } else {
        mcpRemoved.push(prev);
      }
    }
  }

  // Hooks
  const prevHooks = new Map<string, HookRecord>(
    (baseline.hooks ?? []).filter((h) => allowed.has(h.scope)).map((h) => [h.id, h])
  );
  const currHooks = new Map<string, HookRecord>(
    current.hooks.filter((h) => allowed.has(h.scope)).map((h) => [h.id, h])
  );
  const hooksAdded: HookRecord[] = [];
  const hooksRemoved: HookRecord[] = [];
  const hooksModified: HookDiff[] = [];
  const hooksUnverifiable: HookRecord[] = [];

  for (const [id, curr] of currHooks) {
    const prev = prevHooks.get(id);
    if (!prev) {
      hooksAdded.push(curr);
    } else if (prev.configHash !== curr.configHash) {
      hooksModified.push({
        id,
        scope: curr.scope,
        sourceFile: curr.sourceFile,
        eventName: curr.eventName,
        previousConfigHash: prev.configHash,
        currentConfigHash: curr.configHash,
        changedFields: detectHookChangedFields(prev, curr),
      });
    }
  }
  for (const [id, prev] of prevHooks) {
    if (!currHooks.has(id)) {
      if (isPathCoveredByUnverifiable(prev.scope, prev.sourceFile, current.unverifiable)) {
        hooksUnverifiable.push(prev);
      } else {
        hooksRemoved.push(prev);
      }
    }
  }

  const hasConfirmedSkillModification = skillsModified.some(
    (s) => s.filesAdded.length > 0 || s.filesModified.length > 0 || s.filesRemoved.length > 0
  );

  const hasChanges =
    skillsAdded.length > 0 ||
    skillsRemoved.length > 0 ||
    hasConfirmedSkillModification ||
    rulesAdded.length > 0 ||
    rulesRemoved.length > 0 ||
    rulesModified.length > 0 ||
    mcpAdded.length > 0 ||
    mcpRemoved.length > 0 ||
    mcpModified.length > 0 ||
    hooksAdded.length > 0 ||
    hooksRemoved.length > 0 ||
    hooksModified.length > 0;

  const relevantUnknownConfigs = current.coverage.unknownConfigs.filter((c) => allowed.has(c.scope));

  const hasUnverifiable =
    current.unverifiable.length > 0 ||
    skillsUnverifiable.length > 0 ||
    rulesUnverifiable.length > 0 ||
    mcpUnverifiable.length > 0 ||
    hooksUnverifiable.length > 0 ||
    skillsModified.some((s) => s.filesUnverifiable.length > 0);

  const diffStatus: DiffVerdictStatus = hasChanges
    ? "changes_detected"
    : hasUnverifiable || relevantUnknownConfigs.length > 0
      ? "incomplete_verification"
      : "unchanged";

  return {
    diffStatus,
    baselineSource: meta.baselineSource,
    baselineSnapshotId: meta.baselineSnapshotId,
    baselineSnapshotHash: meta.baselineSnapshotHash,
    baselineCapturedAt: baseline.capturedAt,
    selectedReferenceSnapshotId: meta.selectedReferenceSnapshotId,
    selectedReferenceCapturedAt: meta.selectedReferenceCapturedAt,
    latestSnapshotId: meta.latestSnapshotId,
    latestSnapshotCapturedAt: meta.latestSnapshotCapturedAt,
    totalProjectSnapshots: meta.totalProjectSnapshots,
    currentCapturedAt: current.capturedAt,
    projectId: current.projectId,
    projectName: current.projectName,
    baselineProjectId: baseline.projectId,
    baselineProjectName: baseline.projectName,
    comparedScopes,
    skippedScopes,
    hasChanges,
    hasUnverifiable,
    skills: {
      added: skillsAdded,
      removed: skillsRemoved,
      modified: skillsModified,
      unverifiable: skillsUnverifiable,
    },
    rules: {
      added: rulesAdded,
      removed: rulesRemoved,
      modified: rulesModified,
      unverifiable: rulesUnverifiable,
    },
    mcpServers: {
      added: mcpAdded,
      removed: mcpRemoved,
      modified: mcpModified,
      unverifiable: mcpUnverifiable,
    },
    hooks: {
      added: hooksAdded,
      removed: hooksRemoved,
      modified: hooksModified,
      unverifiable: hooksUnverifiable,
    },
    unverifiable: current.unverifiable,
    coverage: current.coverage,
    memory: {
      previousStatus: baseline.memoryAtCapture.status,
      currentStatus: current.memory.status,
      previousEntryCount: baseline.memoryAtCapture.entryCount,
      currentEntryCount: current.memory.entryCount,
      previousHeadHash: baseline.memoryAtCapture.headHash,
      currentHeadHash: current.memory.headHash,
    },
    currentSignals: current.signals,
  };
}

export function summarizeDiffForSnapshot(diff: EnvDiffReport): SnapshotDiffSummary {
  return {
    comparedAgainstSnapshotId: diff.baselineSnapshotId,
    comparedAgainstSnapshotHash: diff.baselineSnapshotHash,
    hasChanges: diff.hasChanges,
    skillsAdded: diff.skills.added.length,
    skillsRemoved: diff.skills.removed.length,
    skillsModified: diff.skills.modified.length,
    rulesAdded: diff.rules.added.length,
    rulesRemoved: diff.rules.removed.length,
    rulesModified: diff.rules.modified.length,
    mcpServersAdded: diff.mcpServers.added.length,
    mcpServersRemoved: diff.mcpServers.removed.length,
    mcpServersModified: diff.mcpServers.modified.length,
    hooksAdded: diff.hooks.added.length,
    hooksRemoved: diff.hooks.removed.length,
    hooksModified: diff.hooks.modified.length,
    unverifiableCount: diff.unverifiable.length,
  };
}

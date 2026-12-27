import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { WitnessEntry } from "../witness.js";
import { buildEntryCanonical, hashContent, hashEntry, sha256 } from "../hashing.js";
import { canonicalJson } from "./scan.js";
import {
  ENV_SNAPSHOT_SCHEMA,
  EnvSnapshotPayload,
  MemoryStateStatus,
  MemoryStateSummary,
  SnapshotLedgerSummary,
} from "./types.js";

const SERVICE_NAME = "verifiable-memory-mcp";
const SKIP_STATE_ROOT = "VMCP_SKIP_STATE_ROOT";
const SNAPSHOT_DB_FILENAME = "env-snapshots.db";

export interface StoredSnapshotRecord {
  readonly seq: number;
  readonly id: string;
  readonly createdAt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly scopeMode: EnvSnapshotPayload["scopeMode"];
  readonly setsSelectedReference: boolean;
  readonly payload: EnvSnapshotPayload;
  readonly payloadHash: string;
  readonly prevHash: string | null;
  readonly snapshotHash: string;
}

export interface SnapshotLedgerInspection {
  readonly status: MemoryStateStatus;
  readonly dbExists: boolean;
  readonly dbPath: string;
  readonly chainValid: boolean | null;
  readonly witnessStatus: MemoryStateSummary["witnessStatus"];
  readonly headHash: string | null;
  readonly records: readonly StoredSnapshotRecord[];
  readonly detail: string;
}

export type AppendSnapshotResult =
  | {
      readonly ok: true;
      readonly record: StoredSnapshotRecord;
      readonly witnessConfirmed: boolean;
    }
  | {
      readonly ok: false;
      readonly status:
        | "refused_altered_snapshot_chain"
        | "refused_unwitnessed_snapshot_chain"
        | "committed_but_witness_unconfirmed";
      readonly detail: string;
      readonly record?: StoredSnapshotRecord;
    };

export function getSnapshotDbPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), SNAPSHOT_DB_FILENAME);
}

function getSnapshotWitnessAccount(snapshotDbPath: string): string {
  return `env-snapshot-root-${sha256(snapshotDbPath).slice(0, 16)}`;
}

function migrateSnapshotDb(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS env_snapshots (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      scope_mode TEXT NOT NULL,
      payload TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      prev_hash TEXT,
      snapshot_hash TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_env_snapshots_project ON env_snapshots(project_id);
  `);
}

interface RawSnapshotRow {
  seq: number;
  id: string;
  created_at: string;
  project_id: string;
  project_name: string;
  scope_mode: string;
  payload: string;
  payload_hash: string;
  prev_hash: string | null;
  snapshot_hash: string;
}

function verifySnapshotRows(
  rows: readonly RawSnapshotRow[]
):
  | { valid: true; records: StoredSnapshotRecord[]; headHash: string | null }
  | { valid: false; brokenIndex: number; reason: string } {
  let expectedPrev: string | null = null;
  const records: StoredSnapshotRecord[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.prev_hash !== expectedPrev) {
      return { valid: false, brokenIndex: i, reason: "prev_hash linkage mismatch" };
    }
    const recomputedPayloadHash = hashContent(row.payload);
    if (recomputedPayloadHash !== row.payload_hash) {
      return { valid: false, brokenIndex: i, reason: "payload_hash mismatch" };
    }
    const recomputedSnapshotHash = hashEntry(
      buildEntryCanonical(row.payload_hash, row.prev_hash, row.created_at)
    );
    if (recomputedSnapshotHash !== row.snapshot_hash) {
      return { valid: false, brokenIndex: i, reason: "snapshot_hash mismatch" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      return { valid: false, brokenIndex: i, reason: "invalid snapshot payload JSON" };
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).schema !== ENV_SNAPSHOT_SCHEMA
    ) {
      return { valid: false, brokenIndex: i, reason: "invalid snapshot schema" };
    }
    const payload = parsed as EnvSnapshotPayload;
    if (payload.projectId !== row.project_id || payload.scopeMode !== row.scope_mode) {
      return { valid: false, brokenIndex: i, reason: "row metadata does not match authenticated payload" };
    }

    records.push({
      seq: row.seq,
      id: row.id,
      createdAt: row.created_at,
      projectId: payload.projectId,
      projectName: payload.projectName,
      scopeMode: payload.scopeMode,
      setsSelectedReference: payload.setsSelectedReference === true,
      payload,
      payloadHash: row.payload_hash,
      prevHash: row.prev_hash,
      snapshotHash: row.snapshot_hash,
    });
    expectedPrev = row.snapshot_hash;
  }

  return { valid: true, records, headHash: expectedPrev };
}

/**
 * Strictly read-only inspection of the dedicated human environment snapshot
 * ledger (`env-snapshots.db`). Never creates directories or files, and NEVER
 * reads agent memory notes from `memory.db`.
 */
export function inspectSnapshotLedgerReadOnly(dataDir: string): SnapshotLedgerInspection {
  const dbPath = getSnapshotDbPath(dataDir);
  const accountName = getSnapshotWitnessAccount(dbPath);

  if (!existsSync(dbPath)) {
    return {
      status: "not_initialized",
      dbExists: false,
      dbPath,
      chainValid: null,
      witnessStatus: "not_initialized",
      headHash: null,
      records: [],
      detail: "No environment snapshots have been recorded yet.",
    };
  }

  let database: Database.Database | null = null;
  let rows: RawSnapshotRow[] = [];

  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'env_snapshots'")
      .get() as { name: string } | undefined;
    if (!table) {
      return {
        status: "empty",
        dbExists: true,
        dbPath,
        chainValid: true,
        witnessStatus: "empty",
        headHash: null,
        records: [],
        detail: "Snapshot database exists but has no snapshots yet.",
      };
    }
    rows = database
      .prepare(
        "SELECT seq, id, created_at, project_id, project_name, scope_mode, payload, payload_hash, prev_hash, snapshot_hash FROM env_snapshots ORDER BY seq ASC"
      )
      .all() as RawSnapshotRow[];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      status: "altered",
      dbExists: true,
      dbPath,
      chainValid: false,
      witnessStatus: "unavailable",
      headHash: null,
      records: [],
      detail: `Failed to read environment snapshot ledger: ${msg}`,
    };
  } finally {
    try {
      database?.close();
    } catch {
      // ignore close errors
    }
  }

  const verified = verifySnapshotRows(rows);
  const skipStateRoot = process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";

  if (!verified.valid) {
    return {
      status: "altered",
      dbExists: true,
      dbPath,
      chainValid: false,
      witnessStatus: skipStateRoot ? "skipped" : "mismatch",
      headHash: null,
      records: [],
      detail: `Snapshot chain verification failed at index ${verified.brokenIndex} (${verified.reason}).`,
    };
  }

  const { records, headHash } = verified;

  if (skipStateRoot) {
    if (records.length === 0) {
      return {
        status: "empty",
        dbExists: true,
        dbPath,
        chainValid: true,
        witnessStatus: "skipped",
        headHash: null,
        records: [],
        detail: "Snapshot ledger is empty (witness check skipped by VMCP_SKIP_STATE_ROOT=true).",
      };
    }
    return {
      status: "unwitnessed",
      dbExists: true,
      dbPath,
      chainValid: true,
      witnessStatus: "skipped",
      headHash,
      records,
      detail: "Snapshot chain is internally intact, but witness check was skipped (VMCP_SKIP_STATE_ROOT=true).",
    };
  }

  let keychainRoot: string | null;
  try {
    keychainRoot = new WitnessEntry(SERVICE_NAME, accountName).resolve();
  } catch {
    if (records.length === 0) {
      return {
        status: "empty",
        dbExists: true,
        dbPath,
        chainValid: true,
        witnessStatus: "unavailable",
        headHash: null,
        records: [],
        detail: "Snapshot ledger is empty; OS keychain witness is unavailable.",
      };
    }
    return {
      status: "unwitnessed",
      dbExists: true,
      dbPath,
      chainValid: true,
      witnessStatus: "unavailable",
      headHash,
      records,
      detail: "Snapshot chain is internally intact, but OS keychain witness is unavailable.",
    };
  }

  if (records.length === 0) {
    if (keychainRoot !== null) {
      return {
        status: "altered",
        dbExists: true,
        dbPath,
        chainValid: true,
        witnessStatus: "unexpected_when_empty",
        headHash: null,
        records: [],
        detail: "Snapshot ledger is empty, but an OS keychain witness still exists (possible deletion).",
      };
    }
    return {
      status: "empty",
      dbExists: true,
      dbPath,
      chainValid: true,
      witnessStatus: "empty",
      headHash: null,
      records: [],
      detail: "Snapshot ledger is initialized and empty.",
    };
  }

  if (keychainRoot === null) {
    return {
      status: "unwitnessed",
      dbExists: true,
      dbPath,
      chainValid: true,
      witnessStatus: "missing",
      headHash,
      records,
      detail: "Snapshot chain is internally intact, but no OS keychain witness was found.",
    };
  }

  if (keychainRoot !== headHash) {
    return {
      status: "altered",
      dbExists: true,
      dbPath,
      chainValid: true,
      witnessStatus: "mismatch",
      headHash: null,
      records: [],
      detail: "Snapshot ledger head does not match the OS keychain witness (possible rewrite or truncation).",
    };
  }

  return {
    status: "verified",
    dbExists: true,
    dbPath,
    chainValid: true,
    witnessStatus: "verified",
    headHash,
    records,
    detail: `Verified ${records.length} environment snapshot(s) with OS keychain witness.`,
  };
}

export function getSnapshotsForProject(
  records: readonly StoredSnapshotRecord[],
  projectId: string
): StoredSnapshotRecord[] {
  return records.filter((r) => r.projectId === projectId);
}

export function findLatestSnapshotForProject(
  records: readonly StoredSnapshotRecord[],
  projectId: string
): StoredSnapshotRecord | null {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]!.projectId === projectId) {
      return records[i]!;
    }
  }
  return null;
}

/**
 * Returns the explicitly selected reference snapshot for a project.
 * Taking an additional snapshot does NOT silently move the selected reference
 * unless that snapshot was explicitly confirmed with `setsSelectedReference: true`.
 */
export function findSelectedReferenceForProject(
  records: readonly StoredSnapshotRecord[],
  projectId: string
): StoredSnapshotRecord | null {
  const projectRecords = getSnapshotsForProject(records, projectId);
  if (projectRecords.length === 0) return null;
  for (let i = projectRecords.length - 1; i >= 0; i--) {
    if (projectRecords[i]!.setsSelectedReference) {
      return projectRecords[i]!;
    }
  }
  return projectRecords[0]!;
}

export function summarizeSnapshotLedgerForProject(
  inspection: SnapshotLedgerInspection,
  projectId: string
): SnapshotLedgerSummary {
  const projectRecords = getSnapshotsForProject(inspection.records, projectId);
  const selectedRef = findSelectedReferenceForProject(inspection.records, projectId);
  const latestProject = projectRecords.length > 0 ? projectRecords[projectRecords.length - 1]! : null;
  return {
    status: inspection.status,
    dbExists: inspection.dbExists,
    totalSnapshots: inspection.records.length,
    projectSnapshots: projectRecords.length,
    selectedReferenceSnapshotId: selectedRef?.id ?? null,
    selectedReferenceSnapshotHash: selectedRef?.snapshotHash ?? null,
    selectedReferenceCapturedAt: selectedRef?.createdAt ?? null,
    latestProjectSnapshotId: latestProject?.id ?? null,
    latestProjectSnapshotHash: latestProject?.snapshotHash ?? null,
    latestProjectCapturedAt: latestProject?.createdAt ?? null,
    witnessStatus: inspection.witnessStatus,
    detail: inspection.detail,
  };
}

export function findSnapshotByRef(
  records: readonly StoredSnapshotRecord[],
  ref: string
): StoredSnapshotRecord | null {
  const normalized = ref.trim();
  if (!normalized) return null;
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    if (rec.id === normalized || rec.snapshotHash === normalized || rec.snapshotHash.startsWith(normalized)) {
      return rec;
    }
  }
  return null;
}

export function listDistinctSnapshotProjects(
  records: readonly StoredSnapshotRecord[]
): Array<{ projectId: string; projectName: string; snapshotCount: number; latestCapturedAt: string }> {
  const map = new Map<
    string,
    { projectId: string; projectName: string; snapshotCount: number; latestCapturedAt: string }
  >();
  for (const r of records) {
    const existing = map.get(r.projectId);
    if (!existing) {
      map.set(r.projectId, {
        projectId: r.projectId,
        projectName: r.projectName,
        snapshotCount: 1,
        latestCapturedAt: r.createdAt,
      });
    } else {
      existing.snapshotCount += 1;
      existing.latestCapturedAt = r.createdAt;
      existing.projectName = r.projectName;
    }
  }
  return [...map.values()].sort((a, b) => (a.projectId < b.projectId ? -1 : 1));
}

export function appendVerifiedSnapshot(
  dataDir: string,
  payload: EnvSnapshotPayload,
  options: { allowUnwitnessed?: boolean } = {}
): AppendSnapshotResult {
  const resolvedDir = path.resolve(dataDir);
  const dbPath = getSnapshotDbPath(resolvedDir);
  const accountName = getSnapshotWitnessAccount(dbPath);
  const skipStateRoot = process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";

  const preCheck = inspectSnapshotLedgerReadOnly(resolvedDir);
  if (preCheck.status === "altered") {
    return {
      ok: false,
      status: "refused_altered_snapshot_chain",
      detail: preCheck.detail,
    };
  }
  if (preCheck.status === "unwitnessed" && !options.allowUnwitnessed && !skipStateRoot) {
    return {
      ok: false,
      status: "refused_unwitnessed_snapshot_chain",
      detail: preCheck.detail,
    };
  }

  mkdirSync(resolvedDir, { recursive: true });
  const database = new Database(dbPath);
  try {
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    migrateSnapshotDb(database);

    const payloadJson = canonicalJson(payload);
    const id = `snap_${randomUUID().slice(0, 8)}`;
    const createdAt = payload.capturedAt;

    const txn = database.transaction(
      (): StoredSnapshotRecord | { error: string; status: "altered" | "unwitnessed" } => {
        const rows = database
          .prepare(
            "SELECT seq, id, created_at, project_id, project_name, scope_mode, payload, payload_hash, prev_hash, snapshot_hash FROM env_snapshots ORDER BY seq ASC"
          )
          .all() as RawSnapshotRow[];

        const verified = verifySnapshotRows(rows);
        if (!verified.valid) {
          return {
            error: `Snapshot chain verification failed at index ${verified.brokenIndex} (${verified.reason}).`,
            status: "altered",
          };
        }

        if (!skipStateRoot) {
          let keychainRoot: string | null = null;
          let keychainReadable = true;
          try {
            keychainRoot = new WitnessEntry(SERVICE_NAME, accountName).resolve();
          } catch {
            keychainReadable = false;
          }
          if (keychainReadable) {
            if (verified.headHash === null && keychainRoot !== null) {
              return {
                error: "Snapshot ledger is empty, but an OS keychain witness still exists.",
                status: "altered",
              };
            }
            if (verified.headHash !== null && keychainRoot === null && !options.allowUnwitnessed) {
              return {
                error: "Snapshot chain has entries, but OS keychain witness is missing.",
                status: "unwitnessed",
              };
            }
            if (verified.headHash !== null && keychainRoot !== null && keychainRoot !== verified.headHash) {
              return {
                error: "Snapshot ledger head does not match OS keychain witness.",
                status: "altered",
              };
            }
          } else if (!options.allowUnwitnessed) {
            return {
              error: "OS keychain witness is unavailable.",
              status: "unwitnessed",
            };
          }
        }

        const prevHash = verified.headHash;
        const payloadHash = hashContent(payloadJson);
        const snapshotHash = hashEntry(buildEntryCanonical(payloadHash, prevHash, createdAt));

        const info = database
          .prepare(
            `INSERT INTO env_snapshots (id, created_at, project_id, project_name, scope_mode, payload, payload_hash, prev_hash, snapshot_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            createdAt,
            payload.projectId,
            payload.projectName,
            payload.scopeMode,
            payloadJson,
            payloadHash,
            prevHash,
            snapshotHash
          );

        return {
          seq: Number(info.lastInsertRowid),
          id,
          createdAt,
          projectId: payload.projectId,
          projectName: payload.projectName,
          scopeMode: payload.scopeMode,
          setsSelectedReference: payload.setsSelectedReference,
          payload,
          payloadHash,
          prevHash,
          snapshotHash,
        };
      }
    );

    const txRes = txn.immediate();
    if ("error" in txRes) {
      return {
        ok: false,
        status:
          txRes.status === "altered"
            ? "refused_altered_snapshot_chain"
            : "refused_unwitnessed_snapshot_chain",
        detail: txRes.error,
      };
    }

    if (skipStateRoot) {
      return { ok: true, record: txRes, witnessConfirmed: false };
    }

    try {
      new WitnessEntry(SERVICE_NAME, accountName).setPassword(txRes.snapshotHash);
      return { ok: true, record: txRes, witnessConfirmed: true };
    } catch {
      if (options.allowUnwitnessed) {
        return { ok: true, record: txRes, witnessConfirmed: false };
      }
      return {
        ok: false,
        status: "committed_but_witness_unconfirmed",
        detail:
          "Snapshot was appended to env-snapshots.db, but updating the OS keychain witness failed.",
        record: txRes,
      };
    }
  } finally {
    database.close();
  }
}

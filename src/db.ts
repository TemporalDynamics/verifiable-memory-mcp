import Database from "better-sqlite3";
import { readHashList, WitnessEntry } from "./witness.js";
import path from "node:path";
import os from "node:os";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  MemoryEntry,
  ConditionalAppendResult,
  ConditionalAppendIntegrityStatus,
  ReadVerifiedSnapshotQuery,
  ReadVerifiedSnapshotResult,
  SnapshotIntegrityStatus,
  VerifiedEntry,
} from "./types.js";
import { sha256, hashContent, hashEntry, buildEntryCanonical } from "./hashing.js";
import { Assurance, BOUNDARY_PREFIX, BoundaryRecord, Continuity, continuityOf, historicalContinuityOf, parseBoundary } from "./trust.js";

const DB_DIR = process.env.VMCP_DATA_DIR ?? path.join(os.homedir(), ".verifiable-memory-mcp");
const DB_PATH = path.join(DB_DIR, "memory.db");
const SERVICE_NAME = "verifiable-memory-mcp";
const ACCOUNT_NAME = `state-root-${sha256(DB_PATH).slice(0, 16)}`;
const SKIP_STATE_ROOT = "VMCP_SKIP_STATE_ROOT";
const RECOVERY_LOG_ACCOUNT = `recovery-log-${sha256(DB_PATH).slice(0, 16)}`;

let db: Database.Database;
const warnedStateRootActions = new Set<string>();

export interface StateRootCheck {
  stateRootVerified: boolean;
  status: "verified" | "missing" | "mismatch" | "skipped" | "unavailable" | "empty";
  dbRoot: string | null;
  keychainRoot: string | null;
  accountName: string;
  message?: string;
}

export interface EntryVerificationSnapshot {
  readonly entry: MemoryEntry;
  readonly totalEntries: number;
  readonly chainIntegrity: "verified" | "failed";
  readonly stateRoot: StateRootCheck;
  readonly sequence: number;
  readonly continuity: Continuity | null;
  /** The one keychain reading this verification was made from. */
  readonly keychain: KeychainView;
}

export function getDb(): Database.Database {
  if (!db) {
    mkdirSync(DB_DIR, { recursive: true });
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    // Generic hygiene, independent of any one caller: without this, a
    // second process contending for the write lock (e.g. two
    // insertEntryIfVerifiedHead callers, see below) gets an immediate
    // SQLITE_BUSY instead of a short, bounded wait.
    db.pragma("busy_timeout = 5000");
    migrate(db);
  }
  return db;
}

function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      content_hash TEXT NOT NULL,
      prev_hash TEXT,
      entry_hash TEXT NOT NULL UNIQUE,
      created_epoch INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entries_tags ON entries(tags);
    CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_epoch);
    CREATE INDEX IF NOT EXISTS idx_entries_content ON entries(content);
    CREATE TABLE IF NOT EXISTS vmcp_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
}

/** The append was refused before writing because the witness does not vouch for the current head. */
export class AppendRefusedError extends Error {
  constructor(readonly integrityStatus: ConditionalAppendIntegrityStatus) {
    super(`Append refused: ${integrityStatus}`);
    this.name = "AppendRefusedError";
  }
}

/**
 * Serializes check -> commit -> witness update across processes. SQLite's own
 * write lock ends at commit, so without this a second writer can observe a new
 * head with the old witness and be refused for no reason. The lock is released
 * by the OS if the process dies.
 */
export function withWitnessLock<T>(fn: () => T): T {
  getDb();
  const lock = new Database(`${DB_PATH}.witness-lock`);
  try {
    lock.pragma("busy_timeout = 15000");
    lock.exec("BEGIN IMMEDIATE");
    return fn();
  } finally {
    lock.close();
  }
}

export function insertEntryAtomic(
  buildEntry: (prevHash: string | null) => MemoryEntry
): MemoryEntry & { witnessUnconfirmed?: true } {
  return withWitnessLock(() => appendUnderWitnessLock(buildEntry));
}

function appendUnderWitnessLock(
  buildEntry: (prevHash: string | null) => MemoryEntry
): MemoryEntry & { witnessUnconfirmed?: true } {
  const database = getDb();
  const insert = database.prepare(`
    INSERT INTO entries (id, created_at, content, tags, content_hash, prev_hash, entry_hash, created_epoch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getLatest = database.prepare(
    "SELECT * FROM entries ORDER BY rowid DESC LIMIT 1"
  );

  const run = database.transaction(() => {
    const latestRow = getLatest.get() as Record<string, unknown> | undefined;
    const prevHash = latestRow ? (latestRow.entry_hash as string) : null;
    // A previously witnessed history is never extended, and its witness never
    // replaced, unless the witness still vouches for the current head.
    if (isStateRootSkipped()) {
      if (lacksConsentToRunUnwitnessed()) throw new AppendRefusedError("witness_required");
    } else {
      const failure = verifyWitnessAgainst(prevHash) ?? (prevHash === null ? firstWitnessFailure() : null);
      if (failure) throw new AppendRefusedError(failure);
    }
    const entry = buildEntry(prevHash);
    if (entry.content.startsWith(BOUNDARY_PREFIX)) throw new AppendRefusedError("invalid_content");
    insert.run(
      entry.id,
      entry.createdAt,
      entry.content,
      JSON.stringify(entry.tags),
      entry.contentHash,
      entry.prevHash,
      entry.entryHash,
      new Date(entry.createdAt).getTime()
    );
    return entry;
  });

  const entry = run.immediate();
  return persistStateRoot(entry.entryHash) ? entry : { ...entry, witnessUnconfirmed: true };
}

function firstWitnessFailure(): ConditionalAppendIntegrityStatus | null {
  try {
    stateRootEntry().assertWritable();
    return null;
  } catch (error) {
    warnStateRootFailure("write", error);
    return "witness_unavailable";
  }
}

/**
 * insertEntryIfVerifiedHead — a verified, compare-and-swap append.
 *
 * Unlike insertEntryAtomic (which trusts the DB's own last-row pointer),
 * this function re-derives the current head from first principles, inside
 * the SAME write transaction as the insert it may perform:
 *
 *   1. Walk the ENTIRE chain (verifyChainStructurally) recomputing every
 *      row's content_hash/entry_hash and checking prev_hash linkage.
 *      Checking only the head hash would miss a row in the MIDDLE of the
 *      chain whose stored `content` was altered in place while that row's
 *      own content_hash/entry_hash were left untouched — the head hash
 *      would still validate against the (unchanged) latest row's own
 *      fields, silently passing over the tampered row. Full verification is
 *      O(n) in the number of entries; this is a deliberate, documented
 *      trade-off in exchange for not producing exactly that false negative.
 *   2. Compare the freshly re-derived head against the external witness
 *      (OS keychain) — a chain that was tampered with AND fully rewritten
 *      forward to stay internally self-consistent is still caught here,
 *      as long as the witness itself was not also altered.
 *   3. Only then compare `expectedHead` against this verified head.
 *
 * All three steps run inside one `BEGIN IMMEDIATE` transaction (see
 * `.immediate()` below) — the write lock is held from before the first read
 * to after the insert, so no other writer can change what "the current
 * head" means between steps 1-3 and the actual INSERT.
 *
 * THREAT MODEL, stated precisely (do not overstate this elsewhere): the
 * witness is stored outside SQLite and detects rewrites confined to the
 * database file, under the threat model documented here. It is a second,
 * independent surface an attacker must also alter to hide a rewrite — not
 * a claim that doing so is impossible. An attacker with sufficient control
 * of the user account, the OS keychain, or the operating system can
 * compromise both surfaces. This function narrows the class of undetected
 * tampering (a DB-only rewrite); it does not eliminate every attacker
 * capable of controlling the whole host.
 *
 * SQLite and the OS keychain are never one atomic operation (see
 * persistStateRoot/verifyStateRoot above — the existing code already has
 * this same boundary). This function does not pretend otherwise: it
 * reports `committed_but_witness_unconfirmed` rather than silently
 * returning either "appended" or "integrity_failure" when SQLite committed
 * but the keychain update afterward did not.
 *
 * THE SQLITE-COMMIT-TO-WITNESS-UPDATE WINDOW, stated exactly: after this
 * function's SQLite transaction commits (step G/H) and before its witness
 * write (step I) completes, the two stores are transiently out of sync —
 * SQLite already reflects the new head, the witness still reflects the
 * previous one. A second, concurrent call from ANY process (this one or
 * another) that reads during that exact window will observe this
 * inconsistency and correctly fail closed with `witness_mismatch` — it is
 * indistinguishable, from the checker's point of view, from a genuine
 * tampering attempt, and is treated identically (blocked, nothing written).
 * This means a losing contender racing against a winner may legitimately
 * receive EITHER `conflict` (if it evaluates after the winner's witness
 * write has completed) OR `integrity_failure`/`witness_mismatch` (if it
 * evaluates inside the window) — both are safe, both write nothing, and
 * this function never tries to tell them apart or paper over the
 * difference. Once the winner's witness write completes, the window is
 * closed for that append: SQLite and the witness agree again, and any
 * further attempt with the now-stale expectedHead deterministically
 * receives `conflict`. Two successful (`ok:true`) appends sharing the same
 * expectedHead can never both occur — BEGIN IMMEDIATE guarantees at most
 * one writer ever observes a given head as current.
 *
 * Deliberately does NOT honor VMCP_SKIP_STATE_ROOT (unlike
 * insertEntryAtomic/verifyStateRoot): that flag exists so the existing,
 * less-strict `remember` path keeps working where a keychain isn't
 * available. This function's entire purpose is to be the stricter,
 * verified path — an operator who wants the unverified behavior already
 * has `remember`.
 *
 * WHAT THE HASH CHAIN COVERS, exactly (do not present this as covering
 * every stored field): entry_hash is derived from content_hash, prev_hash,
 * and created_at (see buildEntryCanonical in hashing.ts). `tags`, `id`, and
 * the storage-only `created_epoch`/rowid are NOT part of that derivation —
 * altering them in place is not detected by verifyChainStructurally. `tags`
 * in particular are unauthenticated metadata in this schema (v0.2.1+
 * insertEntryIfVerifiedHead) and must never be used for security or
 * authorization decisions. A caller that needs stronger guarantees over
 * data it considers authoritative should encode that data inside `content`
 * itself, which the hash chain does cover.
 */
export function insertEntryIfVerifiedHead(input: {
  readonly expectedHead: string | null;
  readonly content: string;
  readonly tags?: string[];
}): ConditionalAppendResult {
  return withWitnessLock(() => appendIfVerifiedHeadUnderLock(input));
}

function appendIfVerifiedHeadUnderLock(input: {
  readonly expectedHead: string | null;
  readonly content: string;
  readonly tags?: string[];
}): ConditionalAppendResult {
  const invalid = validateConditionalAppendInput(input.expectedHead, input.content, input.tags);
  if (invalid) {
    return { ok: false, status: "integrity_failure", integrityStatus: invalid, committed: false };
  }
  const tags = input.tags ?? [];
  const database = getDb();

  const insert = database.prepare(`
    INSERT INTO entries (id, created_at, content, tags, content_hash, prev_hash, entry_hash, created_epoch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  interface TxResult {
    entry: MemoryEntry;
    sequence: number;
    previousHead: string | null;
  }

  const txn = database.transaction((): TxResult => {
    const { headHash: observedHead, entries: verifiedEntries } = verifyChainStructurally(database);

    const witnessFailure =
      verifyWitnessAgainst(observedHead) ?? (observedHead === null ? firstWitnessFailure() : null);
    if (witnessFailure) throw new IntegrityFailureSignal(witnessFailure);

    if (input.expectedHead !== observedHead) {
      throw new ConflictSignal(input.expectedHead, observedHead);
    }

    const id = `mem_${randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const contentHash = hashContent(input.content);
    const canonical = buildEntryCanonical(contentHash, observedHead, createdAt);
    const entryHash = hashEntry(canonical);

    insert.run(
      id,
      createdAt,
      input.content,
      JSON.stringify(tags),
      contentHash,
      observedHead,
      entryHash,
      new Date(createdAt).getTime()
    );

    return {
      entry: { id, createdAt, content: input.content, tags, contentHash, prevHash: observedHead, entryHash },
      sequence: verifiedEntries.length,
      previousHead: observedHead,
    };
  });

  let txResult: TxResult;
  try {
    txResult = txn.immediate();
  } catch (error) {
    if (error instanceof ConflictSignal) {
      return { ok: false, status: "conflict", expectedHead: error.expectedHead, observedHead: error.observedHead, committed: false };
    }
    if (error instanceof IntegrityFailureSignal) {
      return { ok: false, status: "integrity_failure", integrityStatus: error.integrityStatus as ConditionalAppendIntegrityStatus, committed: false };
    }
    throw error;
  }

  // SQLite has committed — everything from here on is about confirming that
  // externally, never about whether the write itself happened (it did).
  try {
    stateRootEntry().setPassword(txResult.entry.entryHash);
    markProtected();
  } catch (error) {
    warnStateRootFailure("write", error);
    return {
      ok: false,
      status: "committed_but_witness_unconfirmed",
      previousHead: txResult.previousHead,
      newHead: txResult.entry.entryHash,
      committed: true,
    };
  }

  return {
    ok: true,
    status: "appended",
    previousHead: txResult.previousHead,
    newHead: txResult.entry.entryHash,
    sequence: txResult.sequence,
    witnessStatus: "confirmed",
  };
}

/**
 * readVerifiedSnapshot — a read-only, structurally verified view of the
 * entire chain at one coherent moment.
 *
 * Shares verifyChainStructurally and verifyWitnessAgainst with
 * insertEntryIfVerifiedHead (see that function's docstring for the full
 * threat-model statement and the SQLite-commit-to-witness-update window —
 * both apply identically here). Never writes or repairs anything. Never
 * honors VMCP_SKIP_STATE_ROOT, for the same reason insertEntryIfVerifiedHead
 * doesn't: this is the strict, verified path.
 *
 * Runs inside one `BEGIN DEFERRED` transaction (deferred, not immediate —
 * this never writes, so it never needs a write-intent lock) so the full
 * chain read and the witness check happen against one coherent view, with
 * nothing else able to interleave between them from this function's own
 * perspective. This does NOT make the read atomic with respect to the OS
 * keychain (no such atomicity exists — see insertEntryIfVerifiedHead); it
 * only means the SQL side of the check is a single consistent snapshot
 * rather than multiple independent reads.
 *
 * On failure, returns no entries and no partial content — a caller must
 * never receive data alongside a failure status that could be mistaken for
 * verified.
 *
 * EXPLICIT LIMITS, not solved by this phase:
 *   - O(n) in the number of entries, same trade-off as insertEntryIfVerifiedHead
 *     (verifyChainStructurally re-hashes every entry every call).
 *   - The full response can be large — there is no partial-inclusion proof
 *     (e.g. a Merkle path for one entry) and no verifiable pagination yet;
 *     a caller wanting one entry still gets the whole verified chain.
 *   - `tags` and other stored-but-uncommitted metadata remain outside the
 *     hash chain here exactly as in insertEntryIfVerifiedHead — this
 *     function does not change what is or isn't authenticated.
 *   - The witness protects against rewrites confined to SQLite; it does not
 *     protect against an attacker with control of the OS keychain or the
 *     host itself (see insertEntryIfVerifiedHead's THREAT MODEL section).
 * None of these are addressed in this phase — scalability and partial
 * proofs are explicitly out of scope here.
 */
export function readVerifiedSnapshot(query?: ReadVerifiedSnapshotQuery): ReadVerifiedSnapshotResult {
  const invalid = validateReadVerifiedSnapshotQuery(query);
  if (invalid) {
    return { ok: false, status: "integrity_failure", integrityStatus: invalid };
  }

  const database = getDb();

  const txn = database.transaction((): { verification: ChainVerificationResult; keychain: KeychainView } => {
    const verification = verifyChainStructurally(database);
    // One keychain read serves the witness check and the recovery records below.
    const keychain = readKeychainView();
    const witnessFailure = verifyWitnessAgainst(verification.headHash, keychain);
    if (witnessFailure) throw new IntegrityFailureSignal(witnessFailure);

    if (query?.expectedSnapshotHead !== undefined) {
      if (query.expectedSnapshotHead !== verification.headHash) {
        throw new SnapshotConflictSignal(query.expectedSnapshotHead, verification.headHash);
      }
    }

    return { verification, keychain };
  });

  let verification: ChainVerificationResult;
  let keychain: KeychainView;
  try {
    ({ verification, keychain } = txn.deferred());
  } catch (error) {
    if (error instanceof SnapshotConflictSignal) {
      return {
        ok: false,
        status: "snapshot_conflict",
        expectedSnapshotHead: error.expectedSnapshotHead,
        observedHead: error.observedHead,
      };
    }
    if (error instanceof IntegrityFailureSignal) {
      return {
        ok: false,
        status: "integrity_failure",
        integrityStatus: error.integrityStatus as SnapshotIntegrityStatus,
      };
    }
    throw error;
  }

  const continuity = continuityOf(verification.entries, keychain.log.hashes);
  const allEntries = continuity
    ? verification.entries.map((e) =>
        e.sequence < continuity.accreditedFromSequence ? { ...e, historicalContinuity: "not_accredited" as const } : e
      )
    : verification.entries;
  const chainLength = allEntries.length;
  const historyId = chainLength > 0 ? allEntries[0].entryHash : null;
  const ledgerPosition = verification.headHash;
  const witnessStatus = ledgerPosition === null ? "empty_chain" : "confirmed";
  const assurance: Assurance | null = continuity
    ? {
        internalIntegrity: "intact",
        witnessContinuity: ledgerPosition === null ? "empty" : "matches",
        historicalContinuity: historicalContinuityOf(continuity),
      }
    : null;

  const effectiveLimit = query?.limit !== undefined && query.limit !== null ? query.limit : 1000;
  const startIndex = query?.afterSequence !== undefined && query.afterSequence !== null ? query.afterSequence + 1 : 0;
  const pageEntries = allEntries.slice(startIndex, startIndex + effectiveLimit);
  const nextSequence =
    startIndex + pageEntries.length < chainLength && pageEntries.length > 0
      ? pageEntries[pageEntries.length - 1].sequence
      : null;

  return {
    ok: true,
    // A history with an unaccredited period is never reported as plainly "verified".
    status: assurance && assurance.historicalContinuity !== "no_unaccredited_period" ? "partially_verified" : "verified",
    historyId,
    ledgerPosition,
    entries: pageEntries,
    chainLength,
    nextSequence,
    witnessStatus,
    ...(continuity ? { continuity, assurance: assurance! } : {}),
  };
}

export interface RecoveredView {
  readonly continuity: Continuity;
  readonly assurance: Assurance;
  /** Ids of entries the current witness line never accredited. */
  readonly notAccredited: ReadonlySet<string>;
}

export interface ReadOnlyWitnessWarning {
  readonly code: "witness_mismatch" | "witness_missing" | "witness_unavailable";
  readonly message: string;
}

export interface ReadOnlyToolContext {
  readonly view: RecoveredView | null;
  readonly witnessWarning: ReadOnlyWitnessWarning | null;
}

function witnessWarningFor(
  failure: ConditionalAppendIntegrityStatus | null
): ReadOnlyWitnessWarning | null {
  if (failure === "witness_mismatch") {
    return {
      code: "witness_mismatch",
      message:
        "The OS keychain witness does not match the current memory head. Returned entries may reflect an altered, rolled-back, or unwitnessed state; run verify or recover.",
    };
  }
  if (failure === "witness_missing") {
    return {
      code: "witness_missing",
      message:
        "No OS keychain witness was found for this memory. Returned entries cannot be checked against an external witness; run verify or recover.",
    };
  }
  if (failure === "witness_unavailable") {
    return {
      code: "witness_unavailable",
      message:
        "The OS keychain witness is unavailable and could not be read. Returned entries could not be checked against an external witness.",
    };
  }
  return null;
}

/**
 * Single keychain + SQLite snapshot read for read-only MCP tools (`recall`,
 * `timeline`, `chain`). Uses the same one keychain read (`readKeychainView`)
 * to surface both recovered-history continuity and any witness warning
 * (`witness_mismatch`, `witness_missing`, or `witness_unavailable`).
 */
export function readReadOnlyToolContext(keychain: KeychainView = readKeychainView()): ReadOnlyToolContext {
  const database = getDb();
  const { rows, intact } = database.transaction(() => readChain(database)).deferred();
  const head = rows.length ? rows[rows.length - 1]!.entry_hash : null;

  const witnessFailure = isStateRootSkipped() ? null : verifyWitnessAgainst(head, keychain);
  const witnessWarning = witnessWarningFor(witnessFailure);

  const continuity = continuityOf(
    rows.map((r) => ({ content: r.content, entryHash: r.entry_hash })),
    keychain.log.hashes
  );
  if (!continuity) return { view: null, witnessWarning };

  const witnessContinuity: Assurance["witnessContinuity"] = isStateRootSkipped()
    ? "skipped"
    : witnessFailure === null
      ? head === null
        ? "empty"
        : "matches"
      : witnessFailure === "witness_missing"
        ? "missing"
        : witnessFailure === "witness_unavailable"
          ? "unavailable"
          : "mismatch";

  return {
    view: {
      continuity,
      assurance: {
        internalIntegrity: intact ? "intact" : "broken",
        witnessContinuity,
        historicalContinuity: historicalContinuityOf(continuity),
      },
      notAccredited: new Set(rows.slice(0, continuity.accreditedFromSequence).map((r) => r.id)),
    },
    witnessWarning,
  };
}

/** Null for a memory that was never recovered, so ordinary responses keep their shape. */
export function recoveredView(keychain: KeychainView = readKeychainView()): RecoveredView | null {
  return readReadOnlyToolContext(keychain).view;
}

export function markEntry<T extends { id: string }>(view: RecoveredView | null, entry: T) {
  return view?.notAccredited.has(entry.id) ? { ...entry, historicalContinuity: "not_accredited" as const } : entry;
}

class ConflictSignal extends Error {
  constructor(
    public readonly expectedHead: string | null,
    public readonly observedHead: string | null
  ) {
    super("conditional_append_conflict");
  }
}

class SnapshotConflictSignal extends Error {
  constructor(
    public readonly expectedSnapshotHead: string | null,
    public readonly observedHead: string | null
  ) {
    super("snapshot_conflict");
  }
}

class IntegrityFailureSignal extends Error {
  constructor(public readonly integrityStatus: ConditionalAppendIntegrityStatus | SnapshotIntegrityStatus) {
    super("conditional_append_integrity_failure");
  }
}

/** Lowercase hex, 64 characters — the exact shape sha256(...).digest("hex") always produces in this codebase. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

function validateReadVerifiedSnapshotQuery(query?: ReadVerifiedSnapshotQuery): SnapshotIntegrityStatus | null {
  if (!query) return null;
  if (query.expectedSnapshotHead !== undefined && query.expectedSnapshotHead !== null) {
    if (typeof query.expectedSnapshotHead !== "string" || !SHA256_HEX.test(query.expectedSnapshotHead)) {
      return "invalid_expected_snapshot_head";
    }
  }
  if (query.afterSequence !== undefined && query.afterSequence !== null) {
    if (typeof query.afterSequence !== "number" || !Number.isSafeInteger(query.afterSequence) || query.afterSequence < 0) {
      return "invalid_after_sequence";
    }
  }
  if (query.limit !== undefined && query.limit !== null) {
    if (typeof query.limit !== "number" || !Number.isSafeInteger(query.limit) || query.limit <= 0) {
      return "invalid_limit";
    }
  }
  return null;
}

function validateConditionalAppendInput(expectedHead: unknown, content: unknown, tags: unknown): ConditionalAppendIntegrityStatus | null {
  if (expectedHead !== null && (typeof expectedHead !== "string" || !SHA256_HEX.test(expectedHead))) {
    return "invalid_expected_head";
  }
  if (typeof content !== "string" || content.length === 0 || content.startsWith(BOUNDARY_PREFIX)) return "invalid_content";
  if (tags !== undefined) {
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) return "invalid_tags";
  }
  return null;
}

interface ChainVerificationResult {
  /** The verified head's entry_hash, or null for a genuinely empty chain. */
  readonly headHash: string | null;
  /**
   * Genesis-to-head, in chain order. Already the PUBLIC-safe projection —
   * this query never even selects `id`/`tags`/`created_epoch`/rowid, since
   * none of them are part of what's verified (see VerifiedEntry in
   * types.ts). Callers that need the full stored row (id/tags included) —
   * currently only insertEntryIfVerifiedHead, which needs neither and
   * ignores this field — must fetch it separately.
   */
  readonly entries: readonly VerifiedEntry[];
}

/**
 * Recomputes every entry's content_hash and entry_hash from its own stored
 * fields, and checks prev_hash linkage, from genesis to head — never trusts
 * a cached "latest" pointer. Throws IntegrityFailureSignal("chain_broken")
 * on the first row that doesn't check out.
 *
 * SHARED by insertEntryIfVerifiedHead and readVerifiedSnapshot — the CAS
 * write path and the read-only snapshot path must never verify the chain by
 * two different sets of rules. If this function's behavior ever needs to
 * change, it changes for both at once.
 */
function verifyChainStructurally(database: Database.Database): ChainVerificationResult {
  const rows = database
    .prepare("SELECT content, content_hash, prev_hash, entry_hash, created_at FROM entries ORDER BY rowid ASC")
    .all() as Array<{
    content: string;
    content_hash: string;
    prev_hash: string | null;
    entry_hash: string;
    created_at: string;
  }>;

  let expectedPrev: string | null = null;
  const entries: VerifiedEntry[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.prev_hash !== expectedPrev) throw new IntegrityFailureSignal("chain_broken");
    if (hashContent(row.content) !== row.content_hash) throw new IntegrityFailureSignal("chain_broken");
    const recomputedEntryHash = hashEntry(buildEntryCanonical(row.content_hash, row.prev_hash, row.created_at));
    if (recomputedEntryHash !== row.entry_hash) throw new IntegrityFailureSignal("chain_broken");
    entries.push({
      sequence: i,
      content: row.content,
      contentHash: row.content_hash,
      prevHash: row.prev_hash,
      entryHash: row.entry_hash,
      createdAt: row.created_at,
    });
    expectedPrev = row.entry_hash;
  }
  return { headHash: expectedPrev, entries };
}

/**
 * Checks the freshly re-derived `observedHead` against the external
 * witness. Returns null when the witness confirms it, or the specific
 * failure reason otherwise. Absence or indeterminacy of the witness is
 * NEVER treated as success — an unreadable keychain blocks exactly like a
 * mismatched one.
 */
function verifyWitnessAgainst(
  observedHead: string | null,
  view: KeychainView = readKeychainView()
): ConditionalAppendIntegrityStatus | null {
  if (!view.witness.ok) {
    warnStateRootFailure("read", view.witness.error);
    return "witness_unavailable";
  }

  const failure = witnessFailureAgainst(view.witness.value, observedHead);
  return failure ?? (recoveryLogUnreadable(view.log) ? "witness_unavailable" : null);
}

function witnessFailureAgainst(
  keychainRoot: string | null,
  observedHead: string | null
): ConditionalAppendIntegrityStatus | null {
  if (observedHead === null) {
    // An empty chain with a witness already present is itself suspicious —
    // it implies entries existed and were removed (this codebase never
    // deletes rows) without the witness being cleared to match.
    return keychainRoot !== null ? "witness_unexpected_when_empty" : null;
  }
  if (keychainRoot === null) return "witness_missing";
  if (keychainRoot !== observedHead) return "witness_mismatch";
  return null;
}

export function verifyStateRoot(view?: KeychainView): StateRootCheck {
  const latest = getLatestEntry();
  const dbRoot = latest?.entryHash ?? null;

  if (isStateRootSkipped()) {
    return {
      stateRootVerified: false,
      status: "skipped",
      dbRoot,
      keychainRoot: null,
      accountName: ACCOUNT_NAME,
      message: `${SKIP_STATE_ROOT}=true; State Root verification skipped`,
    };
  }

  const keychain = view ?? readKeychainView();
  const unreadableLog: StateRootCheck = {
    stateRootVerified: false,
    status: "unavailable",
    dbRoot,
    keychainRoot: null,
    accountName: ACCOUNT_NAME,
    message: "The list of recoveries in the OS keychain cannot be read; reads are unverified and appends are refused",
  };

  if (!dbRoot) {
    if (recoveryLogUnreadable(keychain.log)) return unreadableLog;
    return {
      stateRootVerified: true,
      status: "empty",
      dbRoot,
      keychainRoot: null,
      accountName: ACCOUNT_NAME,
      message: "No entries to compare against a State Root",
    };
  }

  if (!keychain.witness.ok) {
    warnStateRootFailure("read", keychain.witness.error);
    return {
      stateRootVerified: false,
      status: "unavailable",
      dbRoot,
      keychainRoot: null,
      accountName: ACCOUNT_NAME,
      message: "OS keychain is unavailable; reads continue unverified and appends are refused",
    };
  }
  const keychainRoot = keychain.witness.value;

  if (!keychainRoot) {
    return {
      stateRootVerified: false,
      status: "missing",
      dbRoot,
      keychainRoot: null,
      accountName: ACCOUNT_NAME,
      message: "INTEGRITY ERROR: DB has entries but the OS keychain returned no State Root (missing, or keychain locked)",
    };
  }

  if (keychainRoot !== dbRoot) {
    return {
      stateRootVerified: false,
      status: "mismatch",
      dbRoot,
      keychainRoot,
      accountName: ACCOUNT_NAME,
      message: "TAMPERING DETECTED: DB latest entryHash does not match OS keychain State Root",
    };
  }

  if (recoveryLogUnreadable(keychain.log)) return unreadableLog;

  return {
    stateRootVerified: true,
    status: "verified",
    dbRoot,
    keychainRoot,
    accountName: ACCOUNT_NAME,
  };
}

function persistStateRoot(entryHash: string): boolean {
  if (isStateRootSkipped()) return true;

  try {
    stateRootEntry().setPassword(entryHash);
    markProtected();
    return true;
  } catch (error) {
    warnStateRootFailure("write", error);
    return false;
  }
}

export function stateRootEntry(): WitnessEntry {
  return new WitnessEntry(SERVICE_NAME, ACCOUNT_NAME);
}

export function dbPath(): string {
  return DB_PATH;
}

export interface ChainRow {
  id: string;
  created_at: string;
  content: string;
  tags: string;
  content_hash: string;
  prev_hash: string | null;
  entry_hash: string;
  created_epoch: number;
}

/** Every stored row in chain order, and whether the chain verifies. Never writes. */
export function readChain(database: Database.Database): { rows: ChainRow[]; intact: boolean } {
  const rows = database.prepare("SELECT * FROM entries ORDER BY rowid ASC").all() as ChainRow[];
  try {
    verifyChainStructurally(database);
    return { rows, intact: true };
  } catch (error) {
    if (!(error instanceof IntegrityFailureSignal)) throw error;
    return { rows, intact: false };
  }
}

/** Recovery entry hashes remembered outside the database. Best effort: empty when unreadable. */
function recoveryLog(): { hashes: string[]; complete: boolean } {
  return readHashList(new WitnessEntry(SERVICE_NAME, RECOVERY_LOG_ACCOUNT));
}

/**
 * Everything one verification takes from the OS keychain, read once. A check
 * that needs the witness or the list of recoveries more than once must use this
 * same view each time: two reads of one item can disagree (one fails or comes
 * back different), and a result built from both could read as verified when
 * neither complete reading would.
 */
export interface KeychainView {
  readonly witness: { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: unknown };
  readonly log: { readonly hashes: string[]; readonly complete: boolean };
}

export function readKeychainView(): KeychainView {
  let witness: KeychainView["witness"];
  try {
    witness = { ok: true, value: stateRootEntry().resolve() };
  } catch (error) {
    witness = { ok: false, error };
  }
  return { witness, log: recoveryLog() };
}

/**
 * True when the keychain list of recoveries cannot be read in full and what was
 * read does not already show a missing record. Nothing may then be called
 * verified: the history could be one from before a recovery.
 */
export function recoveryLogUnreadable(log: KeychainView["log"] = recoveryLog()): boolean {
  if (log.complete) return false;
  const rows = readChain(getDb()).rows.map((r) => ({ content: r.content, entryHash: r.entry_hash }));
  return !continuityOf(rows, log.hashes)?.missingRecoveryRecords.length;
}

function markProtected(): void {
  try {
    getDb().prepare("INSERT OR IGNORE INTO vmcp_meta (key, value) VALUES ('protected', '1')").run();
  } catch {
    // The witness itself remains the primary evidence.
  }
}

/**
 * VMCP_SKIP_STATE_ROOT must not move a protected memory to the unwitnessed
 * regime by itself: that needs `recover --unwitnessed`, which leaves a record.
 * A memory is protected if it was ever witnessed by this version, or the
 * keychain still holds a witness for it.
 */
function lacksConsentToRunUnwitnessed(): boolean {
  const boundaries = readChain(getDb()).rows.map((r) => parseBoundary(r.content)).filter((b) => b !== null);
  if (boundaries.length && boundaries[boundaries.length - 1]!.kind === "unwitnessed") return false;
  if (getDb().prepare("SELECT 1 FROM vmcp_meta WHERE key = 'protected'").get()) return true;
  try {
    return stateRootEntry().resolve() !== null;
  } catch {
    return false;
  }
}

/** Only for recovery.ts. Writes the witness for a recovery already recorded in the chain. */
export function witnessRecoveryUnderWitnessLock(entryHash: string): boolean {
  try {
    stateRootEntry().setPassword(entryHash);
    markProtected();
    return true;
  } catch (error) {
    warnStateRootFailure("write", error);
    return false;
  }
}

export function noteRecovery(hashes: readonly string[]): boolean {
  try {
    const log = new WitnessEntry(SERVICE_NAME, RECOVERY_LOG_ACCOUNT);
    // Never overwrite a list that could not be read in full.
    const known = readHashList(log);
    if (!known.complete) return false;
    log.setPassword(JSON.stringify([...new Set([...known.hashes, ...hashes])]));
    return true;
  } catch {
    return false;
  }
}

/**
 * Only for recovery.ts, which holds the witness lock and has the operator's confirmation.
 *
 * Order matters for interruptions: the keychain note goes first, then the record
 * (in the same transaction as any restored rows), then the witness. Stopping
 * anywhere leaves either nothing changed, a remembered-but-absent record, or a
 * record the witness does not yet vouch for. None of those reads as continuous.
 */
export function appendBoundaryUnderWitnessLock(
  record: BoundaryRecord,
  updateWitness: boolean,
  replaceWith?: readonly ChainRow[]
): { entryHash: string; witnessed: boolean; logged: boolean } {
  const database = getDb();
  const content = BOUNDARY_PREFIX + JSON.stringify(record);
  const prevHash = replaceWith ? (replaceWith.at(-1)?.entry_hash ?? null) : (getLatestEntry()?.entryHash ?? null);
  const createdAt = record.at;
  const contentHash = hashContent(content);
  const entryHash = hashEntry(buildEntryCanonical(contentHash, prevHash, createdAt));

  const logged = noteRecovery([...record.priorRecoveries, entryHash]);
  // With a witness in play the keychain must be able to remember the recovery too.
  if (!logged && updateWitness) throw new Error("the keychain cannot record the recovery; nothing was changed");

  const insert = database.prepare(
    `INSERT INTO entries (id, created_at, content, tags, content_hash, prev_hash, entry_hash, created_epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  database
    .transaction(() => {
      if (replaceWith) {
        database.prepare("DELETE FROM entries").run();
        for (const r of replaceWith) {
          insert.run(r.id, r.created_at, r.content, r.tags, r.content_hash, r.prev_hash, r.entry_hash, r.created_epoch);
        }
      }
      insert.run(`mem_${randomUUID().slice(0, 8)}`, createdAt, content, '["vmcp:recovery"]', contentHash, prevHash, entryHash, new Date(createdAt).getTime());
    })
    .immediate();

  const witnessed = updateWitness ? witnessRecoveryUnderWitnessLock(entryHash) : true;
  return { entryHash, witnessed, logged };
}

function isStateRootSkipped(): boolean {
  return process.env[SKIP_STATE_ROOT]?.toLowerCase() === "true";
}

function warnStateRootFailure(action: "read" | "write", error: unknown): void {
  if (warnedStateRootActions.has(action)) return;
  warnedStateRootActions.add(action);
  console.warn(
    `[verifiable-memory-mcp] State Root ${action} failed (${formatError(error)}). ` +
      `Appends are refused while the witness cannot be checked. ` +
      `${SKIP_STATE_ROOT}=true runs without a witness (reduced guarantees).`
  );
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function getEntry(id: string): MemoryEntry | undefined {
  const database = getDb();
  const row = database.prepare("SELECT * FROM entries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return rowToEntry(row);
}

/**
 * Read one entry and verify the complete stored chain plus the external
 * State Root within one coherent SQLite read snapshot. The keychain lookup
 * remains separate and is not atomic with SQLite. A missing or unreadable
 * witness is reported separately from a structurally broken chain.
 */
export function inspectEntryForVerification(id: string): EntryVerificationSnapshot | null {
  const database = getDb();
  return database.transaction(() => {
    const row = database.prepare("SELECT * FROM entries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;

    let chainIntegrity: EntryVerificationSnapshot["chainIntegrity"] = "verified";
    try {
      verifyChainStructurally(database);
    } catch (error) {
      if (!(error instanceof IntegrityFailureSignal)) throw error;
      chainIntegrity = "failed";
    }

    const chain = readChain(database).rows;
    const keychain = readKeychainView();
    return {
      sequence: chain.findIndex((r) => r.id === id),
      continuity: continuityOf(chain.map((r) => ({ content: r.content, entryHash: r.entry_hash })), keychain.log.hashes),
      entry: rowToEntry(row),
      totalEntries: entryCount(),
      chainIntegrity,
      stateRoot: verifyStateRoot(keychain),
      keychain,
    };
  }).deferred();
}

export function searchEntries(query: string, limit = 20): MemoryEntry[] {
  const database = getDb();
  const escaped = query.replace(/[%_\\]/g, "\\$&");
  const rows = database.prepare(
    "SELECT * FROM entries WHERE content LIKE ? ESCAPE '\\' ORDER BY created_epoch DESC, rowid DESC LIMIT ?"
  ).all(`%${escaped}%`, limit) as Record<string, unknown>[];
  return rows.map(rowToEntry);
}

export function searchEntriesFlexible(query: string, limit = 20): MemoryEntry[] {
  const database = getDb();
  const words = query
    .toLowerCase()
    .split(/[\s,;:.!?¿¡()]+/)
    .map(w => w.replace(/[%_\\]/g, "\\$&"))
    .filter(w => w.length > 0);

  if (words.length === 0) return [];

  const conditions = words.flatMap(w => ["content LIKE ? ESCAPE '\\'", "tags LIKE ? ESCAPE '\\'"]);
  const params: string[] = words.flatMap(w => [`%${w}%`, `%${w}%`]);

  const rows = database.prepare(
    `SELECT DISTINCT * FROM entries WHERE ${conditions.join(" OR ")} ORDER BY created_epoch DESC, rowid DESC LIMIT ?`
  ).all(...params, limit) as Record<string, unknown>[];
  return rows.map(rowToEntry);
}

export function getLatestEntry(): MemoryEntry | undefined {
  const database = getDb();
  const row = database.prepare(
    "SELECT * FROM entries ORDER BY rowid DESC LIMIT 1"
  ).get() as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return rowToEntry(row);
}

export function getChain(limit = 100): MemoryEntry[] {
  const database = getDb();
  const rows = database.prepare(
    "SELECT * FROM entries ORDER BY rowid ASC LIMIT ?"
  ).all(limit) as Record<string, unknown>[];
  return rows.map(rowToEntry);
}

export function getTimeline(tag?: string, limit = 50): MemoryEntry[] {
  const database = getDb();
  let rows: Record<string, unknown>[];
  if (tag) {
    const escapedTag = tag.replace(/[%_\\]/g, "\\$&");
    rows = database.prepare(
      "SELECT * FROM entries WHERE tags LIKE ? ESCAPE '\\' ORDER BY created_epoch DESC, rowid DESC LIMIT ?"
    ).all(`%"${escapedTag}"%`, limit) as Record<string, unknown>[];
  } else {
    rows = database.prepare(
      "SELECT * FROM entries ORDER BY created_epoch DESC, rowid DESC LIMIT ?"
    ).all(limit) as Record<string, unknown>[];
  }
  return rows.map(rowToEntry);
}

export function getEntriesByIds(ids: string[]): MemoryEntry[] {
  const database = getDb();
  const placeholders = ids.map(() => "?").join(",");
  const rows = database.prepare(
    `SELECT * FROM entries WHERE id IN (${placeholders}) ORDER BY created_epoch ASC, rowid ASC`
  ).all(...ids) as Record<string, unknown>[];
  return rows.map(rowToEntry);
}

export function entryCount(): number {
  const database = getDb();
  const row = database.prepare("SELECT COUNT(*) as count FROM entries").get() as { count: number };
  return row.count;
}

function rowToEntry(row: Record<string, unknown>): MemoryEntry {
  return {
    id: row.id as string,
    createdAt: row.created_at as string,
    content: row.content as string,
    tags: JSON.parse(row.tags as string),
    contentHash: row.content_hash as string,
    prevHash: row.prev_hash as string | null,
    entryHash: row.entry_hash as string,
  };
}

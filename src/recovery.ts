/**
 * Operator-driven recovery. Deliberately not an MCP tool. It requires an
 * interactive terminal and a typed confirmation; that protects against
 * accidents but is NOT authentication of a human.
 */
import Database from "better-sqlite3";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  appendBoundaryUnderWitnessLock,
  dbPath,
  getDb,
  readKeychainView,
  recoveryLogUnreadable,
  noteRecovery,
  witnessRecoveryUnderWitnessLock,
  readChain,
  stateRootEntry,
  withWitnessLock,
  type ChainRow,
} from "./db.js";
import { BoundaryKind, BoundaryRecord, parseBoundary } from "./trust.js";
import { sanitizeForTerminal as safe } from "./cli/terminal-safe.js";

export interface RecoveryIo {
  readonly isTTY: boolean;
  readonly write: (text: string) => void;
  readonly prompt: (question: string) => Promise<string>;
}

interface Assessment {
  readonly state: "consistent" | "unavailable" | "diverged" | "broken";
  readonly reason: string;
  readonly rows: readonly ChainRow[];
  readonly head: string | null;
  readonly witness: string | null;
  /** Number of entries up to the one the witness points at; null if it points at none. */
  readonly witnessPosition: number | null;
  readonly recoveries: readonly string[];
}

function assess(): Assessment {
  const { rows, intact } = readChain(getDb());
  const head = rows.length ? rows[rows.length - 1]!.entry_hash : null;
  let witness: string | null = null;
  let unavailable: string | null = null;
  // One keychain reading for the whole assessment: the witness, the list of earlier
  // recoveries and the check on what the list covers all come from it.
  const keychain = readKeychainView();
  try {
    if (!keychain.witness.ok) throw keychain.witness.error;
    witness = keychain.witness.value;
    if (recoveryLogUnreadable(keychain.log)) unavailable = "the list of earlier recoveries cannot be read";
    // A locked keychain reads as empty on some daemons: prove it accepts writes.
    if (witness === null) stateRootEntry().assertWritable();
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
  const index = witness === null ? -1 : rows.findIndex((r) => r.entry_hash === witness);
  const base = {
    rows,
    head,
    witness,
    witnessPosition: index < 0 ? null : index + 1,
    recoveries: keychain.log.hashes,
  };
  if (unavailable !== null) return { ...base, state: "unavailable", reason: `keychain unavailable: ${unavailable}` };
  if (!intact) return { ...base, state: "broken", reason: "the stored hash chain does not verify" };
  if (witness === head) return { ...base, state: "consistent", reason: "witness and history agree" };
  const reason =
    witness === null
      ? "the history has entries but there is no witness"
      : head === null
        ? "the history is empty but a witness exists"
        : index >= 0
          ? `the witness points at entry ${index + 1} of ${rows.length} (stale witness, or entries added without it)`
          : "the witness does not match any entry of this history";
  return { ...base, state: "diverged", reason };
}

function fingerprint(a: Assessment): string {
  return JSON.stringify([a.state, a.head, a.rows.length, a.witness]);
}

function describe(a: Assessment): string {
  return [
    `Memory:            ${safe(dbPath())}`,
    `Entries:           ${a.rows.length}`,
    `History head:      ${safe(a.head ?? "(empty)")}`,
    `Witness:           ${a.state === "unavailable" ? "(unreadable)" : safe(a.witness ?? "(none)")}`,
    `Finding:           ${safe(a.reason)}`,
    `Earlier recoveries: ${a.recoveries.length}`,
    "Scope:             memory.db only; env-snapshots.db is neither checked nor changed",
    "",
  ].join("\n");
}

/** Copies the database and the available witness aside. Nothing is ever deleted from there. */
function preserve(a: Assessment, action: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(path.dirname(dbPath()), "recovery", `${stamp}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  getDb().prepare("VACUUM INTO ?").run(path.join(dir, "memory.db"));
  writeFileSync(
    path.join(dir, "incident.json"),
    JSON.stringify(
      {
        action,
        at: new Date().toISOString(),
        finding: a.reason,
        historyHead: a.head,
        entries: a.rows.length,
        witness: a.witness,
        witnessReadable: a.state !== "unavailable",
        witnessPosition: a.witnessPosition,
        earlierRecoveries: a.recoveries,
      },
      null,
      2
    ),
    { mode: 0o600, flag: "wx" }
  );
  return dir;
}

function record(a: Assessment, kind: BoundaryKind, previousEntryCount = a.rows.length): BoundaryRecord {
  const now = new Date();
  const inChain = a.rows.filter((r) => parseBoundary(r.content)).map((r) => r.entry_hash);
  return {
    kind,
    at: now.toISOString(),
    atLocal: now.toString(),
    reason: a.reason,
    previousHead: a.head,
    previousWitness: a.witness,
    previousWitnessPosition: a.witnessPosition,
    previousEntryCount,
    priorRecoveries: [...new Set([...a.recoveries, ...inChain])],
  };
}

async function confirm(io: RecoveryIo, word: string): Promise<boolean> {
  return (await io.prompt(`Type "${word}" to confirm, anything else cancels: `)).trim() === word;
}

/** Re-checks under the cross-process lock that nothing moved while the operator was reading. */
function underLock<T>(seen: Assessment, action: () => T): T {
  return withWitnessLock(() => {
    if (fingerprint(assess()) !== fingerprint(seen)) {
      throw new Error("memory or witness changed while waiting for confirmation; run the command again");
    }
    return action();
  });
}

export async function recover(
  io: RecoveryIo,
  options: { from?: string; unwitnessed?: boolean } = {}
): Promise<number> {
  if (!io.isTTY) {
    io.write("Refusing to recover without an interactive terminal (TTY). There is no bypass flag.\n");
    return 1;
  }
  if (!existsSync(dbPath())) {
    io.write(`No memory at ${safe(dbPath())}; nothing to recover.\n`);
    return 1;
  }
  const seen = assess();
  io.write(describe(seen));

  if (options.unwitnessed) return leaveProtection(io, seen);

  if (seen.state === "unavailable") {
    io.write("Nothing was changed. Restore access to the keychain (unlock it, start the session) and retry.\n");
    return 2;
  }
  if (options.from !== undefined) return restore(io, seen, options.from);
  if (seen.state === "diverged" && interrupted(seen)) return complete(io, seen);
  if (seen.state === "consistent") {
    io.write("Nothing to recover.\n");
    return 0;
  }
  if (seen.state === "broken") {
    io.write("A new reference cannot be set over a broken chain. Restore a copy with --from <file>, or start a new data directory.\n");
    return 2;
  }

  io.write(
    [
      "No copy was provided, so it cannot be determined whether this history is the legitimate one.",
      "If you have a backup that matches the witness, cancel and use: recover --from <file>",
      "Setting a new reference KEEPS this history but does not certify it: every existing entry",
      "will be reported as not accredited, and this incident stays recorded in the chain.",
      "",
    ].join("\n")
  );
  if (!(await confirm(io, "new-reference"))) return cancelled(io);
  return underLock(seen, () => {
    const dir = preserve(seen, "new-reference");
    return finish(io, appendBoundaryUnderWitnessLock(record(seen, "new-reference"), true), dir);
  });
}

/**
 * A recovery whose record was committed but whose witness write never happened:
 * the last entry is the record and the witness still holds what the record says
 * it held before. A restore must also sit directly on the witnessed entry.
 */
function interrupted(a: Assessment): boolean {
  const last = a.rows.at(-1);
  const record = last ? parseBoundary(last.content) : null;
  if (!record || record.previousWitness !== a.witness) return false;
  if (record.kind === "restored") return last!.prev_hash === a.witness;
  return record.kind === "new-reference";
}

async function complete(io: RecoveryIo, seen: Assessment): Promise<number> {
  const record = parseBoundary(seen.rows.at(-1)!.content)!;
  io.write(
    `A "${safe(record.kind)}" recovery was recorded on ${safe(record.atLocal)} but the witness was never updated.\n` +
      "Completing it updates the witness only; it accredits nothing the record does not.\n"
  );
  if (!(await confirm(io, "complete"))) return cancelled(io);
  return underLock(seen, () => {
    const dir = preserve(seen, "complete");
    const logged = noteRecovery([...record.priorRecoveries, seen.head!]);
    const witnessed = logged && witnessRecoveryUnderWitnessLock(seen.head!);
    return finish(io, { entryHash: seen.head!, witnessed, logged }, dir);
  });
}

async function restore(io: RecoveryIo, seen: Assessment, from: string): Promise<number> {
  if (seen.state === "consistent") {
    io.write("The current history already matches the witness; nothing to restore.\n");
    return 1;
  }
  let rows: readonly ChainRow[];
  let intact: boolean;
  let source: Database.Database | null = null;
  try {
    source = new Database(path.resolve(from), { readonly: true, fileMustExist: true });
    ({ rows, intact } = readChain(source));
  } catch (error) {
    io.write(`Cannot read ${safe(from)}: ${safe(error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  } finally {
    source?.close();
  }
  const head = rows.length ? rows[rows.length - 1]!.entry_hash : null;
  if (!intact || head === null || head !== seen.witness) {
    io.write("Nothing was changed: that copy does not verify against the current witness.\n");
    return 2;
  }
  const kept = new Set(rows.map((r) => r.entry_hash));
  const setAside = seen.rows.filter((r) => !kept.has(r.entry_hash)).length;
  io.write(
    [
      `The copy has ${rows.length} entries and matches the witness.`,
      `Entries of the current history that will be set aside (preserved, not restored): ${setAside}`,
      ...(setAside
        ? ["WARNING: a witness can be stale. If those entries are legitimate, cancel and set a new reference instead."]
        : []),
      "",
    ].join("\n")
  );
  if (!(await confirm(io, "restore"))) return cancelled(io);
  return underLock(seen, () => {
    const dir = preserve(seen, "restore");
    const after = { ...seen, rows, head };
    return finish(io, appendBoundaryUnderWitnessLock(record(after, "restored", seen.rows.length), true, rows), dir);
  });
}

async function leaveProtection(io: RecoveryIo, seen: Assessment): Promise<number> {
  if (seen.state === "broken") {
    io.write("Nothing was changed: the stored hash chain does not verify.\n");
    return 2;
  }
  io.write(
    [
      "Continuing without a witness means restoring an older copy of this memory can no longer be detected.",
      "The existing witness is left untouched. Writes will need VMCP_SKIP_STATE_ROOT=true.",
      "",
    ].join("\n")
  );
  if (!(await confirm(io, "unwitnessed"))) return cancelled(io);
  return underLock(seen, () => {
    const dir = preserve(seen, "unwitnessed");
    return finish(io, appendBoundaryUnderWitnessLock(record(seen, "unwitnessed"), false), dir);
  });
}

function cancelled(io: RecoveryIo): number {
  io.write("Cancelled. Nothing was changed.\n");
  return 1;
}

function finish(io: RecoveryIo, result: { entryHash: string; witnessed: boolean; logged: boolean }, dir: string): number {
  io.write(`Previous state preserved in: ${safe(dir)}\nRecovery recorded as entry ${safe(result.entryHash)}\n`);
  if (!result.witnessed) {
    io.write("The record was written but the witness could NOT be updated. Run recover again.\n");
    return 2;
  }
  if (!result.logged) {
    io.write("Warning: the recovery could not be noted in the keychain; it is recorded only in the chain.\n");
  }
  return 0;
}

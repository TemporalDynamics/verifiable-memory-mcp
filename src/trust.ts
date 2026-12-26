/**
 * Trust periods. A recovery is recorded as an ordinary entry of the hash chain,
 * so it is covered by every later hash and by the witness, and no historical
 * hash is ever recomputed. The reserved prefix cannot be written through the
 * MCP tools.
 */
export const BOUNDARY_PREFIX = "vmcp:trust-boundary:v1\n";

/**
 * new-reference: continuity with the past could not be accredited.
 * unwitnessed:   the operator chose to continue without a witness.
 * restored:      a copy matching the witness was put back; no new period.
 */
export type BoundaryKind = "new-reference" | "unwitnessed" | "restored";

export interface BoundaryRecord {
  readonly kind: BoundaryKind;
  readonly at: string;
  readonly atLocal: string;
  readonly reason: string;
  readonly previousHead: string | null;
  readonly previousWitness: string | null;
  /** Entries of the previous chain that the previous witness pointed at, if it pointed at any. */
  readonly previousWitnessPosition: number | null;
  readonly previousEntryCount: number;
  /** Boundary entry hashes of every earlier recovery known at the time. */
  readonly priorRecoveries: readonly string[];
}

export function parseBoundary(content: string): BoundaryRecord | null {
  if (!content.startsWith(BOUNDARY_PREFIX)) return null;
  try {
    const value = JSON.parse(content.slice(BOUNDARY_PREFIX.length)) as BoundaryRecord;
    return ["new-reference", "unwitnessed", "restored"].includes(value?.kind) ? value : null;
  } catch {
    return null;
  }
}

export interface Continuity {
  /** "continuous": no recovery ever broke the history. */
  readonly status: "continuous" | "not_accredited_before_recovery" | "recovery_records_missing";
  /** Entries with sequence lower than this were never accredited by the current witness line. */
  readonly accreditedFromSequence: number;
  readonly boundaries: ReadonlyArray<{ sequence: number; kind: BoundaryKind; at: string; reason: string }>;
  /** Recoveries the keychain remembers that this history no longer contains. */
  readonly missingRecoveryRecords: readonly string[];
}

/** Returns null for the ordinary case (no recovery anywhere), so existing responses keep their shape. */
export function continuityOf(
  entries: ReadonlyArray<{ content: string; entryHash: string }>,
  knownRecoveries: readonly string[]
): Continuity | null {
  const boundaries: Array<Continuity["boundaries"][number]> = [];
  const present = new Set<string>();
  const referenced = new Set<string>(knownRecoveries);
  let accreditedFromSequence = 0;
  let unwitnessed = false;
  entries.forEach((entry, sequence) => {
    present.add(entry.entryHash);
    const record = parseBoundary(entry.content);
    if (!record) return;
    boundaries.push({ sequence, kind: record.kind, at: record.at, reason: record.reason });
    for (const hash of record.priorRecoveries ?? []) referenced.add(hash);
    if (record.kind !== "restored") {
      accreditedFromSequence = sequence;
      unwitnessed = record.kind === "unwitnessed";
    }
  });
  // Nothing written since an unwitnessed boundary was ever attested.
  if (unwitnessed) accreditedFromSequence = entries.length;
  const missingRecoveryRecords = [...referenced].filter((hash) => !present.has(hash));
  if (boundaries.length === 0 && missingRecoveryRecords.length === 0) return null;
  return {
    status: missingRecoveryRecords.length
      ? "recovery_records_missing"
      : accreditedFromSequence > 0 || boundaries.some((b) => b.kind !== "restored")
        ? "not_accredited_before_recovery"
        : "continuous",
    accreditedFromSequence,
    boundaries,
    missingRecoveryRecords,
  };
}

/** Three separate properties; none of them alone means "verified". */
export interface Assurance {
  readonly internalIntegrity: "intact" | "broken";
  readonly witnessContinuity: "matches" | "mismatch" | "missing" | "unavailable" | "skipped" | "empty";
  readonly historicalContinuity: "no_unaccredited_period" | "contains_unaccredited_period" | "recovery_records_missing";
}

export function historicalContinuityOf(continuity: Continuity): Assurance["historicalContinuity"] {
  if (continuity.status === "recovery_records_missing") return "recovery_records_missing";
  return continuity.status === "continuous" ? "no_unaccredited_period" : "contains_unaccredited_period";
}

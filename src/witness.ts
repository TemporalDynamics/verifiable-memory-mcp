/**
 * Access to the State Root witness kept in the OS keychain.
 *
 * The stored item format is the one @napi-rs/keyring has always used, so
 * existing witnesses are read unchanged.
 *
 * Why Entry is not used directly on Linux/FreeBSD:
 *  - Creating an Entry silently falls back to the kernel keyutils store when the
 *    Secret Service cannot be opened.
 *  - Entry.getPassword() maps every error to null ("no witness").
 *  - Each Entry opens its own D-Bus connection and encrypted session, so handles
 *    are reused; a new one is made only after a failure.
 *  - Secret Service calls fail now and then (observed with oo7-daemon 0.7.0
 *    beta: "Failed to decrypt secret"), so every operation is retried.
 *  - Updating an existing item in place is not persisted by some daemons (also
 *    observed with oo7). Deleting and recreating the item is persisted.
 *
 * Because replacing an item means deleting it first, the new value is always
 * stored in a second "pending-" item beforehand. An interruption or a failure at
 * any point therefore leaves the old value, the new one, or both; never neither.
 *
 * Reads go through findCredentials(), which talks to the Secret Service only and
 * throws when it cannot. Writes are confirmed by reading them back the same way.
 * On macOS, reads use Entry.getSecret() with strict UTF-8 decoding (so invalid
 * bytes do not look like "missing") and confirm null reads via a metadata-only
 * /usr/bin/security lookup (never -w, never reading secrets) so locked or denied
 * keychains fail closed as WitnessUnavailableError. Windows keeps the previous
 * behaviour.
 */
import { execFileSync } from "node:child_process";
import { Entry, findCredentials } from "@napi-rs/keyring";

const SECRET_SERVICE_ONLY = process.platform === "linux" || process.platform === "freebsd";
const MACOS = process.platform === "darwin";
const MACOS_NOT_FOUND_PREFIX = "security: SecKeychainSearchCopyNext:";
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
const ATTEMPTS = 6;
const handles = new Map<string, Entry>();

export class WitnessUnavailableError extends Error {
  constructor(detail: string) {
    super(`State Root witness unavailable: ${detail}`);
    this.name = "WitnessUnavailableError";
  }
}

export type MacOsSecurityProbe = (args: readonly string[]) => void;

function runMacOsSecurity(args: readonly string[]): void {
  execFileSync("/usr/bin/security", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
    timeout: 5_000,
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
}

function isNativeKeyring(): boolean {
  return Function.prototype.toString.call(Entry).includes("[native code]");
}

/**
 * Metadata-only existence check on macOS (never passes -w, never reads secrets,
 * never prompts). Returns normally only when macOS explicitly reports item not
 * found; throws WitnessUnavailableError if the item exists (meaning getSecret()
 * failed to read it) or the keychain could not be queried.
 */
export function confirmMacOsItemAbsent(
  service: string,
  account: string,
  probe: MacOsSecurityProbe = runMacOsSecurity
): void {
  try {
    probe(["find-generic-password", "-s", service, "-a", account]);
  } catch (error) {
    const status =
      error && typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : null;
    const stderr =
      error && typeof error === "object" && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "") : "";
    const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
    if (status === 44 && lines.length === 1 && lines[0]!.startsWith(MACOS_NOT_FOUND_PREFIX)) return;
    const detail = stderr.trim().split("\n")[0] || describe(error);
    throw new WitnessUnavailableError(`macOS keychain lookup failed (${detail})`);
  }
  throw new WitnessUnavailableError("keychain item exists but could not be read");
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WitnessEntry {
  constructor(private readonly service: string, private readonly account: string) {}

  /** Returns null only when the keychain answered and holds no witness; throws otherwise. */
  getPassword(): string | null {
    if (SECRET_SERVICE_ONLY) return this.read(this.account);
    if (MACOS) return this.readMacOs();
    return new Entry(this.service, this.account).getPassword();
  }

  private readMacOs(): string | null {
    let entry: Entry;
    try {
      entry = new Entry(this.service, this.account);
    } catch (error) {
      throw new WitnessUnavailableError(describe(error));
    }
    if (typeof entry.getSecret === "function") {
      let raw: number[] | null;
      try {
        raw = entry.getSecret();
      } catch (error) {
        throw new WitnessUnavailableError(describe(error));
      }
      if (raw !== null) {
        try {
          return UTF8_STRICT.decode(new Uint8Array(raw));
        } catch {
          throw new WitnessUnavailableError("keychain item is not valid UTF-8");
        }
      }
    } else {
      let value: string | null;
      try {
        value = entry.getPassword();
      } catch (error) {
        throw new WitnessUnavailableError(describe(error));
      }
      if (value !== null) return value;
    }
    if (isNativeKeyring()) {
      confirmMacOsItemAbsent(this.service, this.account);
    }
    return null;
  }

  /** The value of an update that may not have reached the witness itself. */
  getPending(): string | null {
    return SECRET_SERVICE_ONLY ? this.read(this.pendingAccount()) : null;
  }

  /**
   * The witness to compare with a history. A witness that is present always
   * wins, so a history committed without reaching it still reads as a mismatch.
   * If the item is absent (an update stopped between delete and create) the
   * pending value stands in for it, whether or not it matches the history: an
   * emptied or older database must not look new or merely unwitnessed.
   */
  resolve(): string | null {
    return this.getPassword() ?? this.getPending();
  }

  /** Throws unless the value can be read back from the same keychain. */
  setPassword(value: string): void {
    if (!SECRET_SERVICE_ONLY) {
      new Entry(this.service, this.account).setPassword(value);
      return;
    }
    // An update that stopped between delete and create left the pending item as the only
    // record. Put the witness back before the pending item is replaced.
    if (this.read(this.account) === null) {
      const carried = this.read(this.pendingAccount());
      if (carried !== null) this.replace(this.account, carried);
    }
    // The order is the guarantee: the old item is deleted only once this is stored.
    this.replace(this.pendingAccount(), value);
    this.replace(this.account, value);
    try {
      this.remove(this.pendingAccount());
    } catch {
      // A leftover pending item equals the witness and changes nothing.
    }
  }

  /**
   * Proves a witness can be stored before the very first entry is written, using a
   * throwaway item. Without it a locked keychain looks like a fresh install.
   */
  assertWritable(): void {
    if (!SECRET_SERVICE_ONLY) return;
    const probe = `probe-${this.account}-${process.pid}`;
    this.replace(probe, "probe");
    this.remove(probe);
  }

  private pendingAccount(): string {
    return `pending-${this.account}`;
  }

  private read(account: string): string | null {
    let failure: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const values = findCredentials(this.service)
          .filter((c) => c.account === account)
          .map((c) => c.password);
        if (values.length === 0) return null;
        if (new Set(values).size > 1) {
          failure = new Error("more than one keychain item matches this witness");
          break;
        }
        return values[0]!;
      } catch (error) {
        failure = error;
        pause(10 * attempt);
      }
    }
    throw new WitnessUnavailableError(describe(failure));
  }

  private handle(account: string): Entry {
    const key = `${this.service}\0${account}`;
    let entry = handles.get(key);
    if (!entry) handles.set(key, (entry = new Entry(this.service, account)));
    return entry;
  }

  private drop(account: string): void {
    handles.delete(`${this.service}\0${account}`);
  }

  private replace(account: string, value: string): void {
    let failure: unknown = new Error("the write could not be confirmed (keychain locked or replaced?)");
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        // Throws before a handle can be opened on a fallback store.
        const current = this.read(account);
        if (current === value) return;
        const entry = this.handle(account);
        // Recreate instead of updating in place (see the module comment).
        if (current !== null) entry.deletePassword();
        entry.setPassword(value);
        if (this.read(account) === value) return;
        // It landed somewhere else: undo it through the same handle.
        entry.deletePassword();
      } catch (error) {
        failure = error;
      }
      this.drop(account);
      pause(10 * attempt);
    }
    throw new WitnessUnavailableError(describe(failure));
  }

  private remove(account: string): void {
    if (this.read(account) === null) return;
    this.handle(account).deletePassword();
    this.drop(account);
  }
}

/**
 * Hashes remembered in a keychain list, including an update still pending.
 * `complete` is false if either item cannot be read or does not hold a list of
 * hashes: what was found is still returned, but it may not be all of it.
 */
export function readHashList(entry: WitnessEntry): { hashes: string[]; complete: boolean } {
  const found = new Set<string>();
  let complete = true;
  for (const read of [() => entry.getPassword(), () => entry.getPending()]) {
    try {
      const value: unknown = JSON.parse(read() ?? "[]");
      if (!Array.isArray(value)) throw new Error("not a list");
      for (const v of value) {
        if (typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) found.add(v);
        else complete = false;
      }
    } catch {
      complete = false;
    }
  }
  return { hashes: [...found], complete };
}

/**
 * macOS Keychain error distinction:
 *  - @napi-rs/keyring's Entry.getPassword() turns non-UTF-8 bytes (BadEncoding)
 *    into null, which rev3 treated as "no recovery-log" and reported a restored
 *    pre-recovery memory as verified. rev4 reads raw bytes via Entry.getSecret()
 *    with strict UTF-8 decoding and fails closed (witness_unavailable).
 *  - When native getSecret() returns null, confirmMacOsItemAbsent() distinguishes
 *    confirmed errSecItemNotFound from an existing unreadable item (locked/ACL)
 *    or an inaccessible keychain (securityd/sandbox denial).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const store = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    constructor(private service: string, private account: string) {}
    private key() { return `${this.service}:${this.account}`; }
    // Faithfully mirrors @napi-rs/keyring's real macOS Entry.getPassword():
    // returns null when stored bytes are not valid UTF-8 (Error::BadEncoding).
    getPassword() {
      const raw = store.get(this.key());
      if (!raw) return null;
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(raw);
      } catch {
        return null;
      }
    }
    getSecret() {
      const raw = store.get(this.key());
      return raw ? Array.from(raw) : null;
    }
    setPassword(v: string) {
      store.set(this.key(), new TextEncoder().encode(v));
    }
    setSecret(bytes: Uint8Array) {
      store.set(this.key(), new Uint8Array(bytes));
    }
    deletePassword() {
      return store.delete(this.key());
    }
  },
  findCredentials: (service: string) => {
    const out: Array<{ account: string; password: string }> = [];
    for (const [k, raw] of store) {
      if (!k.startsWith(`${service}:`)) continue;
      const password = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      out.push({ account: k.slice(service.length + 1), password });
    }
    return out;
  },
}));

let dir: string;
const dbFile = () => join(dir, "memory.db");

beforeEach(() => {
  store.clear();
  dir = mkdtempSync(join(tmpdir(), "vmcp-macos-kc-"));
  process.env.VMCP_DATA_DIR = dir;
  delete process.env.VMCP_SKIP_STATE_ROOT;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VMCP_DATA_DIR;
});

async function load() {
  vi.resetModules();
  const db = await import("../src/db.js");
  const { recover } = await import("../src/recovery.js");
  const { remember } = await import("../src/tools/remember.js");
  const { verify } = await import("../src/tools/verify.js");
  const { inspectMemoryStateReadOnly } = await import("../src/env/scan.js");
  const { confirmMacOsItemAbsent, WitnessUnavailableError } = await import("../src/witness.js");
  return {
    db,
    recover,
    confirmMacOsItemAbsent,
    WitnessUnavailableError,
    write: (content: string) => JSON.parse((remember({ content }).content[0] as { text: string }).text),
    check: (id: string) => JSON.parse((verify({ id }).content[0] as { text: string }).text),
    snapshot: () => db.readVerifiedSnapshot() as any,
    audit: () => inspectMemoryStateReadOnly(dir) as any,
  };
}

describe("macOS Keychain non-UTF-8 recovery-log fails closed (fails on rev3, passes on rev4)", () => {
  it.runIf(process.platform === "darwin")(
    "non-UTF-8 bytes in recovery-log never hide a recovery across snapshot, verify, audit, remember, and recover",
    async () => {
      let m = await load();
      const first = m.write("one");
      const id = first.id as string;
      const d = new Database(dbFile());
      d.prepare("VACUUM INTO ?").run(join(dir, "before.db"));
      d.close();

      const op = (answer: string) => ({ isTTY: true, write: () => {}, prompt: async () => answer });
      expect(await m.recover(op("unwitnessed"), { unwitnessed: true })).toBe(0);

      // Restore pre-recovery copy whose head still matches state-root.
      m.db.getDb().close();
      for (const suffix of ["-wal", "-shm"]) rmSync(dbFile() + suffix, { force: true });
      copyFileSync(join(dir, "before.db"), dbFile());

      // Corrupt recovery-log with non-UTF-8 bytes (BadEncoding).
      const logKey = [...store.keys()].find((k) => k.includes(":recovery-log-"))!;
      const badBytes = new Uint8Array([0xff, 0xfe, 0xfd, 0x80]);
      store.set(logKey, badBytes);

      m = await load();
      expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_unavailable" });
      expect(m.check(id)).toMatchObject({ verificationStatus: "verification_incomplete", valid: false });
      expect(m.audit()).toMatchObject({ status: "unwitnessed", witnessStatus: "unavailable" });
      expect(m.write("two")).toMatchObject({ status: "refused", integrityStatus: "witness_unavailable" });
      expect(await m.recover(op("new-reference"))).toBe(2);
      // Even recover --unwitnessed must not overwrite the unreadable recovery-log.
      await m.recover(op("unwitnessed"), { unwitnessed: true });
      expect(Array.from(store.get(logKey)!)).toEqual(Array.from(badBytes));
    }
  );
});

describe("confirmMacOsItemAbsent metadata-only disambiguation", () => {
  it("accepts confirmed errSecItemNotFound (exit 44 + single SecKeychainSearchCopyNext line)", async () => {
    const { confirmMacOsItemAbsent } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        const err = Object.assign(new Error("not found"), {
          status: 44,
          stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
        });
        throw err;
      })
    ).not.toThrow();
  });

  it("accepts errSecItemNotFound message in another language (exit 44 + single SecKeychainSearchCopyNext line)", async () => {
    const { confirmMacOsItemAbsent } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        const err = Object.assign(new Error("not found"), {
          status: 44,
          stderr: "security: SecKeychainSearchCopyNext: No se encontró el elemento especificado en el llavero.\n",
        });
        throw err;
      })
    ).not.toThrow();
  });

  it("throws WitnessUnavailableError when item exists in keychain (exit 0 after null getSecret)", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    expect(() => confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {})).toThrow(
      WitnessUnavailableError
    );
  });

  it("throws WitnessUnavailableError on securityd/sandbox access denial (exit 44 with two lines)", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        const err = Object.assign(new Error("denied"), {
          status: 44,
          stderr:
            "security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n" +
            "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
        });
        throw err;
      })
    ).toThrow(WitnessUnavailableError);
  });

  it("throws WitnessUnavailableError when another Security function fails (exit 44, single line)", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        const err = Object.assign(new Error("other function"), {
          status: 44,
          stderr: "security: SecKeychainCopyDefault: A default keychain could not be found.\n",
        });
        throw err;
      })
    ).toThrow(WitnessUnavailableError);
  });

  it("throws WitnessUnavailableError on another exit code even with SecKeychainSearchCopyNext line", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        const err = Object.assign(new Error("wrong exit"), {
          status: 36,
          stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
        });
        throw err;
      })
    ).toThrow(WitnessUnavailableError);
  });

  it("throws WitnessUnavailableError on empty stderr with exit 44", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    for (const stderr of ["", "   \n"]) {
      expect(() =>
        confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
          const err = Object.assign(new Error("empty stderr"), { status: 44, stderr });
          throw err;
        })
      ).toThrow(WitnessUnavailableError);
    }
  });

  it("throws WitnessUnavailableError on timeout or unexpected error", async () => {
    const { confirmMacOsItemAbsent, WitnessUnavailableError } = await load();
    expect(() =>
      confirmMacOsItemAbsent("verifiable-memory-mcp", "recovery-log-abc", () => {
        throw new Error("ETIMEDOUT");
      })
    ).toThrow(WitnessUnavailableError);
  });

  it.runIf(process.platform === "darwin")(
    "executes real /usr/bin/security against an absent account on macOS",
    async () => {
      const { confirmMacOsItemAbsent } = await load();
      expect(() =>
        confirmMacOsItemAbsent("verifiable-memory-mcp", `vmcp-test-absent-${randomUUID()}`)
      ).not.toThrow();
    }
  );
});

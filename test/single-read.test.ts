/**
 * One keychain reading per verification. In a memory whose database was put back
 * to a state from before a recovery, only the keychain list of recoveries shows
 * it. Each keychain read of one verification is made to fail on its own: no
 * answer may then read as verified, and a recovery may not drop the earlier
 * recovery from the record it writes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

// On Linux/FreeBSD every read is a findCredentials() call, retried up to six times.
// On macOS every read is an Entry.getSecret() call (1 attempt); on Windows Entry.getPassword().
// `failAt` makes that one read fail for good: call number `failAt` and any retries behind it throw.
const isLinux = process.platform === "linux" || process.platform === "freebsd";
const retriesPerRead = isLinux ? 6 : 1;
const keychain = vi.hoisted(() => ({ store: new Map<string, string>(), count: 0, failAt: 0 }));

function countAndMaybeFail() {
  keychain.count++;
  if (keychain.failAt && keychain.count >= keychain.failAt && keychain.count < keychain.failAt + retriesPerRead) {
    throw new Error("read failed");
  }
}

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    constructor(private service: string, private account: string) {}
    private key() { return `${this.service}:${this.account}`; }
    getPassword() {
      if (!isLinux && process.platform !== "darwin") countAndMaybeFail();
      return keychain.store.get(this.key()) ?? null;
    }
    getSecret() {
      if (process.platform === "darwin") countAndMaybeFail();
      const val = keychain.store.get(this.key());
      return val === undefined ? null : Array.from(Buffer.from(val, "utf-8"));
    }
    setPassword(v: string) { keychain.store.set(this.key(), v); }
    deletePassword() { return keychain.store.delete(this.key()); }
  },
  findCredentials: (service: string) => {
    if (isLinux) countAndMaybeFail();
    return [...keychain.store]
      .filter(([k]) => k.startsWith(`${service}:`))
      .map(([k, password]) => ({ account: k.slice(service.length + 1), password }));
  },
}));

let dir: string;
const dbFile = () => join(dir, "memory.db");
const rows = () => {
  const d = new Database(dbFile(), { readonly: true });
  const r = d.prepare("SELECT entry_hash, content FROM entries ORDER BY rowid").all() as Array<{ entry_hash: string; content: string }>;
  d.close();
  return r;
};
const operator = () => ({ isTTY: true, write: () => {}, prompt: async () => "new-reference" });
const armRead = (failAt: number) => { keychain.count = 0; keychain.failAt = failAt; };

async function load() {
  vi.resetModules();
  const db = await import("../src/db.js");
  const { recover } = await import("../src/recovery.js");
  const { remember } = await import("../src/tools/remember.js");
  const { verify } = await import("../src/tools/verify.js");
  const { recall } = await import("../src/tools/recall.js");
  const { timeline } = await import("../src/tools/timeline.js");
  const { chainData } = await import("../src/tools/chain.js");
  const { inspectMemoryStateReadOnly } = await import("../src/env/scan.js");
  return {
    db,
    recover,
    write: (content: string) => JSON.parse((remember({ content }).content[0] as { text: string }).text),
    check: (id: string) => JSON.parse((verify({ id }).content[0] as { text: string }).text),
    recall: (query: string) => JSON.parse((recall({ query }).content[0] as { text: string }).text),
    timeline: () => JSON.parse((timeline({}).content[0] as { text: string }).text),
    chain: () => JSON.parse((chainData({}).content[0] as { text: string }).text),
    snapshot: () => db.readVerifiedSnapshot() as any,
    audit: () => inspectMemoryStateReadOnly(dir) as any,
  };
}

/**
 * Entry "one" is written, then a recovery is recorded, then the database goes
 * back to the copy from before the recovery. The witness matches that copy; only
 * the keychain list of recoveries shows what is missing.
 */
async function rolledBack(staleWitness = false) {
  fresh();
  let m = await load();
  const id = m.write("one").id as string;
  expect(id).toBeTruthy();
  const d = new Database(dbFile());
  d.prepare("VACUUM INTO ?").run(join(dir, "before.db"));
  d.close();
  m.write("two");
  const witnessKey = [...keychain.store.keys()].find((k) => k.includes(":state-root-"))!;
  keychain.store.delete(witnessKey);
  expect(await m.recover(operator())).toBe(0);
  const recovery = rows().at(-1)!.entry_hash;
  m.db.getDb().close();
  for (const suffix of ["-wal", "-shm"]) rmSync(dbFile() + suffix, { force: true });
  copyFileSync(join(dir, "before.db"), dbFile());
  // Matching the copy, or a value that names no entry (so the earlier recovery is not cited through the witness).
  keychain.store.set(witnessKey, staleWitness ? "a".repeat(64) : rows().at(-1)!.entry_hash);
  m = await load();
  return { m, id, recovery };
}

/** A new data directory and an empty keychain. */
function fresh() {
  if (dir) rmSync(dir, { recursive: true, force: true });
  keychain.store.clear();
  armRead(0);
  dir = mkdtempSync(join(tmpdir(), "vmcp-single-"));
  process.env.VMCP_DATA_DIR = dir;
  delete process.env.VMCP_SKIP_STATE_ROOT;
}
beforeEach(fresh);
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VMCP_DATA_DIR;
});

const operations = {
  read_verified_snapshot: { run: (m: Awaited<ReturnType<typeof load>>) => m.snapshot(), status: (r: any) => r.status },
  verify: { run: (m: Awaited<ReturnType<typeof load>>, id: string) => m.check(id), status: (r: any) => r.verificationStatus },
  // The audit says "verified" for a recovered history and adds historicalContinuity to qualify it.
  audit: {
    run: (m: Awaited<ReturnType<typeof load>>) => m.audit(),
    status: (r: any) => (r.status === "verified" && r.historicalContinuity ? `verified, ${r.historicalContinuity}` : r.status),
  },
} as const;

describe("one keychain reading per verification", () => {
  for (const [name, op] of Object.entries(operations)) {
    it(`${name}: reads each keychain item once`, async () => {
      const { m, id } = await rolledBack();
      armRead(0);
      expect(op.status(op.run(m, id))).not.toBe("verified");
      // The witness, the list of recoveries and its pending copy: one reading each.
      expect(keychain.count).toBeLessThanOrEqual(3);
    });

    it(`${name}: no read that fails on its own makes the answer verified`, async () => {
      const total = await (async () => {
        const { m, id } = await rolledBack();
        armRead(0);
        op.run(m, id);
        return keychain.count;
      })();
      expect(total).toBeGreaterThan(0);
      for (let n = 1; n <= total; n++) {
        const { m, id } = await rolledBack();
        armRead(n);
        const answer = op.run(m, id);
        armRead(0);
        expect(op.status(answer), `${name}: read ${n} of ${total} failed`).not.toBe("verified");
      }
    }, 60_000);
  }

  it("recover: no read that fails on its own drops the earlier recovery from the new record", async () => {
    const total = await (async () => {
      const { m, recovery } = await rolledBack(true);
      const before = rows().length;
      armRead(0);
      expect(await m.recover(operator())).toBe(0);
      // Without a failing read the new record does name the earlier recovery.
      expect(rows()).toHaveLength(before + 1);
      expect(rows().at(-1)!.content).toContain(recovery);
      return keychain.count;
    })();
    expect(total).toBeGreaterThan(0);
    for (let n = 1; n <= total; n++) {
      const { m, recovery } = await rolledBack(true);
      const before = rows().length;
      armRead(n);
      // It may end with a code or with an error (the keychain changed under it); what matters is
      // that any record it did write still names the earlier recovery.
      await m.recover(operator()).catch(() => -1);
      armRead(0);
      if (rows().length > before) expect(rows().at(-1)!.content, `read ${n} of ${total} failed`).toContain(recovery);
    }
  }, 120_000);

  it("recall, timeline, and chain emit distinct witnessWarning codes (mismatch, missing, unavailable) using the same single keychain reading", async () => {
    // 1. witness_mismatch
    const { m } = await rolledBack(true);
    for (const run of [() => m.recall("one"), () => m.timeline(), () => m.chain()]) {
      armRead(0);
      const ans = run();
      expect(ans.witnessWarning).toMatchObject({ code: "witness_mismatch" });
      expect(keychain.count).toBeLessThanOrEqual(3);
    }

    // 2. witness_missing
    const witnessKey = [...keychain.store.keys()].find((k) => k.includes(":state-root-"))!;
    keychain.store.delete(witnessKey);
    for (const run of [() => m.recall("one"), () => m.timeline(), () => m.chain()]) {
      armRead(0);
      const ans = run();
      expect(ans.witnessWarning).toMatchObject({ code: "witness_missing" });
      expect(keychain.count).toBeLessThanOrEqual(isLinux ? 4 : 3);
    }

    // 3. witness_unavailable (first keychain read fails)
    for (const run of [() => m.recall("one"), () => m.timeline(), () => m.chain()]) {
      armRead(1);
      const ans = run();
      armRead(0);
      expect(ans.witnessWarning).toMatchObject({ code: "witness_unavailable" });
      expect(keychain.count).toBeLessThanOrEqual(3 * retriesPerRead);
    }
  });
});

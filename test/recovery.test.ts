/**
 * Recovery and trust periods, with an in-memory keychain. A real Secret
 * Service is exercised separately by the lab scripts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const keychain = vi.hoisted(() => ({ store: new Map<string, string>(), down: false, failWrite: "", failCreate: "", failDelete: "" }));

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    constructor(private service: string, private account: string) {}
    private key() {
      if (keychain.down) throw new Error("keychain down");
      return `${this.service}:${this.account}`;
    }
    getPassword() { return keychain.store.get(this.key()) ?? null; }
    setPassword(v: string) {
      const key = this.key();
      // failWrite: the keychain takes no write for that witness, neither the item nor its pending copy.
      if (keychain.failWrite && (key.includes(`:${keychain.failWrite}-`) || key.includes(`:pending-${keychain.failWrite}-`))) {
        throw new Error("write lost");
      }
      // failCreate: only the item itself cannot be created again after being deleted.
      if (keychain.failCreate && key.includes(`:${keychain.failCreate}-`)) throw new Error("write lost");
      keychain.store.set(key, v);
    }
    deletePassword() {
      const key = this.key();
      if (keychain.failDelete && key.includes(`:${keychain.failDelete}-`)) throw new Error("interrupted");
      return keychain.store.delete(key);
    }
  },
  findCredentials: (service: string) => {
    if (keychain.down) throw new Error("keychain down");
    return [...keychain.store]
      .filter(([k]) => k.startsWith(`${service}:`))
      .map(([k, password]) => ({ account: k.slice(service.length + 1), password }));
  },
}));

let dir: string;

async function load() {
  vi.resetModules();
  const db = await import("../src/db.js");
  const { recover } = await import("../src/recovery.js");
  const { remember } = await import("../src/tools/remember.js");
  const { verify } = await import("../src/tools/verify.js");
  return {
    db,
    recover,
    write: (content: string) => JSON.parse((remember({ content }).content[0] as { text: string }).text),
    check: (id: string) => JSON.parse((verify({ id }).content[0] as { text: string }).text),
    snapshot: () => db.readVerifiedSnapshot() as any,
  };
}

function operator(answer: string, isTTY = true) {
  const seen: string[] = [];
  return { seen, io: { isTTY, write: (t: string) => void seen.push(t), prompt: async () => answer } };
}

const witnessKey = () => [...keychain.store.keys()].find((k) => k.includes(":state-root-"))!;
const dbFile = () => join(dir, "memory.db");
const rows = () => {
  const d = new Database(dbFile(), { readonly: true });
  const r = d.prepare("SELECT entry_hash, content FROM entries ORDER BY rowid").all() as Array<{ entry_hash: string; content: string }>;
  d.close();
  return r;
};
/** A consistent copy of the database, then put it back over the live file. */
const backup = (name: string) => {
  const d = new Database(dbFile());
  d.prepare("VACUUM INTO ?").run(join(dir, name));
  d.close();
};
const putBack = (name: string) => {
  for (const suffix of ["-wal", "-shm"]) rmSync(dbFile() + suffix, { force: true });
  copyFileSync(join(dir, name), dbFile());
};

beforeEach(() => {
  keychain.store.clear();
  keychain.down = false;
  keychain.failWrite = "";
  keychain.failCreate = "";
  keychain.failDelete = "";
  dir = mkdtempSync(join(tmpdir(), "vmcp-recovery-"));
  process.env.VMCP_DATA_DIR = dir;
  delete process.env.VMCP_SKIP_STATE_ROOT;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VMCP_DATA_DIR;
  delete process.env.VMCP_SKIP_STATE_ROOT;
});

describe("recover", () => {
  it("changes nothing without a terminal, without the typed word, or with the keychain down", async () => {
    const m = await load();
    m.write("one");
    keychain.store.delete(witnessKey());
    expect(await m.recover(operator("new-reference", false).io)).toBe(1);
    expect(await m.recover(operator("y").io)).toBe(1);
    keychain.down = true;
    expect(await m.recover(operator("new-reference").io)).toBe(2);
    expect(rows()).toHaveLength(1);
    expect(existsSync(join(dir, "recovery"))).toBe(false);
  });

  it("a new reference keeps history and hashes, preserves evidence and never accredits the past", async () => {
    let m = await load();
    const first = m.write("one");
    m.write("two");
    const before = rows().map((r) => r.entry_hash);
    keychain.store.set(witnessKey(), before[0]!); // stale witness

    expect(await m.recover(operator("new-reference").io)).toBe(0);
    expect(rows().slice(0, 2).map((r) => r.entry_hash)).toEqual(before);
    const [incident] = readdirSync(join(dir, "recovery"));
    expect(JSON.parse(readFileSync(join(dir, "recovery", incident!, "incident.json"), "utf-8"))).toMatchObject({
      witness: before[0],
      historyHead: before[1],
    });

    const after = m.write("three");
    m = await load();
    const snap = m.snapshot();
    expect(snap.continuity).toMatchObject({ status: "not_accredited_before_recovery", accreditedFromSequence: 2 });
    expect(snap.entries.map((e: any) => e.historicalContinuity ?? "ok")).toEqual(["not_accredited", "not_accredited", "ok", "ok"]);
    expect(m.check(first.id)).toMatchObject({ valid: false, verificationStatus: "verification_incomplete" });
    expect(m.check(after.id)).toMatchObject({ valid: true, verificationStatus: "verified" });
  });

  it("restoring a copy that matches the witness opens no new period but is recorded", async () => {
    let m = await load();
    m.write("one");
    backup("old.db");
    m.write("two");
    backup("good.db");
    m.db.getDb().close();
    putBack("old.db");
    m = await load();
    expect(await m.recover(operator("restore").io, { from: join(dir, "old.db") })).toBe(2);
    expect(await m.recover(operator("restore").io, { from: join(dir, "good.db") })).toBe(0);
    const snap = m.snapshot();
    expect(snap.chainLength).toBe(3);
    expect(snap.continuity).toMatchObject({ status: "continuous", accreditedFromSequence: 0 });
    expect(snap.continuity.boundaries.map((b: any) => b.kind)).toEqual(["restored"]);
  });

  it("a later recovery from a pre-recovery copy cannot hide the earlier incident", async () => {
    let m = await load();
    m.write("one");
    backup("before.db");
    m.write("two");
    keychain.store.delete(witnessKey());
    await m.recover(operator("new-reference").io);
    const firstRecord = rows().at(-1)!.entry_hash;

    m.db.getDb().close();
    putBack("before.db");
    m = await load();
    expect(m.write("x").status).toBe("refused");
    expect(await m.recover(operator("new-reference").io)).toBe(0);
    const snap = m.snapshot();
    expect(snap.continuity.status).toBe("recovery_records_missing");
    expect(snap.continuity.missingRecoveryRecords).toEqual([firstRecord]);
    expect(rows().at(-1)!.content).toContain(firstRecord);
  });

  it("MCP writes cannot forge a recovery record", async () => {
    const m = await load();
    const { BOUNDARY_PREFIX } = await import("../src/trust.js");
    expect(m.write(`${BOUNDARY_PREFIX}{"kind":"unwitnessed"}`)).toMatchObject({ integrityStatus: "invalid_content" });
    expect(m.db.insertEntryIfVerifiedHead({ expectedHead: null, content: `${BOUNDARY_PREFIX}{}` })).toMatchObject({
      integrityStatus: "invalid_content",
    });
  });

  it("SKIP does not move a protected memory to the unwitnessed regime without a recorded consent", async () => {
    let m = await load();
    m.write("one");
    const witness = keychain.store.get(witnessKey());
    process.env.VMCP_SKIP_STATE_ROOT = "true";
    keychain.down = true;
    expect(m.write("two")).toMatchObject({ status: "refused", integrityStatus: "witness_required" });

    expect(await m.recover(operator("unwitnessed").io, { unwitnessed: true })).toBe(0);
    expect(m.write("two")).toMatchObject({ status: "remembered", witness: "skipped" });

    keychain.down = false;
    delete process.env.VMCP_SKIP_STATE_ROOT;
    expect(keychain.store.get(witnessKey())).toBe(witness); // never replaced
    m = await load();
    expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_mismatch" });
  });

  it("SKIP keeps working for a memory that was never protected", async () => {
    process.env.VMCP_SKIP_STATE_ROOT = "true";
    keychain.down = true;
    const m = await load();
    expect(m.write("one").status).toBe("remembered");
    expect(m.write("two").status).toBe("remembered");
  });

  it("refuses a new reference over a broken chain", async () => {
    const m = await load();
    m.write("one");
    const d = new Database(dbFile());
    d.prepare("UPDATE entries SET content = 'altered'").run();
    d.close();
    expect(await m.recover(operator("new-reference").io)).toBe(2);
    expect(rows()).toHaveLength(1);
  });
});

describe("every consumer of a recovered memory", () => {
  async function tools() {
    const m = await load();
    const { recall } = await import("../src/tools/recall.js");
    const { timeline } = await import("../src/tools/timeline.js");
    const { chainData } = await import("../src/tools/chain.js");
    const { exportEntries } = await import("../src/tools/export.js");
    const json = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0]!.text!);
    return {
      ...m,
      recall: () => json(recall({ query: "note" })),
      timeline: () => json(timeline({})),
      chain: () => json(chainData({})),
      export: (ids?: string[]) => json(exportEntries({ ids })),
    };
  }

  async function webVerifier() {
    const { webcrypto } = await import("node:crypto");
    const vm = await import("node:vm");
    (globalThis as any).crypto ??= webcrypto;
    const html = readFileSync(join(process.cwd(), "verifier", "index.html"), "utf-8");
    vm.runInThisContext(html.match(/<script id="vmcp-core">([\s\S]*?)<\/script>/)![1]!);
    return (bundle: unknown) =>
      (globalThis as any).VMCPVerifier.verifyBundle(new TextEncoder().encode(JSON.stringify(bundle)), null);
  }

  it("answers as before when there was never a recovery", async () => {
    const m = await tools();
    m.write("note one");
    for (const answer of [m.recall(), m.timeline(), m.chain(), m.export(), m.snapshot()]) {
      expect(answer).not.toHaveProperty("assurance");
      expect(answer).not.toHaveProperty("continuity");
    }
    expect(m.export()).toMatchObject({ format: "verifiable-memory-bundle", version: "0.1" });
    expect(m.snapshot().status).toBe("verified");
    expect(await (await webVerifier())(m.export())).toMatchObject({ verdict: "green" });
  });

  it("separates internal integrity, witness continuity and historical continuity", async () => {
    let m = await tools();
    const old = m.write("note one");
    keychain.store.delete(witnessKey());
    await m.recover(operator("new-reference").io);
    const fresh = m.write("note two");
    m = await tools();
    const assurance = {
      internalIntegrity: "intact",
      witnessContinuity: "matches",
      historicalContinuity: "contains_unaccredited_period",
    };
    for (const answer of [m.recall(), m.timeline(), m.chain()]) {
      expect(answer.assurance).toEqual(assurance);
      expect(answer.entries.find((e: any) => e.id === old.id).historicalContinuity).toBe("not_accredited");
      expect(answer.entries.find((e: any) => e.id === fresh.id)).not.toHaveProperty("historicalContinuity");
    }
    expect(m.chain().validScope).toBe("internal_integrity_only");
    expect(m.snapshot()).toMatchObject({ ok: true, status: "partially_verified", assurance });
    expect(m.check(fresh.id).summary).toContain("not accredited");

    const bundle = m.export();
    expect(bundle).toMatchObject({ format: "verifiable-memory-recovered-bundle", assurance });
    const verifyBundle = await webVerifier();
    expect(await verifyBundle(bundle)).toMatchObject({
      verdict: "partial",
      chainConsistent: true,
      historicalContinuity: "contains_unaccredited_period",
    });
    // A subset without the recovery entry still carries the warning.
    expect(await verifyBundle(m.export([old.id]))).toMatchObject({ verdict: "partial" });
    // What 0.3.0 exports: the legacy format, recognised by the recovery entry itself.
    expect(await verifyBundle({ ...bundle, format: "verifiable-memory-bundle", assurance: undefined })).toMatchObject({
      verdict: "partial",
    });
    // A declaration cannot raise what the entries show.
    expect(
      await verifyBundle({ ...bundle, assurance: { historicalContinuity: "no_unaccredited_period" } })
    ).toMatchObject({ verdict: "partial" });
  });

  it("does not present entries written without a witness as accredited", async () => {
    let m = await tools();
    m.write("note one");
    await m.recover(operator("unwitnessed").io, { unwitnessed: true });
    process.env.VMCP_SKIP_STATE_ROOT = "true";
    m.write("note two");
    const answer = m.timeline();
    expect(answer.assurance.witnessContinuity).toBe("skipped");
    expect(answer.entries.every((e: any) => e.historicalContinuity === "not_accredited")).toBe(true);
  });
});

describe("interrupted recovery", () => {
  it("record written, witness not: stays recognisable and can be completed", async () => {
    let m = await load();
    m.write("one");
    keychain.store.delete(witnessKey());
    keychain.failWrite = "state-root";
    expect(await m.recover(operator("new-reference").io)).toBe(2);
    keychain.failWrite = "";
    m = await load();
    expect(rows()).toHaveLength(2);
    expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_missing" });
    expect(m.write("x").status).toBe("refused");
    expect(await m.recover(operator("complete").io)).toBe(0);
    expect(rows()).toHaveLength(2);
    expect(m.snapshot().status).toBe("partially_verified");
  });

  it("a restore and its record are one transaction, and completing it keeps the history accredited", async () => {
    let m = await load();
    m.write("one");
    backup("good.db");
    m.write("two");
    keychain.store.set(witnessKey(), rows()[0]!.entry_hash);
    // Linux/FreeBSD recreate the witness (delete then set); macOS/Windows update in place.
    const linuxRecreate = process.platform === "linux" || process.platform === "freebsd";
    if (linuxRecreate) keychain.failDelete = "state-root";
    else keychain.failWrite = "state-root";
    expect(await m.recover(operator("restore").io, { from: join(dir, "good.db") })).toBe(2);
    keychain.failDelete = "";
    keychain.failWrite = "";
    expect(rows()).toHaveLength(2);
    expect(rows()[1]!.content).toContain('"restored"');
    m = await load();
    expect(await m.recover(operator("complete").io)).toBe(0);
    expect(m.snapshot()).toMatchObject({ status: "verified", continuity: { status: "continuous" } });
  });

  it.runIf(process.platform === "linux" || process.platform === "freebsd")(
    "interrupted between removing and writing the witness: the pending copy still vouches for the head",
    async () => {
    let m = await load();
    m.write("one");
    backup("good.db");
    m.write("two");
    keychain.store.set(witnessKey(), rows()[0]!.entry_hash);
    keychain.failCreate = "state-root";
    expect(await m.recover(operator("restore").io, { from: join(dir, "good.db") })).toBe(2);
    keychain.failCreate = "";
    m = await load();
    expect(rows()[1]!.content).toContain('"restored"');
    expect(m.snapshot()).toMatchObject({ status: "verified", continuity: { status: "continuous" } });
    expect(m.write("three").status).toBe("remembered");
  });

  it("changes nothing when the keychain cannot note the recovery", async () => {
    const m = await load();
    m.write("one");
    keychain.store.delete(witnessKey());
    keychain.failWrite = "recovery-log";
    await expect(m.recover(operator("new-reference").io)).rejects.toThrow("nothing was changed");
    expect(rows()).toHaveLength(1);
  });

  it("a remembered record that never reached the database is reported, not forgotten", async () => {
    const m = await load();
    m.write("one");
    keychain.store.set(
      witnessKey().replace("state-root", "recovery-log"),
      JSON.stringify(["a".repeat(64)])
    );
    expect(m.snapshot()).toMatchObject({
      status: "partially_verified",
      assurance: { historicalContinuity: "recovery_records_missing" },
    });
  });
});

describe("scope: env-snapshots.db", () => {
  it("recover neither reads nor changes it, and an interrupted snapshot is not reported as verified", async () => {
    const m = await load();
    const store = await import("../src/env/store.js");
    const { ENV_SNAPSHOT_SCHEMA } = await import("../src/env/types.js");
    const payload = {
      schema: ENV_SNAPSHOT_SCHEMA,
      capturedAt: new Date().toISOString(),
      projectId: "p",
      projectName: "p",
      scopeMode: "project_only",
    } as any;
    keychain.failWrite = "env-snapshot-root";
    expect(store.appendVerifiedSnapshot(dir, payload)).toMatchObject({ status: "committed_but_witness_unconfirmed" });
    keychain.failWrite = "";
    const before = readFileSync(join(dir, "env-snapshots.db"));
    expect(store.inspectSnapshotLedgerReadOnly(dir).status).toBe("unwitnessed");

    m.write("one");
    keychain.store.delete(witnessKey());
    expect(await m.recover(operator("new-reference").io)).toBe(0);
    expect(readFileSync(join(dir, "env-snapshots.db")).equals(before)).toBe(true);
    expect(store.inspectSnapshotLedgerReadOnly(dir).status).toBe("unwitnessed");
  });
});

describe.runIf(process.platform === "linux" || process.platform === "freebsd")("replacing a witness", () => {
  const pendingKeys = () => [...keychain.store.keys()].filter((k) => k.includes(":pending-"));

  it("a write leaves no pending item behind", async () => {
    const m = await load();
    m.write("one");
    m.write("two");
    expect(pendingKeys()).toEqual([]);
  });

  it("delete succeeds and create keeps failing: the history still verifies and the next write heals it", async () => {
    let m = await load();
    m.write("one");
    keychain.failCreate = "state-root";
    m.write("two");
    keychain.failCreate = "";
    m = await load();
    expect(m.snapshot().status).toBe("verified");
    expect(m.write("three").status).toBe("remembered");
    expect(witnessKey()).toBeDefined();
    expect(pendingKeys()).toEqual([]);
  });

  it("a pending copy does not vouch for a restored older history", async () => {
    let m = await load();
    m.write("one");
    backup("old.db");
    keychain.failCreate = "state-root";
    m.write("two");
    keychain.failCreate = "";
    m.db.getDb().close();
    putBack("old.db");
    m = await load();
    expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_mismatch" });
  });

  it("an earlier recovery stays remembered when the keychain list cannot be recreated", async () => {
    let m = await load();
    m.write("one");
    backup("before.db");
    keychain.store.delete(witnessKey());
    expect(await m.recover(operator("new-reference").io)).toBe(0);
    const first = rows().at(-1)!.entry_hash;
    keychain.store.delete(witnessKey());
    keychain.failCreate = "recovery-log";
    await m.recover(operator("new-reference").io);
    keychain.failCreate = "";
    m.db.getDb().close();
    putBack("before.db");
    keychain.store.delete(witnessKey());
    m = await load();
    expect(await m.recover(operator("new-reference").io)).toBe(0);
    m = await load();
    expect(m.snapshot().continuity!.missingRecoveryRecords).toContain(first);
  });
});

describe("after an update stopped between delete and create", () => {
  /** Two entries; the witness item is gone and only its pending copy remains. */
  async function interrupted() {
    let m = await load();
    m.write("one");
    backup("old.db");
    keychain.failCreate = "state-root";
    m.write("two");
    keychain.failCreate = "";
    backup("good.db");
    expect(witnessKey()).toBeUndefined();
    return m;
  }
  const emptyMemory = (m: Awaited<ReturnType<typeof load>>) => {
    m.db.getDb().close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(dbFile() + suffix, { force: true });
    return load();
  };
  const refused = { ok: false, integrityStatus: "witness_unexpected_when_empty" };

  // Only Linux and FreeBSD keep a pending copy.
  const linux = it.runIf(process.platform === "linux" || process.platform === "freebsd");

  linux("an emptied memory is not verified and cannot be rewritten", async () => {
    let m = await emptyMemory(await interrupted());
    expect(m.snapshot()).toMatchObject(refused);
    expect(m.write("forged")).toMatchObject({ status: "refused" });
    expect(rows()).toHaveLength(0);
  });

  linux("a second failure does not lose the only record of the witness", async () => {
    let m = await interrupted();
    keychain.failWrite = "state-root";
    m.write("three");
    keychain.failWrite = "";
    m = await emptyMemory(m);
    expect(m.snapshot()).toMatchObject(refused);
  });

  linux("an older copy is a mismatch and the good copy can be restored", async () => {
    let m = await interrupted();
    m.db.getDb().close();
    putBack("old.db");
    m = await load();
    expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_mismatch" });
    expect(await m.recover(operator("restore").io, { from: join(dir, "good.db") })).toBe(0);
    expect(m.snapshot()).toMatchObject({ status: "verified" });
  });
});

describe("a damaged pending recovery list", () => {
  it.runIf(process.platform === "linux" || process.platform === "freebsd")("neither hides nor erases an earlier recovery", async () => {
    let m = await load();
    m.write("one");
    backup("before.db");
    expect(await m.recover(operator("unwitnessed").io, { unwitnessed: true })).toBe(0);
    const logKey = [...keychain.store.keys()].find((k) => k.includes(":recovery-log-"))!;
    const log = keychain.store.get(logKey)!;
    m.db.getDb().close();
    putBack("before.db");
    keychain.store.set(logKey.replace(":recovery-log-", ":pending-recovery-log-"), "{broken");
    m = await load();
    expect(m.snapshot()).toMatchObject({ status: "partially_verified", continuity: { status: "recovery_records_missing" } });
    await m.recover(operator("unwitnessed").io, { unwitnessed: true });
    expect(keychain.store.get(logKey)).toBe(log);
  });
});

describe("an unreadable recovery list", () => {
  const damaged = [
    ["invalid JSON", "{broken"],
    ["JSON that is not a list", "{}"],
    ["a list with something other than hashes", '["x",1]'],
  ] as const;

  for (const [name, value] of damaged) {
    // Without a pending copy, over a database from before the recovery, with a witness that matches it.
    it(`${name}: nothing is verified, written or overwritten`, async () => {
      let m = await load();
      m.write("one");
      backup("before.db");
      const id = (m.snapshot().entries[0] as { id: string }).id;
      expect(await m.recover(operator("unwitnessed").io, { unwitnessed: true })).toBe(0);
      const logKey = [...keychain.store.keys()].find((k) => k.includes(":recovery-log-"))!;
      expect([...keychain.store.keys()].some((k) => k.includes(":pending-recovery-log-"))).toBe(false);
      m.db.getDb().close();
      putBack("before.db");
      keychain.store.set(logKey, value);
      m = await load();

      expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_unavailable" });
      expect(m.check(id).verificationStatus).not.toBe("verified");
      expect(m.write("two")).toMatchObject({ status: "refused" });
      expect(rows()).toHaveLength(1);
      expect(await m.recover(operator("new-reference").io)).toBe(2);
      await m.recover(operator("unwitnessed").io, { unwitnessed: true });
      expect(keychain.store.get(logKey)).toBe(value);
    });
  }

  it("also stops an emptied memory from looking new", async () => {
    let m = await load();
    m.write("one");
    expect(await m.recover(operator("unwitnessed").io, { unwitnessed: true })).toBe(0);
    const logKey = [...keychain.store.keys()].find((k) => k.includes(":recovery-log-"))!;
    keychain.store.delete(witnessKey());
    keychain.store.set(logKey, "{broken");
    m.db.getDb().close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(dbFile() + suffix, { force: true });
    m = await load();
    expect(m.snapshot()).toMatchObject({ ok: false, integrityStatus: "witness_unavailable" });
    expect(m.write("forged")).toMatchObject({ status: "refused" });
  });
});

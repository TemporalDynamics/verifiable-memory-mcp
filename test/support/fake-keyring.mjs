/**
 * TEST ONLY. A file-backed fake for @napi-rs/keyring's Entry class, so that
 * multiple independent OS processes can share the same simulated "OS
 * keychain" state (an in-memory Map, like the seam used elsewhere in this
 * test suite, cannot be shared across process boundaries).
 *
 * Refuses to run unless VMCP_TEST_FAKE_KEYCHAIN_PATH is set (see
 * fake-keyring-loader.mjs) — this is a deliberate guard against this file
 * ever being loaded silently outside an explicit test harness.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const STORE_PATH = process.env.VMCP_TEST_FAKE_KEYCHAIN_PATH;
if (!STORE_PATH) {
  throw new Error(
    "fake-keyring.mjs loaded without VMCP_TEST_FAKE_KEYCHAIN_PATH set — refusing to run " +
      "rather than risk ever touching a real keychain silently."
  );
}

function readStore() {
  if (!existsSync(STORE_PATH)) return {};
  try {
    return JSON.parse(readFileSync(STORE_PATH, "utf-8"));
  } catch {
    return {};
  }
}

function writeStore(store) {
  const dir = dirname(STORE_PATH);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${STORE_PATH}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmpPath, JSON.stringify(store));
  renameSync(tmpPath, STORE_PATH);
}

// VMCP_TEST_SIGNAL: the process signals itself once, between a commit and its witness.
let signalled = false;
function signalDuringWrite(key) {
  const signal = process.env.VMCP_TEST_SIGNAL;
  if (!signal || signalled || !/:(pending-)?state-root-/.test(key)) return;
  signalled = true;
  process.kill(process.pid, signal);
}

export class Entry {
  constructor(service, account) {
    this.key = `${service}:${account}`;
  }

  setPassword(password) {
    signalDuringWrite(this.key);
    const store = readStore();
    store[this.key] = password;
    writeStore(store);
  }

  getPassword() {
    const store = readStore();
    return Object.prototype.hasOwnProperty.call(store, this.key) ? store[this.key] : null;
  }

  deletePassword() {
    const store = readStore();
    if (!(this.key in store)) return false;
    delete store[this.key];
    writeStore(store);
    return true;
  }
}

export function findCredentials(service) {
  return Object.entries(readStore())
    .filter(([key]) => key.startsWith(`${service}:`))
    .map(([key, password]) => ({ account: key.slice(service.length + 1), password }));
}

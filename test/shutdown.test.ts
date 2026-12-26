/**
 * A server asked to stop while writing must finish the commit and its witness.
 * The built dist/index.js runs as a real process with a file-backed keychain.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const register = pathToFileURL(join(repoRoot, "test/support/register-fake-keyring.mjs")).href;
const server = join(repoRoot, "dist/index.js");

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vmcp-shutdown-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Sends one tool call; `closeInput` ends stdin right behind it. */
function call(tool: string, args: object, options: { signal?: string; closeInput?: boolean } = {}) {
  const child = spawn(process.execPath, ["--import", register, server], {
    env: {
      ...process.env,
      VMCP_DATA_DIR: dir,
      VMCP_TEST_FAKE_KEYCHAIN_PATH: join(dir, "keychain.json"),
      ...(options.signal ? { VMCP_TEST_SIGNAL: options.signal } : {}),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (!options.signal && !options.closeInput && out.includes('"id":2')) child.stdin.end();
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: tool, arguments: args } });
  if (options.closeInput) child.stdin.end();
  return new Promise<{ signal: NodeJS.Signals | null; result: any }>((resolve) => {
    child.on("close", (_code, signal) => {
      const line = out.split("\n").find((l) => l.includes('"id":2'));
      resolve({ signal, result: line ? JSON.parse(JSON.parse(line).result.content[0].text) : null });
    });
  });
}

const witness = () =>
  Object.entries(JSON.parse(readFileSync(join(dir, "keychain.json"), "utf8")) as Record<string, string>)
    .find(([key]) => key.includes(":state-root-"))?.[1];
const snapshot = async () => (await call("read_verified_snapshot", {})).result;

describe("shutting down during a write", () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it.runIf(process.platform !== "win32")(`${signal}: the witness is written, then the process ends by that signal`, async () => {
      const ended = await call("remember", { content: "one" }, { signal });
      expect(ended.signal).toBe(signal);
      expect(witness()).toBeDefined();
      expect(await snapshot()).toMatchObject({ status: "verified", chainLength: 1 });
    }, 30_000);
  }

  it("closing stdin right behind the request still answers and verifies", async () => {
    const ended = await call("remember", { content: "one" }, { closeInput: true });
    expect(ended.result).toMatchObject({ status: "remembered" });
    expect(await snapshot()).toMatchObject({ status: "verified", chainLength: 1 });
  }, 30_000);
});

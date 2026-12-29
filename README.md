# verifiable-memory-mcp

**Local-first, append-only, tamper-evident memory for AI agents.**

**[→ Landing page](https://verifiablememorymcp.com/) · [→ Interactive sandbox](https://verifiablememorymcp.com/sandbox/) · [→ Evidence verifier](https://verifiablememorymcp.com/verifier/)**

`verifiable-memory-mcp` is an MCP server for storing agent memory as a verifiable hash chain.

Every entry is immutable, timestamped, cryptographically linked to the previous one, and exportable as portable evidence.

This repository is a **public, focused implementation** of one idea: agent memory should not only be useful, it should also be inspectable and tamper-evident.

It is not presented as a full agent operating system, a full memory architecture, or a complete governance layer. It is a narrow, practical building block that demonstrates a specific capability clearly.

## Why this exists

AI agents accumulate memory over time:

- decisions,
- operator notes,
- reminders,
- constraints,
- context,
- and historical records of what mattered.

In most systems, that memory is optimized for retrieval, not integrity.

Files get edited. Context drifts. Records are overwritten. Explanations come after the fact.

This project takes a different angle:

**before asking whether an agent remembers well, ask whether its memory can be checked.**

## What it does

This server gives an MCP-compatible client a local memory store with:

- append-only writes,
- per-entry hashing,
- chain integrity verification,
- chronological inspection,
- portable export,
- a browser-based Evidence Record verifier.

The result is simple:

you can later verify whether what the agent “remembers” is still what was originally stored.

## What it is not

This is **not**:

- a vector database,
- a semantic memory system,
- a long-context reasoning engine,
- an enterprise audit platform,
- or a complete agent governance framework.

It does not try to solve everything.

It focuses on one narrow property:

**memory integrity.**

## Core idea

Each memory entry creates hashes that bind content, timestamp, and position in a chain.

```text
contentHash = sha256(content)
entryHash   = sha256({ contentHash, prevHash, createdAt })
```

- `contentHash` checks the stored content itself
- `prevHash` links the entry to the previous entry
- `entryHash` checks the integrity of the whole record in context

If someone edits an entry directly, the content hash no longer matches.
If someone inserts, removes, or reorders entries, the chain breaks.

## Available tools

| Tool | Description |
|---|---|
| `remember` | Store a new memory entry (append-only, hash-chained) |
| `recall` | Search memories by text content |
| `verify` | Recompute hashes and confirm an entry has not been altered |
| `chain` | Validate the full chain and detect breaks or reordering |
| `timeline` | List memories chronologically, optionally filtered by tag |
| `export` | Export a portable, verifiable Evidence Record |
| `append_if_verified_head` | Append only if the verified chain head and OS keychain witness match `expectedHead` (fail-closed CAS) |
| `read_verified_snapshot` | Read a structurally and witness-verified snapshot of the chain with optional pagination |

## Environment audit & recovery CLI (human-only)

When installing `verifiable-memory-mcp` into an existing agent workspace — whether on an individual workstation or across independent developer machines in a team — five terminal subcommands operate outside MCP (**never exposed as MCP tools**):

| Command | Description |
|---|---|
| `verifiable-memory-mcp check [--details]` | Single-command interactive review ("¿Fuiste vos?" / "Was this you?"): scans project and user scope, shows changes first, lets you confirm (`[s]`/`[y]`), reject (`[n]`), or inspect file paths and modification dates (`[Enter]` — clue, not proof) before deciding. Refuses to bypass missing witnesses and prints localized Spanish/English prompts based on system locale |
| `verifiable-memory-mcp audit` | Read-only inspection of declared local skills (full folder hashed recursively), rule/instruction files, MCP server configurations (allowlist-only metadata), `settings.json` hooks (allowlist-only metadata), coverage boundaries, unreadable paths, memory integrity state (including a visible `recoveredHistory` field in `--json` when recovered), and advisory signals |
| `verifiable-memory-mcp snapshot` | Requires an interactive terminal (TTY), previews detected changes against the selected reference, asks for explicit confirmation, and appends an allowlist-only snapshot (`vmmcp.env.snapshot.v1`) to `env-snapshots.db`. Preserves all prior snapshots; does **not** move the selected reference unless `--set-reference` is explicitly passed and confirmed |
| `verifiable-memory-mcp diff` | Verifies both `memory.db` and `env-snapshots.db` first, always shows how many snapshots exist for the project plus both the selected reference and the latest snapshot, and compares against the selected reference (or an explicit `--baseline <id\|hash>` of the same project) |
| `verifiable-memory-mcp recover [--from <file> \| --unwitnessed]` | Explicit operator-driven recovery for a `memory.db`/witness discrepancy (interactive TTY + typed confirmation word; see [State Root recovery](#state-root-recovery) below) |

### Reproducible example

```bash
# Quick human review (first time records a full project + user reference; later asks whether changes were yours)
npx verifiable-memory-mcp check
npx verifiable-memory-mcp check --details

# 1. Inspect your current environment without creating or modifying any database
npx verifiable-memory-mcp audit

# 2. Record an initial reference snapshot interactively in your terminal
npx verifiable-memory-mcp snapshot

# 3. Later, check what changed against your selected reference
npx verifiable-memory-mcp diff --exit-code

# 4. After reviewing changes, record an additional snapshot (keeps prior reference active)
npx verifiable-memory-mcp snapshot

#    Or explicitly promote the new snapshot to become the selected reference:
npx verifiable-memory-mcp snapshot --set-reference

# 5. Compare against any preserved historical snapshot of the same project
npx verifiable-memory-mcp diff --baseline snap_a1b2c3d4
```

### `check` and `diff --exit-code` exit codes

| Exit code | Meaning |
|---|---|
| `0` | Verified unchanged within declared coverage (or, in `check`, confirmed snapshot saved as reference) |
| `1` | Environment changes detected (not confirmed), missing baseline / non-interactive first run, or changes detected when witness protection is unavailable |
| `2` | Integrity failure (`memory.db` or `env-snapshots.db` altered / witness mismatch) |
| `3` | Incomplete verification (no confirmed changes, but a witness is missing/unavailable, the reference covers less than requested — e.g. `project-only` vs full scope — or unreadable/unsupported configs prevented confirming absence of changes) |

### Privacy by construction, declared coverage, and explicit limitations

- **Allowlist-only storage (privacy by construction):** MCP server and hook entries store **only** expressly permitted structural fields (`name`, `scope`, `sourceFile`, `transport`, safe single-token `executableBasename`, `argCount`, `urlScheme`, bare `urlHost`, `urlPort`, sorted `envKeys`, sorted `headerKeys`, `disabled`, hook `eventName`, safe `matcher`, `handlerTypes`, safe `handlerExecutables`, `handlerUrlHosts`). Raw `args`, full command paths or compound shell strings, URL credentials/paths/queries/fragments, `env` values, HTTP header values, raw hook commands, prompts, and file contents are **excluded by design** and never persisted or directly hashed.
- **What changes are NOT detectable by design:** because sensitive fields are excluded rather than stored, changes limited strictly to MCP argument values (with the same `argCount`), `env` values, HTTP header values, URL paths/queries, `cwd`, inline hook arguments, `node_modules` inside a skill, `.claude/agents`, nested subdirectory `AGENTS.md` files, or internal contents of unsupported config formats (e.g. `.mcp.yaml`) are not detected as structured config diffs.
- **Separation from MCP tools & honest threat boundary:** `audit`, `snapshot`, and `diff` are **not exposed as MCP tools**, and snapshots are stored in a dedicated append-only ledger (`~/.verifiable-memory-mcp/env-snapshots.db`) with its own OS keychain witness — so a prompt-injected agent calling `remember` or `append_if_verified_head` cannot forge a baseline snapshot. Requiring an interactive TTY and confirmation for `snapshot` reduces accidental or silent baseline replacements, **but is not cryptographic human authentication**: an agent or attacker with direct shell/PTY or full filesystem access on the host is outside the threat boundary of local terminal confirmation.
- **Declared coverage:** standard local skill folders (`.claude/skills`, `.agents/skills`, `.gemini/skills`, `.gemini/config/skills`, `.gemini/antigravity/skills`, `.cursor/skills`, `.codex/skills`), top-level and rule-directory instruction files (`AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `.cursorrules`, `.claude/rules/**`, `.cursor/rules/**`, and user equivalents), MCP configs across Claude Code (including `~/.claude.json` per-project `claude mcp add` entries and `.mcp.json`), Claude Desktop (macOS & Linux), Cursor, VS Code (JSONC), Windsurf, Gemini/Antigravity (`~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/mcp_config.json`, `settings.json`), Codex (strict structural TOML 1.0 including inline tables, multi-line arrays, and single quotes), Zed (`context_servers`), and `hooks` in Claude/Gemini `settings.json`.
- **Unreadable folders/files, malformed configs, external symlinks & partial coverage:** inaccessible directories (such as `chmod 000 ~/.claude` or a locked skill folder) and unreadable files propagate to dependent items as `unverifiable` (never misclassified as deleted). For declared MCP config files, syntax errors, non-object JSON roots (`[]`, `null`, primitives), and invalid `mcpServers`/`env`/`headers`/`args` structures are **never** partially parsed or stored raw: they are reported as `unverifiable` (`parse_error`); malformed entries inside `hooks` or non-standard keys outside those checks are not guaranteed to trigger `parse_error`. Symlinks inside a skill pointing outside the skill root are skipped and reported as `unverifiable` (`symlink_escaped`) rather than hashed as regular skill files. Any `unverifiable` item or detected unsupported config file (e.g. `.mcp.yaml` or unrecognized JSON schema) sets coverage to `partial` and prevents `diff` from claiming `"unchanged"` (exit `3` with `--exit-code`).
- **Project isolation:** each snapshot is bound to a canonical project ID. `diff` refuses cross-project comparisons (including via `--baseline`).
- **Honesty boundary:** the first snapshot records *"this is how the environment looked at capture time"*, **not** *"this environment is clean or safe"*.
- **Not included in `0.4.1`:** centralized multi-team administration or remote policy servers.

## Evidence packages and verifier

> **Source-repository resources:** The local `.eco` demos and verifier instructions in this section require a clone of the source repository. The npm package distributes the MCP server from `dist/`; it does not contain the `demo/`, `verifier/`, or `sandbox/` directories. The package manifest retains `demo:*` development script entries, but their target files are omitted from the npm tarball, so those commands cannot run from an npm-only installation.

To use the demos and local verifier, work from the repository root and install its development dependencies:

```bash
git clone https://github.com/TemporalDynamics/verifiable-memory-mcp.git
cd verifiable-memory-mcp
npm ci
```

The primary evidence artifact is a portable `.eco` package. The verifier link or QR is only a fast way to open that package.

Each `.eco` file is a JSON evidence envelope with:

- `bundleText`: the exact exported Evidence Record (`verifiable-memory-bundle` internally),
- `anchor.bundleHash`: the Evidence Hash, the SHA-256 hash of that record,
- `manifest`: agent, cycle, decision, memory status, failed entry, and timestamp,
- `report`: a human-readable explanation of what happened.

The demo writes packages to:

```text
demo/evidence/
```

Examples:

```text
000_IDLE.eco
001_EXECUTE.eco
003_WAIT_FOR_OWNER.eco
005_STOP_BY_INTEGRITY.eco
latest.eco
```

This repository also includes a static verifier at:

```text
verifier/index.html
```

It verifies `.eco` packages, `.ecox` replay packages, and exported Evidence Record files entirely in the browser. It checks entry content hashes, entry hashes, chain links, and optionally a SHA-256 anchor for the exact exported file. Strict mode lets a reviewer load the Evidence Record and ECO receipt as separate files and verify that they match.

For a local demo:

```bash
npm run demo:export
npm run demo:publish-local
```

Then open the `.eco` verifier URL printed by `demo:export`, or load:

```text
demo/evidence/latest.eco
```

Standalone verifier mode is also available:

```bash
npm run demo:verifier
```

If the package was exported before tampering, the verifier should show `INTACT`. If it was exported after direct SQLite tampering, it should show `ALTERED`.

`demo:publish-local` serves the dashboard, verifier, and `.eco` files from one local origin. That makes this URL shape work for QR codes or another device on the same network:

```text
http://<your-local-ip>:4190/verifier/index.html?eco=/evidence/latest.eco
```

To share a public verifier URL, set `DEMO_PUBLIC_BASE_URL` before exporting:

```bash
export DEMO_PUBLIC_BASE_URL=https://demo.example.com
npm run demo:export
```

The export script will print both the local and the public verifier URLs.

**Phone/external device verification** requires HTTPS for browser Web Crypto APIs. For judge or investor demos, use an HTTPS domain, a tunnel (ngrok, cloudflared), or drag-and-drop the `.eco` file into the standalone verifier as the reliable fallback.

## Why MCP

This project is designed for the Model Context Protocol so that memory integrity can be exposed as a tool, not buried as an implementation detail.

That matters because it lets an agent:

- write memory,
- inspect memory,
- verify memory,
- and export memory evidence

through the same tool interface it uses for the rest of its work.

## Example

```text
Remember: The deployment strategy prioritizes Europe over Asia for Q3.
✓ remembered (mem_a1b2c3d4)

Recall deployment strategy
Found 1 entry

Verify mem_a1b2c3d4
✓ Entry hashes, the complete chain, and State Root are verified
```

`verify(id)` reports separate checks for the entry's content hash, its entry hash, structural integrity of the entire chain, and the external State Root. `valid` is true only when all four checks pass. `stateRootVerified` is true only when the database head matches the OS keychain witness. If the witness is skipped, missing, or unavailable, the result is `verification_incomplete` and `valid` is false; that is not by itself proof that the chain was cryptographically altered. A witness mismatch or failed entry/chain check is reported as `integrity_failure`.

## Install the MCP server from npm

```bash
npm install -g verifiable-memory-mcp
```

Requires Node.js 22 or newer.

## MCP client config

```json
{
  "mcpServers": {
    "verifiable-memory-mcp": {
      "command": "npx",
      "args": ["-y", "verifiable-memory-mcp"]
    }
  }
}
```

## Direct usage

```bash
npx verifiable-memory-mcp
```

For testing with JSON-RPC:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0.1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"remember","arguments":{"content":"test decision","tags":["test"]}}}' \
  | npx verifiable-memory-mcp
```

## MCP Inspector

```bash
npx -y @modelcontextprotocol/inspector npx -y verifiable-memory-mcp
```

## Tool examples

**remember**

```json
{
  "content": "The deployment targets Europe for Q3",
  "tags": ["strategy", "deployment"]
}
```

**recall**

```json
{
  "query": "deployment"
}
```

Each returned entry carries `integrity`: `valid`, `content_mismatch` or `hash_mismatch`, plus a top-level `compromisedCount`. This is a per-entry diagnostic check (content vs. `contentHash`, and `entryHash` vs. its own fields); `recall` returns compromised entries marked for inspection. It does not reject or hide them, and it is not an admission or authorization gate for downstream actions. Deleted or reordered entries are caught by `chain`, not by `recall`.

**timeline**

```json
{
  "includeContent": true
}
```

**verify**

```json
{
  "id": "mem_a1b2c3d4"
}
```

**chain**

```json
{}
```

**export**

```json
{}
```

## Storage

Data is stored locally in:

```text
~/.verifiable-memory-mcp/memory.db
```

SQLite, WAL mode. No cloud. No telemetry. No login.

Override the data directory with:

```bash
VMCP_DATA_DIR=/tmp/vmcp-demo npx -y verifiable-memory-mcp
```

### State Root witness: where it lives and when writes are refused

The witness is kept on the same machine as the databases; it is not an independent authority.
On Linux it must be stored in a Secret Service keychain. The kernel keyutils store is never used as a substitute.

**Tested platforms:** verified against the real OS keychain on **macOS 27.0.1** (Apple Silicon, Keychain) and
**Linux (Fedora 45, `oo7-daemon 0.7.0~beta` Secret Service; `gnome-keyring` and `KWallet` have not been tested)**.
**Windows is not verified** against a real Windows credential store.

Secret Service calls can fail now and then (observed with oo7-daemon 0.7.0 beta), so they are retried. Updating a
witness means deleting and recreating its item; the new value is first stored in a second `pending-` item, which
stands in for the witness if the item itself is missing. A read made while another process is writing can report
`witness_mismatch` for a moment; read again.

**Known limitation.** A write is safe once the previous witness has been removed. A process that dies earlier, after
the database commit and before that removal, leaves the entry saved and the witness one entry behind. `SIGTERM`, `SIGINT` and
`SIGHUP` wait for the write in progress to finish; `SIGKILL`, a crash or a power loss do not. In that state:

- writes are refused, and `verify` and `read_verified_snapshot` report the mismatch;
- `recall`, `timeline` and `chain` still return the entries, accompanied by an optional `witnessWarning` field (`witness_mismatch`, `witness_missing` or `witness_unavailable`) using the same single keychain reading;
- `export` returns the entries **without any warning** (preserving bundle compatibility with the web verifier);
- nothing in `export` says that the history will not be accredited.

`recover` keeps every entry and sets a new reference. From then on all earlier entries are reported as
`not_accredited`, including those the old witness covered.

**A keychain that stops answering.** Keychain calls have no time limit, so a slow one (a password prompt) is waited
for. If one never returns, `SIGTERM`, `SIGINT` and `SIGHUP` cannot be served and the process has to be ended with `SIGKILL`,
which can leave the state above.

**Unreadable recovery list.** If the list of earlier recoveries kept in the keychain cannot be read in full, nothing is
reported as verified, writes are refused (`witness_unavailable`) and the list is not overwritten. Restore that item
(`recovery-log-…`, service `verifiable-memory-mcp`), or remove it, which makes the keychain forget those recoveries.
`recover --unwitnessed` records the choice to go on without a witness.

| Situation | Result |
|---|---|
| Keychain answers and the witness matches | verified |
| Keychain cannot be reached | `witness_unavailable`; reads are unverified, `remember` and `append_if_verified_head` write nothing |
| Keychain answers, history exists, no witness | `witness_missing`; writes refused (a locked keychain can also look like this) |
| Witness differs from the database head | `witness_mismatch`; writes refused, the witness is not replaced |
| New history with a working keychain | the first write creates the witness |
| `VMCP_SKIP_STATE_ROOT=true`, never-protected history | writes are accepted without a witness (reduced guarantees) |
| `VMCP_SKIP_STATE_ROOT=true`, previously protected history | `witness_required` until the operator runs `recover --unwitnessed` |

Headless hosts, containers and SSH sessions without a Secret Service cannot write unless that variable is set.
A history written without a witness will not match an older witness when the keychain returns.
The protection mark is set by this version; a history protected only by an earlier version and moved to a host
where its keychain cannot be reached is not recognised as protected.

**Upgrading on Linux:** some Secret Service daemons (observed with oo7-daemon 0.7.0 beta) did not persist
witness updates made by earlier versions. After a restart such a history reports `witness_mismatch`
even though nobody altered it, and writes are refused. There is no automatic repair; see recovery below.

### State Root recovery

Recovering the ability to write does not recover trust in the past.

| Situation | What to do |
|---|---|
| Keychain locked or unreachable | Restore access and retry. Nothing is replaced. |
| You have a copy that matches the witness | `verifiable-memory-mcp recover --from <copy.db>` puts it back. The restore is recorded. A witness can be stale: entries set aside may be legitimate. |
| Witness and history cannot be reconciled | `verifiable-memory-mcp recover` sets a new reference. Earlier entries are reported as `not_accredited` from then on. |
| You must run without a keychain | `verifiable-memory-mcp recover --unwitnessed` records that choice; then use `VMCP_SKIP_STATE_ROOT=true`. |

`recover` is not an MCP tool. It needs an interactive terminal and a typed word, and has no bypass flag.
That guards against accidents; it is **not** proof that a human ran it: any program with access to a terminal
as your user can drive it. Set `VMCP_DATA_DIR` to choose the memory.

Before changing anything it copies the database and the witness value to `<data dir>/recovery/<timestamp>/`.
The incident is written as an ordinary entry of the hash chain (historical hashes are not recomputed) and its
hash is also noted in the keychain, so restoring an older database and recovering again reports
`recovery_records_missing` instead of hiding it. Someone who controls both the files and the keychain can
still erase everything.

For a recovered memory, `verify`, `recall`, `chain`, `timeline`, `export` and `read_verified_snapshot` report
three separate properties in `assurance`: `internalIntegrity`, `witnessContinuity` and `historicalContinuity`;
unaccredited entries are marked `historicalContinuity: "not_accredited"`. `read_verified_snapshot` answers
`partially_verified`, not `verified`. `chain.valid` covers internal integrity only. `export` uses the format
`verifiable-memory-recovered-bundle`, which older verifiers reject. Memories that were never recovered answer
as before.

**Do not go back to 0.3.0 after a recovery.** It knows nothing about trust periods: it reports the recovered
history as one verified chain, and its `export` produces a plain bundle. It is not a sufficient verifier.

`recover` covers `memory.db` only. `env-snapshots.db` has no recovery command: if its witness and ledger
disagree, `snapshot` refuses and `diff` reports it.

An interrupted recovery never reads as continuous. If the record was written but the witness was not, run
`recover` again to complete it. If it stopped before the record was written, the keychain may remember a
record that is absent, reported as `recovery_records_missing` from then on.

A broken hash chain cannot be given a new reference: restore a copy, or start a new data directory.

## Source-repository demo flow

Run these `npm run demo:*` commands from the root of a source checkout after `npm ci`. They are not available from the npm package alone.

The end-to-end demo is sandbox-only by default:

```bash
npm run demo:e2e
```

This uses `/tmp/vmcp-agent-demo` and never exports `~/.verifiable-memory-mcp`
unless you explicitly opt into real data elsewhere.

For a step-by-step recording flow:

```bash
export VMCP_DATA_DIR=/tmp/transparent-agent-demo
npm run demo:scenario:reset
npm run demo:cycle
npm run demo:owner-update
npm run demo:cycle
npm run demo:prompt-injection
npm run demo:cycle
npm run demo:owner-approve
npm run demo:cycle
npm run demo:tamper
npm run demo:cycle-after-tamper
npm run demo:export
npm run demo:publish-local
```

## Telegram demo control

The demo can also be controlled through a Telegram bot. It only accepts a fixed set of demo commands and runs the same local scripts as the terminal flow.

Required environment:

```bash
export TELEGRAM_BOT_TOKEN=...
export TELEGRAM_CHAT_ID=...
export VMCP_DATA_DIR=/tmp/transparent-agent-demo
export DEMO_PUBLIC_BASE_URL=http://<your-local-ip>:4190
npm run demo:telegram
```

Available bot commands:

```text
/ready
/cycle
/owner_update
/prompt_injection
/approve
/reject
/tamper
/export
/eco
/status
/help
```

## Search behavior

`recall` currently uses text-based retrieval, not embeddings.

That is a deliberate choice in this version.

This project is not competing on semantic recall quality. It is competing on whether memory can later be checked and exported in a verifiable way.

If you work across languages, bilingual entries or bilingual tags improve recall quality.

## Comparison

| Feature | Vector DBs | Typical memory layers | verifiable-memory-mcp |
|---|---|---|---|
| Primary goal | Retrieval | Convenience | Integrity |
| Search | Semantic | Mixed | Text |
| Append-only | Usually no | Sometimes | **Yes** |
| Chain verification | No | Rarely | **Yes** |
| Local-first | Sometimes | Sometimes | **Yes** |
| MCP-native | Varies | Varies | **Yes** |

## One verification pattern, multiple applied workflows

This public integrity layer is one focused building block inside a wider architecture for portable evidence and independent verification.

These are not separate product claims. Every application below shares one discipline: a claim about information is only trustworthy if it can be checked against the record it came from, not taken on faith. Evidence travels in a portable package (ECO) that anyone can verify independently — outside the system that produced it.

### [ECO Evidence Package](https://verifiablememorymcp.com/verifier/)

Shared evidence packaging layer.

The bridge between memory, evidence, and verification: portable evidence packages that can be checked independently, outside the original system, across workflows, devices, and operators. The open verifier runs in the browser.

### [EcoSign](https://ecosign.app)

Commercial application in preparation.

Document and agreement workflows with verifiable evidence: integrity, export, and independent verification for document-centered work. Open verifier source: [ecosign-public](https://github.com/TemporalDynamics/ecosign-public).

### [CustodyArt](https://custodyart.vercel.app)

Applied provenance and custody workflow.

Custody and evidence discipline for creative digital assets, where provenance and traceability matter over time. Sealing flow live: upload, fingerprint, witness, exportable evidence.

### [WITH](https://with-gamma.vercel.app/)

Roadmap — personal verifiable memory.

The same evidence-first principle applied to personal memory for AI assistants: answers that link back to the records that support them. In active development; core remains private.

### [Talo](https://talo-landing.vercel.app)

Applied agent workflow — controlled demo.

Talo applies the same integrity-before-action pattern to recruiting operations: agents verify their memory before sourcing, pause for owner approval, and stop if the chain is broken. The same evidence format has been cross-validated at the byte level with this package. Private demo access — restricted.

## Security / threat model

- **Tamper detection**: `verify(id)` checks the selected entry and the complete chain, and reports the external State Root result separately. `chain()` detects broken links, removals, and reordering.
- **No encryption**: the SQLite database is stored in plaintext.
- **No access control**: anyone with filesystem access can read the database.
- **No cloud**: the server does not send data to external services.
- **Not a hardened audit appliance**: if an attacker fully controls the machine, this tool does not guarantee safety.

This project helps detect memory changes.
It does not guarantee system compromise resistance.

## Positioning

The best way to understand this repository is:

**a public, concrete demonstration that agent memory can be append-only, inspectable, and tamper-evident through MCP.**

It is intentionally narrower than the broader architectural questions it points toward.

## Strategy docs

- [Transparent Agent Evidence](docs/strategy/transparent-agent-evidence.md)
- [ECO and ECOX Model](docs/strategy/eco-and-ecox-model.md)
- [ECO Verifier Universal Model](docs/strategy/eco-verifier-universal.md)

## License

MIT

import { randomUUID } from "node:crypto";
import { ToolResponse } from "../types.js";
import { hashContent, hashEntry, buildEntryCanonical } from "../hashing.js";
import { insertEntryAtomic, AppendRefusedError } from "../db.js";

export function remember(args: { content: string; tags?: string[] }): ToolResponse {
  const tags = args.tags ?? [];
  const id = `mem_${randomUUID().slice(0, 8)}`;
  const createdAt = new Date().toISOString();

  let entry: ReturnType<typeof insertEntryAtomic>;
  try {
    entry = insertEntryAtomic((prevHash) => {
      const contentHash = hashContent(args.content);
      const canonical = buildEntryCanonical(contentHash, prevHash, createdAt);
      const entryHash = hashEntry(canonical);
      return { id, createdAt, content: args.content, tags, contentHash, prevHash, entryHash };
    });
  } catch (error) {
    if (!(error instanceof AppendRefusedError)) throw error;
    const refusal = {
      status: "refused",
      integrityStatus: error.integrityStatus,
      message:
        "Nothing was written: the State Root witness does not vouch for this write. " +
        "Restore keychain access, or have the operator run `verifiable-memory-mcp recover` in a terminal. " +
        "The witness is never reset automatically.",
    };
    return { content: [{ type: "text", text: JSON.stringify(refusal, null, 2) }], isError: true };
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            status: "remembered",
            id: entry.id,
            contentHash: entry.contentHash,
            prevHash: entry.prevHash,
            entryHash: entry.entryHash,
            length: args.content.length,
            ...(entry.witnessUnconfirmed ? { witness: "unconfirmed" } : {}),
            ...(process.env.VMCP_SKIP_STATE_ROOT?.toLowerCase() === "true" ? { witness: "skipped" } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}

import { getTimeline, readReadOnlyToolContext, markEntry } from "../db.js";
import { ToolResponse } from "../types.js";

export function timeline(args: { tag?: string; limit?: number; includeContent?: boolean }): ToolResponse {
  const limit = args.limit ?? 50;
  const entries = getTimeline(args.tag, limit);
  const { view, witnessWarning } = readReadOnlyToolContext();

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            status: "ok",
            tag: args.tag ?? null,
            count: entries.length,
            includeContent: args.includeContent ?? false,
            ...(view ? { assurance: view.assurance, continuity: view.continuity } : {}),
            ...(witnessWarning ? { witnessWarning } : {}),
            entries: entries.map((e) => markEntry(view, {
              id: e.id,
              createdAt: e.createdAt,
              content: args.includeContent ? e.content : (e.content.length > 120 ? e.content.slice(0, 120) + "..." : e.content),
              tags: e.tags,
              entryHash: e.entryHash,
            })),
          },
          null,
          2
        ),
      },
    ],
  };
}

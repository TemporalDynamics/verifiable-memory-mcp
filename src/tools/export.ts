import { getEntriesByIds, getChain, recoveredView, markEntry } from "../db.js";
import { ToolResponse, ExportBundle, RecoveredExportBundle } from "../types.js";

export function exportEntries(args: { ids?: string[]; limit?: number }): ToolResponse {
  const entries = args.ids && args.ids.length > 0
    ? getEntriesByIds(args.ids)
    : getChain(args.limit ?? 10_000);

  const view = recoveredView();
  const exportedAt = new Date().toISOString();
  const bundle: ExportBundle | RecoveredExportBundle = view
    ? {
        format: "verifiable-memory-recovered-bundle",
        version: "0.2",
        exportedAt,
        assurance: view.assurance,
        continuity: view.continuity,
        entries: entries.map((e) => markEntry(view, e)),
      }
    : { format: "verifiable-memory-bundle", version: "0.1", exportedAt, entries };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(bundle, null, 2),
      },
    ],
  };
}

import { defineTool, toolOutput } from "eve/tools";
import { z } from "zod";

import extension from "../extension.ts";
import { listSessionAssets, MAX_MANIFEST_ASSETS } from "../lib/manifest.ts";
import { resolveConfiguredStorage } from "../lib/storage/default.ts";
import type { ListVideosToolOutput } from "../lib/types.ts";

const listVideosInputSchema = z.object({
  kind: z
    .enum(["video", "keyframe", "published", "all"])
    .optional()
    .describe(
      'Filter listed assets by category ("video", "keyframe", "published", or "all"). Defaults to "all".',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_MANIFEST_ASSETS)
    .optional()
    .describe("Maximum number of recent assets to return (1–200). Defaults to 50."),
});

/** Lists video takes, keyframes, and published cuts recorded in the current agent session. */
export default defineTool({
  description:
    "List video takes, keyframes, and published cuts recorded in the current session so you can recall take IDs (take-01), keyframe IDs (kf-01), published cut IDs (cut-01), storage keys, URLs, and sandbox paths even after context compaction.",
  inputSchema: listVideosInputSchema,
  async execute(input, ctx): Promise<ListVideosToolOutput> {
    ctx.abortSignal.throwIfAborted();
    const storage = resolveConfiguredStorage(extension.config.storage);
    const sandbox = await ctx.getSandbox().catch(() => undefined);
    const all = await listSessionAssets(
      {
        sessionId: ctx.session.id,
        storage,
        sandbox,
        signal: ctx.abortSignal,
      },
      { kind: input.kind ?? "all" },
    );
    const limit = input.limit ?? 50;
    const assets = all.length > limit ? all.slice(-limit) : all;
    return { assets, total: all.length };
  },
  label: {
    start: () => "Listing session videos",
    complete: (_input, output) =>
      `Found ${output.total} session video asset${output.total === 1 ? "" : "s"}`,
  },
  toModelOutput: (output) => toolOutput.json(output),
});

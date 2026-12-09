import { defineTool, toolOutput } from "eve/tools";
import { z } from "zod";

import extension from "../extension.ts";
import { listCatalogModels } from "../lib/catalog.ts";
import type { ListModelsToolOutput } from "../lib/types.ts";

const str = () => z.string().trim().min(1);

const listModelsInputSchema = z.object({
  type: z
    .enum(["video", "image", "all"])
    .optional()
    .describe('Filter models by modality ("video", "image", or "all"). Defaults to "video".'),
  operation: str()
    .optional()
    .describe(
      'Filter video models that support a specific operation such as "text-to-video", "image-to-video", "reference-to-video", "first-last-frame", "extend-video", "video-editing", or "motion-control".',
    ),
  resolution: str()
    .optional()
    .describe(
      'Filter video models that support a specific resolution such as "480p", "720p", "1080p", or "4k".',
    ),
  audio: z
    .boolean()
    .optional()
    .describe("Filter video models by synchronized audio generation support."),
  provider: str()
    .optional()
    .describe(
      'Filter models by provider or owner name (such as "google", "bytedance", or "spacexai").',
    ),
  query: str()
    .optional()
    .describe(
      "Free-text search matched across model ID, name, description, provider, aliases, and guidance.",
    ),
});

/** Lists available video and keyframe image models with live capabilities, pricing, and policy filtering. */
export default defineTool({
  description:
    "List available video and keyframe image models from Vercel AI Gateway (plus any configured custom models and presets), including live capabilities (supported operations, resolutions, aspect ratios, durations, audio, fps), compact pricing, ZDR/no-training posture, and any active modelFilter policy. Use this to pick the best model for editing, extending, 1080p/4k rendering, motion control, upscaling, or compliance-restricted environments.",
  inputSchema: listModelsInputSchema,
  async execute(input, ctx): Promise<ListModelsToolOutput> {
    ctx.abortSignal.throwIfAborted();
    return listCatalogModels(extension.config, input, { signal: ctx.abortSignal });
  },
  label: {
    start: () => "Listing video models",
    complete: (_input, output) => `Found ${output.total} model${output.total === 1 ? "" : "s"}`,
  },
  toModelOutput: (output) => toolOutput.json(output),
});

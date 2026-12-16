import { defineTool } from "eve/tools";
import { z } from "zod";

import extension from "../extension.ts";
import {
  buildInspectModelOutput,
  inspectVideo,
  MAX_INSPECT_FRAMES,
  MAX_INSPECT_TIMESTAMPS,
} from "../lib/inspect.ts";

const str = () => z.string().trim().min(1);

const inspectVideoInputSchema = z.object({
  video: str().describe(
    'Video to inspect (a take/cut ID like "take-01" or "cut-01", a session storageKey, a sandbox path, or a public https:// URL).',
  ),
  frames: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_FRAMES)
    .optional()
    .describe(
      "Number of evenly spaced still frames to extract (0–12). Defaults to 6 when neither timestamps nor lastFrame is given; pass 0 for a metadata-only probe.",
    ),
  timestamps: z
    .array(z.number().finite())
    .min(1)
    .max(MAX_INSPECT_TIMESTAMPS)
    .optional()
    .describe(
      "Explicit timestamps in seconds to extract (up to 12). Negative values count backward from the end when duration is known (e.g. -0.2).",
    ),
  lastFrame: z
    .boolean()
    .optional()
    .describe(
      "Extract the video's final frame for visual critique or exact continuation chaining (saved as lossless PNG when outputDir is set).",
    ),
  outputDir: str()
    .optional()
    .describe(
      "Optional sandbox directory where extracted frame images should be saved for reuse (e.g. passing last-frame.png to video generate start).",
    ),
});

/** Probes a video's metadata and extracts visual review frames or continuation frames into the sandbox. */
export default defineTool({
  description:
    "Inspect a video's container metadata (resolution, duration, audio track, codecs) and extract sampled frames, a tiled contact sheet, or the exact final frame so you can visually critique quality, verify audio/dimensions, or chain scenes by passing an extracted last frame to video generate.",
  inputSchema: inspectVideoInputSchema,
  execute: (input, ctx) => inspectVideo(extension.config, input, ctx),
  label: {
    start: () => "Inspecting video",
    complete: () => "Inspected video",
  },
  toModelOutput: (output, ctx) => buildInspectModelOutput(output, ctx, extension.config),
});

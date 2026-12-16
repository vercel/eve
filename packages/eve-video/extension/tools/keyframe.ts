import { defineTool } from "eve/tools";
import { z } from "zod";

import extension from "../extension.ts";
import {
  buildKeyframeModelOutput,
  generateKeyframe,
  MAX_KEYFRAME_REFERENCES,
  MAX_KEYFRAMES_PER_CALL,
} from "../lib/keyframe.ts";

const str = () => z.string().trim().min(1);

const generateKeyframeInputSchema = z.object({
  prompt: str().describe("Visual description of the still keyframe image to generate or edit."),
  aspectRatio: str()
    .optional()
    .describe('Explicit aspect ratio such as "16:9", "9:16", or "1:1" (do not pass "auto").'),
  size: str()
    .optional()
    .describe('Explicit pixel dimensions such as "1280x720", when supported by the image model.'),
  references: z
    .array(str())
    .min(1)
    .max(MAX_KEYFRAME_REFERENCES)
    .optional()
    .describe(
      'Optional reference images as HTTPS URLs, manifest IDs (such as "kf-01"), session storageKeys, or sandbox paths.',
    ),
  n: z
    .number()
    .int()
    .min(1)
    .max(MAX_KEYFRAMES_PER_CALL)
    .optional()
    .describe("Number of keyframe variations to generate (1–4). Defaults to 1."),
  seed: z.number().int().optional().describe("Deterministic integer seed when supported."),
  model: str().optional().describe("Optional image model ID overriding the configured model."),
  name: str()
    .optional()
    .describe("Optional human-readable name used to label and slugify the keyframe file."),
  path: str()
    .optional()
    .describe("Optional sandbox file path where the generated keyframe image should be written."),
  publish: z
    .boolean()
    .optional()
    .describe(
      "Whether the generated keyframe should be shared to downstream channels. Defaults to true.",
    ),
});

/** Generates or edits still storyboard and hero keyframe images using the configured image model. */
export default defineTool({
  description:
    "Generate or edit still storyboard and hero keyframe images before animating them with the video generate tool. Accepts optional reference images (HTTPS URLs, keyframe IDs like kf-01, session storageKeys, or sandbox paths) and returns generated keyframes visually so you can inspect composition, lighting, and character consistency before committing to video generation.",
  inputSchema: generateKeyframeInputSchema,
  execute: (input, ctx) => generateKeyframe(extension.config, input, ctx),
  label: {
    start: () => "Generating keyframe",
    complete: (_input, output) =>
      output.keyframes.length === 1
        ? "Generated keyframe"
        : `Generated ${output.keyframes.length} keyframes`,
  },
  toModelOutput: (output, ctx) => buildKeyframeModelOutput(output, ctx, extension.config),
});

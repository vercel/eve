import { defineTool, toolOutput } from "eve/tools";
import { z } from "zod";

import extension from "../extension.ts";
import { publishVideo } from "../lib/publish.ts";

const str = () => z.string().trim().min(1);

const publishVideoInputSchema = z.object({
  video: str().describe(
    'Video to publish (a take ID like "take-03", a session storageKey, or a sandbox file path such as an ffmpeg-edited final cut).',
  ),
  title: str().optional().describe("Optional human-readable title for the published video."),
  name: str()
    .optional()
    .describe("Optional human-readable slug used when persisting or naming the published cut."),
  caption: str().optional().describe("Optional caption accompanying the published video."),
});

/** Publishes a sandbox video cut or promotes an unpublished session take to storage and channel delivery. */
export default defineTool({
  description:
    "Persist a sandbox video file (such as an ffmpeg-stitched, trimmed, or graded final cut) to video storage or promote an earlier unpublished session take (e.g. take-03) for channel delivery with a clean title and caption.",
  inputSchema: publishVideoInputSchema,
  execute: (input, ctx) => publishVideo(extension.config, input, ctx),
  label: {
    start: () => "Publishing video",
    complete: () => "Published video",
  },
  toModelOutput: (output) => toolOutput.json(output),
});

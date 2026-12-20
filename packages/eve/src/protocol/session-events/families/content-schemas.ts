import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, id, jsonValue, valueReference } from "../common.js";
import type { ContentCompletedData, ContentDeltaData } from "./content.js";

export const contentSchemas = {
  "content.completed": envelopeOf(
    "content.completed",
    conforming<ContentCompletedData>()(
      z.object({
        fallbackText: z.string().optional(),
        interrupted: z.literal(true).optional(),
        kind: z.string(),
        mediaType: z.string().optional(),
        partId: id,
        phase: z.string(),
        runId: id.optional(),
        value: jsonValue.optional(),
        valueRef: valueReference.optional(),
      }),
    ),
  ),
};

export const contentProgressSchemas = {
  "content.delta": envelopeOf(
    "content.delta",
    conforming<ContentDeltaData>()(
      z.object({ delta: z.string(), kind: z.string().optional(), partId: id }),
    ),
  ),
};

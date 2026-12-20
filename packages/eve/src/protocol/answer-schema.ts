import { z } from "#compiled/zod/index.js";
import { conforming } from "#protocol/session-events/common.js";
import type { Answer } from "#protocol/session-events/families/response.js";

export const answerSchema = conforming<Answer>()(
  z
    .object({
      interactionId: z.string(),
      optionId: z.string().optional(),
      text: z.string().optional(),
    })
    .strict(),
);

import { z } from "#compiled/zod/index.js";

import { cause, conforming, envelopeOf, errorInfo, id, known } from "../common.js";
import type { ContextOutcome, ContextSettledData, ContextStartedData } from "./context.js";

export const contextSchemas = {
  "context.settled": envelopeOf(
    "context.settled",
    conforming<ContextSettledData>()(
      z.object({
        changeId: id,
        error: errorInfo.optional(),
        kind: z.string(),
        outcome: known<ContextOutcome>(),
        selects: z.object({ turnId: id }).nullable().optional(),
      }),
    ),
  ),
  "context.started": envelopeOf(
    "context.started",
    conforming<ContextStartedData>()(
      z.object({
        cause: cause.optional(),
        changeId: id,
        kind: z.string(),
        trigger: z.object({ inputTokens: z.number().int().nonnegative() }).optional(),
        turnId: id.optional(),
      }),
    ),
  ),
};

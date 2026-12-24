import { z } from "zod";

import { cause, conforming, envelopeOf, errorInfo, id, jsonObject, known } from "../common.js";
import { runtimeIdentity, traceContext } from "./session-schemas.js";
import type { TurnOutcome, TurnPausedData, TurnSettledData, TurnStartedData } from "./turn.js";

export const turnSchemas = {
  "turn.paused": envelopeOf(
    "turn.paused",
    conforming<TurnPausedData>()(
      z.object({ awaiting: z.array(z.object({ interactionId: id })), turnId: id }),
    ),
  ),
  "turn.settled": envelopeOf(
    "turn.settled",
    conforming<TurnSettledData>()(
      z.object({
        cause: cause.optional(),
        error: errorInfo.optional(),
        outcome: known<TurnOutcome>(),
        reply: z.array(id).optional(),
        turnId: id,
      }),
    ),
  ),
  "turn.started": envelopeOf(
    "turn.started",
    conforming<TurnStartedData>()(
      z.object({
        cause,
        follows: id.nullable(),
        metadata: jsonObject.optional(),
        runtime: runtimeIdentity.optional(),
        trace: traceContext.optional(),
        turnId: id,
      }),
    ),
  ),
};

import { z } from "#compiled/zod/index.js";

import { conforming, envelopeOf, id, known } from "../common.js";
import type {
  ResponseAdmittedData,
  ResponseOutcome,
  ResponseSettledData,
  ResponseSubmittedData,
} from "./response.js";

export const responseSchemas = {
  "response.admitted": envelopeOf(
    "response.admitted",
    conforming<ResponseAdmittedData>()(z.object({ responseId: id })),
  ),
  "response.settled": envelopeOf(
    "response.settled",
    conforming<ResponseSettledData>()(
      z.object({
        outcome: known<ResponseOutcome>(),
        reason: z.string().optional(),
        responseId: id,
      }),
    ),
  ),
  "response.submitted": envelopeOf(
    "response.submitted",
    conforming<ResponseSubmittedData>()(
      z.object({
        deliveryId: id,
        interactionId: id,
        responseId: id,
        value: z
          .object({ optionId: z.string().optional(), text: z.string().optional() })
          .optional(),
      }),
    ),
  ),
};

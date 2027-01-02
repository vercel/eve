import { z } from "zod";

import { conforming, envelopeOf, id, usage } from "../common.js";
import type { UsageRecordedData } from "./usage.js";

export const usageSchemas = {
  "usage.recorded": envelopeOf(
    "usage.recorded",
    conforming<UsageRecordedData>()(
      z.object({
        childSessionId: id.optional(),
        kind: z.string(),
        owner: z
          .union([z.object({ runId: id }), z.object({ callId: id }), z.object({ changeId: id })])
          .optional(),
        usage,
      }),
    ),
  ),
};

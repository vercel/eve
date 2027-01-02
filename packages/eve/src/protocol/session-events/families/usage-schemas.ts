import { z } from "zod";

import { conforming, envelopeOf, id, usage } from "../common.js";
import type { UsageRecordedData } from "./usage.js";

const safeModelId = z
  .string()
  .min(1)
  .refine((key) => key !== "__proto__" && key !== "constructor" && key !== "prototype");

export const usageSchemas = {
  "usage.recorded": envelopeOf(
    "usage.recorded",
    conforming<UsageRecordedData>()(
      z.object({
        byModel: z.record(safeModelId, usage).optional(),
        kind: z.string(),
        owner: z
          .union([z.object({ runId: id }), z.object({ callId: id }), z.object({ changeId: id })])
          .optional(),
        usage,
      }),
    ),
  ),
};

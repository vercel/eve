import { z } from "zod";

import { conforming, envelopeOf, id } from "../common.js";
import type { ChildOpenedData, ChildSentData } from "./child.js";

export const childSchemas = {
  "child.opened": envelopeOf(
    "child.opened",
    conforming<ChildOpenedData>()(
      z.object({
        name: z.string(),
        owner: z.union([z.object({ callId: id }), z.object({ taskId: id })]),
        sessionId: id,
        stream: z.string(),
        target: z.string().optional(),
      }),
    ),
  ),
  "child.sent": envelopeOf(
    "child.sent",
    conforming<ChildSentData>()(z.object({ callId: id, childDeliveryId: id, sessionId: id })),
  ),
};

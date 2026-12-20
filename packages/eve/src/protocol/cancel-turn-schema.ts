import { z } from "#compiled/zod/index.js";
import type { CancelTurnResponse } from "./cancel-turn.js";

export const CancelTurnResponseSchema: z.ZodType<CancelTurnResponse> = z.discriminatedUnion(
  "status",
  [
    z.strictObject({
      ok: z.literal(true),
      sessionId: z.string().min(1),
      status: z.literal("accepted"),
    }),
    z.strictObject({ ok: z.literal(true), status: z.literal("no_active_turn") }),
  ],
);

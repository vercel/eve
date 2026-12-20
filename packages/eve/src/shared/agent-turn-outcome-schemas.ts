import { z } from "zod";

import type { AgentTurnOutcome, AgentTurnResult } from "#shared/agent-turn-outcome.js";
import type { JsonValue } from "#shared/json.js";
import { tokenUsageWithCostSchema } from "#shared/token-usage-schemas.js";

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const agentTurnResultSchema: z.ZodType<AgentTurnResult> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("succeeded"), output: jsonValueSchema }),
  z.strictObject({ error: jsonValueSchema, kind: z.literal("failed") }),
  z.strictObject({ kind: z.literal("cancelled") }),
]);

export const agentTurnOutcomeWithCostSchema: z.ZodType<AgentTurnOutcome> = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({
      kind: z.literal("parked"),
      result: agentTurnResultSchema,
      usageDelta: tokenUsageWithCostSchema,
    }),
    z.strictObject({
      kind: z.literal("terminal"),
      result: agentTurnResultSchema,
      usageDelta: tokenUsageWithCostSchema,
    }),
  ],
);

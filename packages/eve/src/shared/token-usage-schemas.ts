import { z } from "zod";
import type { TokenUsage } from "#shared/token-usage.js";

const tokenUsageSchema = z.object({
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

export const tokenUsageWithCostSchema = tokenUsageSchema.extend({
  costUsd: z.number().finite().nonnegative().optional(),
}) satisfies z.ZodType<TokenUsage>;

import { z } from "#compiled/zod/index.js";

const gatewayReasoningEffortSchema = z.object({
  type: z.literal("effort"),
  values: z.array(z.string()).catch([]),
});

const gatewayReasoningToggleSchema = z.object({
  type: z.literal("toggle"),
});

const gatewayCatalogModelSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    owned_by: z.string(),
    context_window: z.number().int().positive().optional().catch(undefined),
    released: z.number().finite().optional().catch(undefined),
    tags: z.array(z.string()).optional().catch(undefined),
    reasoning_options: z.array(z.unknown()).optional().catch(undefined),
    pricing: z
      .object({ service_tiers: z.record(z.string(), z.unknown()).optional().catch(undefined) })
      .optional()
      .catch(undefined),
  })
  .transform(({ context_window, reasoning_options, ...model }) => ({
    ...model,
    ...(context_window !== undefined && { contextWindow: context_window }),
    reasoningEfforts:
      reasoning_options?.flatMap((option) => {
        const result = gatewayReasoningEffortSchema.safeParse(option);
        return result.success ? result.data.values : [];
      }) ?? [],
    toggleReasoning:
      reasoning_options?.some((option) => gatewayReasoningToggleSchema.safeParse(option).success) ??
      false,
  }));

const gatewayCatalogSchema = z.object({ data: z.array(z.unknown()) }).transform(({ data }) =>
  data.flatMap((entry) => {
    const result = gatewayCatalogModelSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  }),
);

export type GatewayCatalogModel = z.infer<typeof gatewayCatalogModelSchema>;

export function parseGatewayModelCatalog(input: unknown): GatewayCatalogModel[] {
  const result = gatewayCatalogSchema.safeParse(input);
  if (!result.success) {
    throw new Error("AI Gateway returned an invalid model catalog.");
  }
  return result.data;
}

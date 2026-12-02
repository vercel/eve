import { z } from "zod";

const boundedText = (max: number) => z.string().trim().min(1).max(max);
const date = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/u);
const time = z
  .object({
    attributeId: boundedText(180)
      .nullish()
      .transform((value) => value ?? undefined),
    endDate: date.nullish().transform((value) => value ?? undefined),
    grain: z
      .enum(["day", "week", "month", "quarter", "year"])
      .nullish()
      .transform((value) => value ?? undefined),
    startDate: date.nullish().transform((value) => value ?? undefined),
    window: boundedText(80)
      .nullish()
      .transform((value) => value ?? undefined),
  })
  .strict()
  .refine(
    (input) => !input.startDate || !input.endDate || input.startDate <= input.endDate,
    "time.startDate must be before or equal to time.endDate.",
  );

const jsonObject = z.record(z.string(), z.unknown());

export const fixtureToolDefinitions = {
  lookup_metrics: {
    description:
      "Find metric IDs by ID, label, or metric-set name in the frozen benchmark catalog.",
    inputSchema: z
      .object({
        limit: z.number().int().min(1).max(25).default(10),
        metricSetLimit: z.number().int().min(1).max(10).default(5),
        metricsPerSetLimit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .nullish()
          .transform((value) => value ?? undefined),
        queries: z.array(boundedText(120)).min(1).max(8),
      })
      .strict(),
    outputSchema: jsonObject,
  },
  search_context: {
    description:
      "Search frozen benchmark context metadata. Matching entries are discovery pointers; read their IDs before using the guidance.",
    inputSchema: z
      .object({
        limit: z.number().int().min(1).max(8).default(5),
        query: boundedText(500),
        terms: z.array(boundedText(120)).max(8).default([]),
      })
      .strict(),
    outputSchema: jsonObject,
  },
  read_context: {
    description: "Read up to three frozen context entries selected by search_context.",
    inputSchema: z.object({ ids: z.array(z.string().uuid()).min(1).max(3) }).strict(),
    outputSchema: jsonObject,
  },
  lookup_glossary_terms: {
    description: "Look up business definitions by term, alias, or acronym in the frozen glossary.",
    inputSchema: z
      .object({
        limit: z.number().int().min(1).max(25).default(12),
        terms: z.array(boundedText(120)).min(1).max(8),
      })
      .strict(),
    outputSchema: jsonObject,
  },
  search_semantic_catalog: {
    description:
      "Search frozen modeled entities and attribute handles. This is for attributes, not metric IDs.",
    inputSchema: z
      .object({
        entities: z
          .array(boundedText(120))
          .min(1)
          .max(5)
          .nullish()
          .transform((value) => value ?? undefined),
        mode: z.enum(["find_attributes", "outline_entities"]),
        queries: z
          .array(boundedText(120))
          .min(1)
          .max(5)
          .nullish()
          .transform((value) => value ?? undefined),
        withinEntities: z
          .array(boundedText(120))
          .min(1)
          .max(5)
          .nullish()
          .transform((value) => value ?? undefined),
      })
      .strict()
      .superRefine((input, context) => {
        const findAttributes =
          input.mode === "find_attributes" &&
          input.queries !== undefined &&
          input.entities === undefined;
        const outlineEntities =
          input.mode === "outline_entities" &&
          input.entities !== undefined &&
          input.queries === undefined &&
          input.withinEntities === undefined;
        if (!findAttributes && !outlineEntities) {
          context.addIssue({
            code: "custom",
            message: "find_attributes requires queries; outline_entities requires entities.",
          });
        }
      }),
    outputSchema: jsonObject,
  },
  resolve_customer_identity: {
    description:
      "Resolve customer names or domains. Supply all lookup strings in queries; results preserve each query.",
    inputSchema: z.object({ queries: z.array(boundedText(240)).min(1).max(25) }).strict(),
    outputSchema: jsonObject,
  },
  get_customer_summary: {
    description:
      "Return customer profiles for the supplied team IDs, account IDs, or customer names. Supply identifiers in customers.",
    inputSchema: z.object({ customers: z.array(boundedText(240)).min(1).max(25) }).strict(),
    outputSchema: jsonObject,
  },
  resolve_semantic_sql: {
    description:
      "Compile a frozen metric query into an executable SQL token. Metric handles specify grouping. lookup_metrics returns supportedQueries with dates and customer scope. Unknown scopes return readyForSql=false.",
    inputSchema: z
      .object({
        mode: z.literal("metric_query"),
        metricIds: z.array(boundedText(120)).min(1).max(5),
        time: time.nullish().transform((value) => value ?? undefined),
        customer: boundedText(240)
          .nullish()
          .transform((value) => value ?? undefined),
        limit: z
          .number()
          .int()
          .positive()
          .max(5000)
          .nullish()
          .transform((value) => value ?? undefined),
      })
      .strict(),
    outputSchema: jsonObject,
  },
  execute_sql: {
    description: "Execute one read-only SQL token supported by the frozen fixture world.",
    inputSchema: z.object({ sql: z.string().min(1) }).strict(),
    outputSchema: jsonObject,
  },
} as const;

export type FixtureToolName = keyof typeof fixtureToolDefinitions;

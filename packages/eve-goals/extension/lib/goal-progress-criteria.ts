import { z } from "zod";
import { ENVELOPE_JSON_PROPS, GoalEnvelopeSchema } from "./goal-progress-lifecycle.ts";

export const CRITERION_KINDS = ["check", "judge"] as const;
export const CriterionKindSchema = z.enum(CRITERION_KINDS);
export type CriterionKind = z.infer<typeof CriterionKindSchema>;

export const VERDICT_RESULT_KINDS = ["metric", "check", "judge"] as const;
export const VerdictResultKindSchema = z.enum(VERDICT_RESULT_KINDS);
export type VerdictResultKind = z.infer<typeof VerdictResultKindSchema>;

const EVIDENCE_PREFIXES = ["diff:", "cmd:", "file:", "image:"] as const;

export function isValidEvidenceSpec(spec: string): boolean {
  if (spec === "diff") return true;
  for (const prefix of EVIDENCE_PREFIXES) {
    if (spec.startsWith(prefix) && spec.slice(prefix.length).trim().length > 0) return true;
  }
  return false;
}

export const GoalCriterionSchema = z
  .object({
    id: z.string().min(1),
    kind: CriterionKindSchema,
    text: z.string().min(1).max(300),
    command: z.string().min(1).optional(),
    evidence: z.array(z.string().min(1)).min(1).max(4).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.id === "metric") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["id"],
        message: 'Criterion id "metric" is reserved for the frozen goal.contract@1 metric.',
      });
    }
    if (item.kind === "check") {
      if (!item.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: 'Check criterion requires a non-empty "command".',
        });
      }
      if (item.evidence !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["evidence"],
          message: 'Check criterion must not specify "evidence".',
        });
      }
    } else if (item.kind === "judge") {
      if (!item.evidence || item.evidence.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["evidence"],
          message: 'Judge criterion requires 1 to 4 "evidence" specs.',
        });
      } else {
        for (let i = 0; i < item.evidence.length; i++) {
          if (!isValidEvidenceSpec(item.evidence[i]!)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["evidence", i],
              message: `Invalid evidence spec "${item.evidence[i]}"; expected "diff", "diff:<pathspec>", "cmd:<shell>", "file:<path>", or "image:<path>".`,
            });
          }
        }
      }
      if (item.command !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: 'Judge criterion must not specify "command".',
        });
      }
    }
  });
export type GoalCriterion = z.infer<typeof GoalCriterionSchema>;

const GoalCriteriaBaseObject = z
  .object({
    criteria: z.array(GoalCriterionSchema).min(1).max(8),
    guards: z.array(z.string().min(1)).optional(),
  })
  .strict();

function refineUniqueCriterionIds(
  val: { criteria: readonly GoalCriterion[] },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < val.criteria.length; i++) {
    const id = val.criteria[i]!.id;
    if (seen.has(id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["criteria", i, "id"],
        message: `Duplicate criterion id "${id}".`,
      });
    }
    seen.add(id);
  }
}

export const GoalCriteriaPayloadSchema =
  GoalCriteriaBaseObject.superRefine(refineUniqueCriterionIds);
export type GoalCriteriaPayload = z.infer<typeof GoalCriteriaPayloadSchema>;

export const GoalCriteriaSchema = GoalEnvelopeSchema.merge(GoalCriteriaBaseObject)
  .strict()
  .superRefine(refineUniqueCriterionIds);
export type GoalCriteria = z.infer<typeof GoalCriteriaSchema>;

export const VerdictCiteSchema = z
  .object({
    evidence: z.string().min(1),
    quote: z.string().min(1),
  })
  .strict();
export type VerdictCite = z.infer<typeof VerdictCiteSchema>;

export const GoalVerdictResultSchema = z
  .object({
    id: z.string().min(1),
    kind: VerdictResultKindSchema,
    pass: z.boolean(),
    value: z.number().optional(),
    exit: z.number().int().optional(),
    cites: z.array(VerdictCiteSchema).max(2).optional(),
    note: z.string().max(300).optional(),
  })
  .strict();
export type GoalVerdictResult = z.infer<typeof GoalVerdictResultSchema>;

export const GoalVerdictSchema = GoalEnvelopeSchema.extend({
  exp: z.string().min(1),
  base: z.string().min(1),
  head: z.string().min(1),
  measured: z.number().int().positive(),
  achieved: z.boolean(),
  results: z.array(GoalVerdictResultSchema),
  evidence: z.string().min(1).optional(),
  receipt: z.string().min(1),
}).strict();
export type GoalVerdict = z.infer<typeof GoalVerdictSchema>;

export const GOAL_CRITERIA_SCHEMAS: Record<
  "goal.criteria" | "goal.verdict",
  { version: 1; schema: z.ZodType; jsonSchema: Record<string, unknown> }
> = {
  "goal.criteria": {
    version: 1,
    schema: GoalCriteriaSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "criteria"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        criteria: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "text"],
            properties: {
              id: { type: "string", minLength: 1 },
              kind: { type: "string", enum: [...CRITERION_KINDS] },
              text: { type: "string", minLength: 1, maxLength: 300 },
              command: { type: "string", minLength: 1 },
              evidence: {
                type: "array",
                minItems: 1,
                maxItems: 4,
                items: { type: "string", minLength: 1 },
              },
            },
          },
        },
        guards: { type: "array", items: { type: "string", minLength: 1 } },
      },
    },
  },
  "goal.verdict": {
    version: 1,
    schema: GoalVerdictSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "goal",
        "seq",
        "at",
        "exp",
        "base",
        "head",
        "measured",
        "achieved",
        "results",
        "receipt",
      ],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        exp: { type: "string", minLength: 1 },
        base: { type: "string", minLength: 1 },
        head: { type: "string", minLength: 1 },
        measured: { type: "integer", minimum: 1 },
        achieved: { type: "boolean" },
        results: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "pass"],
            properties: {
              id: { type: "string", minLength: 1 },
              kind: { type: "string", enum: [...VERDICT_RESULT_KINDS] },
              pass: { type: "boolean" },
              value: { type: "number" },
              exit: { type: "integer" },
              cites: {
                type: "array",
                maxItems: 2,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["evidence", "quote"],
                  properties: {
                    evidence: { type: "string", minLength: 1 },
                    quote: { type: "string", minLength: 1 },
                  },
                },
              },
              note: { type: "string", maxLength: 300 },
            },
          },
        },
        evidence: { type: "string", minLength: 1 },
        receipt: { type: "string", minLength: 1 },
      },
    },
  },
};

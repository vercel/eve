import { z } from "zod";

const GOAL_STATES_V1 = [
  "requested",
  "opening",
  "qualifying",
  "running",
  "blocked",
  "awaiting_approval",
  "halting",
  "completed",
  "failed",
  "canceled",
] as const;

const EVIDENCE_PREFIXES_V1 = ["diff:", "cmd:", "file:", "image:"] as const;

function isValidEvidenceSpecV1(spec: string): boolean {
  if (spec === "diff") return true;
  for (const prefix of EVIDENCE_PREFIXES_V1) {
    if (spec.startsWith(prefix) && spec.slice(prefix.length).trim().length > 0) return true;
  }
  return false;
}

export const GoalTargetV1Schema = z.union([
  z.object({ repo: z.string().min(1), branch: z.string().min(1) }).strict(),
  z.object({ live: z.string().min(1) }).strict(),
]);

export const GoalMetricCheckV1Schema = z
  .object({
    kind: z.literal("metric"),
    command: z.string().min(1),
    metric: z.string().min(1),
    unit: z.string().min(1).optional(),
    direction: z.enum(["min", "max"]),
    target: z.number(),
  })
  .strict();

export const GoalCriterionV1Schema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["check", "judge"]),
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
        message: 'Criterion id "metric" is reserved for the metric check.',
      });
    }
    if (item.kind === "check") {
      if (!item.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: 'Check criterion requires "command".',
        });
      }
      if (item.evidence !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["evidence"],
          message: 'Check criterion must not specify "evidence".',
        });
      }
    } else {
      if (!item.evidence || item.evidence.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["evidence"],
          message: 'Judge criterion requires 1 to 4 "evidence" specs.',
        });
      } else {
        for (let i = 0; i < item.evidence.length; i++) {
          if (!isValidEvidenceSpecV1(item.evidence[i]!)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["evidence", i],
              message: `Invalid evidence spec "${item.evidence[i]}".`,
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

export const GoalCheckV1Schema = z.union([GoalMetricCheckV1Schema, GoalCriterionV1Schema]);
export type GoalCheckV1 = z.infer<typeof GoalCheckV1Schema>;

export function goalCheckIdV1(check: GoalCheckV1): string {
  return check.kind === "metric" ? "metric" : check.id;
}

export const GoalSpecV1Schema = z
  .object({
    outcome: z.string().min(1),
    target: GoalTargetV1Schema.optional(),
    checks: z.array(GoalCheckV1Schema),
    guards: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    let metrics = 0;
    let criteria = 0;
    const seen = new Set<string>();
    for (let i = 0; i < spec.checks.length; i++) {
      const check = spec.checks[i]!;
      if (check.kind === "metric") metrics++;
      else criteria++;
      const id = goalCheckIdV1(check);
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checks", i],
          message: `Duplicate check id "${id}".`,
        });
      }
      seen.add(id);
    }
    if (metrics > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checks"],
        message: "At most one metric check is allowed.",
      });
    }
    if (criteria > 8) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checks"],
        message: "At most eight criteria are allowed.",
      });
    }
  });

export const GoalSourceV1Schema = z.union([
  z.object({ kind: z.literal("ask"), messageId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("intent"), recordId: z.string().min(1) }).strict(),
]);

export const GoalRequestV1Schema = z
  .object({
    slug: z.string().min(1),
    goal: z.string().min(1),
    budgetUsd: z.number().positive().optional(),
    timeoutSec: z.number().int().positive().optional(),
    maxExperiments: z.number().int().positive().optional(),
    repo: z.string().min(1).optional(),
    metricCmd: z.string().min(1).optional(),
  })
  .strict();

export const GoalClientOptionsV1Schema = z
  .object({
    labels: z.record(z.string().min(1), z.string()).optional(),
    notify: z
      .object({
        channel: z.string().min(1),
        mention: z.string().min(1).optional(),
        states: z.array(z.enum(GOAL_STATES_V1)).min(1).optional(),
      })
      .strict()
      .optional(),
    channels: z
      .object({
        human: z.string().min(1).optional(),
        events: z.string().min(1).optional(),
        journal: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    maxInflight: z.number().int().positive().optional(),
  })
  .strict();

export const GoalResultV1Schema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["metric", "check", "judge"]),
    pass: z.boolean(),
    value: z.number().optional(),
    exit: z.number().int().optional(),
    cites: z
      .array(z.object({ evidence: z.string().min(1), quote: z.string().min(1) }).strict())
      .max(2)
      .optional(),
    note: z.string().max(300).optional(),
  })
  .strict();
export type GoalResultV1 = z.infer<typeof GoalResultV1Schema>;

export const PENDING_JUDGE_NOTE = "Pending: awaiting model judge";
export const SKIPPED_JUDGE_NOTE = "Skipped: deterministic checks failed";

export function isPendingJudgeResult(
  result: Pick<GoalResultV1, "kind" | "pass" | "cites" | "note">,
): boolean {
  return (
    result.kind === "judge" &&
    !result.pass &&
    !result.cites?.length &&
    result.note === PENDING_JUDGE_NOTE
  );
}

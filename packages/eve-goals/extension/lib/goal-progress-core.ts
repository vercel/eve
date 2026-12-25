import { z } from "zod";
import {
  GOAL_CRITERIA_SCHEMAS,
  type GoalCriteria,
  type GoalVerdict,
} from "./goal-progress-criteria.ts";
import {
  ENVELOPE_JSON_PROPS,
  GOAL_LIFECYCLE_SCHEMAS,
  GOAL_STATES,
  GoalEnvelopeSchema,
  GoalStateValueSchema,
  type GoalAttempt,
  type GoalBaseline,
  type GoalCompleted,
  type GoalFailed,
  type GoalHeartbeat,
  type GoalOpened,
} from "./goal-progress-lifecycle.ts";

export * from "./goal-progress-criteria.ts";
export * from "./goal-progress-lifecycle.ts";
export * from "./goal-progress-fold.ts";

export const GoalChannelsSchema = z.object({
  human: z.string().min(1),
  events: z.string().min(1),
  journal: z.string().min(1),
});
export type GoalChannels = z.infer<typeof GoalChannelsSchema>;

export const GoalRequestSchema = z.object({
  slug: z.string().min(1),
  goal: z.string().min(1),
  budgetUsd: z.number().positive(),
  timeoutSec: z.number().int().positive(),
  maxExperiments: z.number().int().positive().optional(),
  repo: z.string().min(1).optional(),
  metricCmd: z.string().min(1).optional(),
});
export type GoalRequest = z.infer<typeof GoalRequestSchema>;

export const GoalStateSchema = GoalEnvelopeSchema.extend({
  state: GoalStateValueSchema,
  reason: z.string().min(1).optional(),
  by: z.string().min(1),
  spentUsd: z.number().nonnegative().optional(),
  budgetUsd: z.number().positive().optional(),
  overshootUsd: z.number().nonnegative().optional(),
});
export type GoalState = z.infer<typeof GoalStateSchema>;

export const MetricContractSchema = z.object({
  metric: z.string().min(1),
  unit: z.string().min(1).optional(),
  direction: z.enum(["min", "max"]).optional(),
  command: z.string().min(1),
  baseline: z.number(),
  target: z.number(),
  noise: z.number().nonnegative().optional(),
  guards: z.array(z.string().min(1)).optional(),
  validityNote: z.string().min(1).optional(),
});
export type MetricContract = z.infer<typeof MetricContractSchema>;

export const GoalContractSchema = GoalEnvelopeSchema.merge(MetricContractSchema);
export type GoalContract = z.infer<typeof GoalContractSchema>;

export const GOAL_EXPERIMENT_STATES = [
  "proposed",
  "dispatched",
  "measured",
  "kept",
  "rejected",
  "landed",
] as const;

export const GoalExperimentStateSchema = z.enum(GOAL_EXPERIMENT_STATES);
export type GoalExperimentState = z.infer<typeof GoalExperimentStateSchema>;

export const GoalExperimentSchema = GoalEnvelopeSchema.extend({
  exp: z.string().min(1),
  state: GoalExperimentStateSchema,
  summary: z.string().min(1),
  base: z.string().min(1),
  head: z.string().min(1).optional(),
  predicted: z.number().optional(),
  value: z.number().optional(),
  delta: z.number().optional(),
  pr: z.string().min(1).optional(),
  task: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});
export type GoalExperiment = z.infer<typeof GoalExperimentSchema>;

export const GoalMetricSchema = GoalEnvelopeSchema.extend({
  sha: z.string().min(1),
  value: z.number(),
  baseline: z.number(),
  target: z.number(),
  exps: z.array(z.string().min(1)),
  receipt: z.string().min(1),
});
export type GoalMetric = z.infer<typeof GoalMetricSchema>;

export const GoalDecisionSchema = GoalEnvelopeSchema.extend({
  id: z.string().min(1),
  kind: z.enum(["plan", "ask", "approval"]),
  state: z.enum(["made", "open", "answered"]),
  summary: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  recommended: z.string().min(1).optional(),
  answer: z.string().min(1).optional(),
  thread: z.string().min(1).optional(),
});
export type GoalDecision = z.infer<typeof GoalDecisionSchema>;

export const GoalSpendSchema = GoalEnvelopeSchema.extend({
  spentUsd: z.number().nonnegative(),
  budgetUsd: z.number().positive(),
});
export type GoalSpend = z.infer<typeof GoalSpendSchema>;

export type GoalProgressSchemaName =
  | "goal.request"
  | "goal.state"
  | "goal.contract"
  | "goal.criteria"
  | "goal.verdict"
  | "goal.experiment"
  | "goal.metric"
  | "goal.decision"
  | "goal.spend"
  | "goal.opened"
  | "goal.baseline"
  | "goal.attempt"
  | "goal.heartbeat"
  | "goal.completed"
  | "goal.failed";

export type GoalProgressEventSchemaName = Exclude<GoalProgressSchemaName, "goal.request">;

export type GoalProgressEvent =
  | { schema: "goal.state"; version: 1; data: GoalState }
  | { schema: "goal.contract"; version: 1; data: GoalContract }
  | { schema: "goal.criteria"; version: 1; data: GoalCriteria }
  | { schema: "goal.verdict"; version: 1; data: GoalVerdict }
  | { schema: "goal.experiment"; version: 1; data: GoalExperiment }
  | { schema: "goal.metric"; version: 1; data: GoalMetric }
  | { schema: "goal.decision"; version: 1; data: GoalDecision }
  | { schema: "goal.spend"; version: 1; data: GoalSpend }
  | { schema: "goal.opened"; version: 1; data: GoalOpened }
  | { schema: "goal.baseline"; version: 1; data: GoalBaseline }
  | { schema: "goal.attempt"; version: 1; data: GoalAttempt }
  | { schema: "goal.heartbeat"; version: 1; data: GoalHeartbeat }
  | { schema: "goal.completed"; version: 1; data: GoalCompleted }
  | { schema: "goal.failed"; version: 1; data: GoalFailed };

export type GoalBlock =
  | { schema: "goal.request"; version: 1; data: GoalRequest }
  | GoalProgressEvent;

export const GOAL_PROGRESS_SCHEMAS: Record<
  GoalProgressSchemaName,
  { version: 1; schema: z.ZodType; jsonSchema: Record<string, unknown> }
> = {
  "goal.request": {
    version: 1,
    schema: GoalRequestSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "goal", "budgetUsd", "timeoutSec"],
      properties: {
        slug: { type: "string", minLength: 1 },
        goal: { type: "string", minLength: 1 },
        budgetUsd: { type: "number", exclusiveMinimum: 0 },
        timeoutSec: { type: "integer", minimum: 1 },
        maxExperiments: { type: "integer", minimum: 1 },
        repo: { type: "string", minLength: 1 },
        metricCmd: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.state": {
    version: 1,
    schema: GoalStateSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "state", "by"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        state: { type: "string", enum: [...GOAL_STATES] },
        reason: { type: "string", minLength: 1 },
        by: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.contract": {
    version: 1,
    schema: GoalContractSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "metric", "command", "baseline", "target"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        metric: { type: "string", minLength: 1 },
        unit: { type: "string", minLength: 1 },
        direction: { type: "string", enum: ["min", "max"] },
        command: { type: "string", minLength: 1 },
        baseline: { type: "number" },
        target: { type: "number" },
        noise: { type: "number", minimum: 0 },
        guards: { type: "array", items: { type: "string", minLength: 1 } },
        validityNote: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.experiment": {
    version: 1,
    schema: GoalExperimentSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "exp", "state", "summary", "base"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        exp: { type: "string", minLength: 1 },
        state: { type: "string", enum: [...GOAL_EXPERIMENT_STATES] },
        summary: { type: "string", minLength: 1 },
        base: { type: "string", minLength: 1 },
        head: { type: "string", minLength: 1 },
        predicted: { type: "number" },
        value: { type: "number" },
        delta: { type: "number" },
        pr: { type: "string", minLength: 1 },
        task: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.metric": {
    version: 1,
    schema: GoalMetricSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "sha", "value", "baseline", "target", "exps", "receipt"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        sha: { type: "string", minLength: 1 },
        value: { type: "number" },
        baseline: { type: "number" },
        target: { type: "number" },
        exps: { type: "array", items: { type: "string", minLength: 1 } },
        receipt: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.decision": {
    version: 1,
    schema: GoalDecisionSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "id", "kind", "state", "summary"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        id: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["plan", "ask", "approval"] },
        state: { type: "string", enum: ["made", "open", "answered"] },
        summary: { type: "string", minLength: 1 },
        options: { type: "array", items: { type: "string", minLength: 1 } },
        recommended: { type: "string", minLength: 1 },
        answer: { type: "string", minLength: 1 },
        thread: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.spend": {
    version: 1,
    schema: GoalSpendSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "spentUsd", "budgetUsd"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        spentUsd: { type: "number", minimum: 0 },
        budgetUsd: { type: "number", exclusiveMinimum: 0 },
      },
    },
  },
  ...GOAL_CRITERIA_SCHEMAS,
  ...GOAL_LIFECYCLE_SCHEMAS,
};

export function isKnownGoalSchema(name: string): name is GoalProgressSchemaName {
  return Object.prototype.hasOwnProperty.call(GOAL_PROGRESS_SCHEMAS, name);
}

export type BlockValidationResult =
  | { ok: true; block: GoalBlock }
  | { ok: false; code: "invalid_block"; message: string };

export function validateGoalProgressBlock(
  schemaName: string,
  version: number,
  data: unknown,
): BlockValidationResult {
  if (!isKnownGoalSchema(schemaName)) {
    return { ok: false, code: "invalid_block", message: `Unknown goal schema "${schemaName}".` };
  }
  const entry = GOAL_PROGRESS_SCHEMAS[schemaName];
  if (version !== entry.version) {
    return {
      ok: false,
      code: "invalid_block",
      message: `Unsupported version ${version} for schema "${schemaName}" (expected ${entry.version}).`,
    };
  }
  const parsed = entry.schema.safeParse(data);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "data"}: ${issue.message}`)
      .join("; ");
    return {
      ok: false,
      code: "invalid_block",
      message: `Invalid ${schemaName}@${version} block: ${detail}`,
    };
  }
  return {
    ok: true,
    block: { schema: schemaName, version: 1, data: parsed.data } as GoalBlock,
  };
}

export function formatGoalProgressBlock(
  schemaName: GoalProgressSchemaName,
  version: 1,
  data: unknown,
  summaryLine?: string,
): string {
  const checked = validateGoalProgressBlock(schemaName, version, data);
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  const sanitizedSummary = summaryLine
    ?.replace(/[\r\n]+/g, " ")
    .replace(/`{3,}/g, (r) => "'".repeat(r.length))
    .trim();
  const fence = `\`\`\`json#${schemaName}@${version}\n${JSON.stringify(checked.block.data)}\n\`\`\``;
  return sanitizedSummary ? `${sanitizedSummary}\n\n${fence}` : fence;
}

const BLOCK_FENCE_RE = /```json#([a-z0-9._-]+)@(\d+)\r?\n([\s\S]*?)\r?\n```/;

export function parseGoalProgressBlock(text: string): GoalBlock | null {
  const match = BLOCK_FENCE_RE.exec(text);
  if (!match) return null;
  const schemaName = match[1]!;
  const version = Number(match[2]!);
  if (!isKnownGoalSchema(schemaName) || version !== GOAL_PROGRESS_SCHEMAS[schemaName].version)
    return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[3]!);
  } catch {
    return null;
  }
  const checked = validateGoalProgressBlock(schemaName, version, raw);
  return checked.ok ? checked.block : null;
}

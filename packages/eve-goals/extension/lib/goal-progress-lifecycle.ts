import { z } from "zod";

export const GOAL_STATES = [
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

export const GoalStateValueSchema = z.enum(GOAL_STATES);
export type GoalStateValue = z.infer<typeof GoalStateValueSchema>;

export const HALTED_GOAL_STATES: ReadonlySet<GoalStateValue> = new Set([
  "halting",
  "completed",
  "failed",
  "canceled",
]);

export const GoalEnvelopeSchema = z.object({
  goal: z.string().min(1),
  seq: z.number().int().positive(),
  at: z.string().min(1),
});
export type GoalEnvelope = z.infer<typeof GoalEnvelopeSchema>;

export const ENVELOPE_JSON_PROPS = {
  goal: { type: "string", minLength: 1 },
  seq: { type: "integer", minimum: 1 },
  at: { type: "string", minLength: 1 },
} as const;

export const GoalOpenedSchema = GoalEnvelopeSchema.extend({
  by: z.string().min(1),
  title: z.string().min(1).optional(),
  budgetUsd: z.number().positive().optional(),
  timeoutSec: z.number().int().positive().optional(),
}).strict();
export type GoalOpened = z.infer<typeof GoalOpenedSchema>;

export const GoalBaselineSchema = GoalEnvelopeSchema.extend({
  metric: z.string().min(1),
  value: z.number(),
  target: z.number().optional(),
  unit: z.string().min(1).optional(),
  sha: z.string().min(1).optional(),
  receipt: z.string().min(1).optional(),
}).strict();
export type GoalBaseline = z.infer<typeof GoalBaselineSchema>;

export const GoalAttemptSchema = GoalEnvelopeSchema.extend({
  attempt: z.number().int().positive(),
  summary: z.string().min(1),
  status: z.enum(["started", "succeeded", "failed", "skipped"]).optional(),
  value: z.number().optional(),
  delta: z.number().optional(),
  pr: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
}).strict();
export type GoalAttempt = z.infer<typeof GoalAttemptSchema>;

export const GoalHeartbeatSchema = GoalEnvelopeSchema.extend({
  state: GoalStateValueSchema,
  phase: z.string().min(1).optional(),
  elapsedSec: z.number().nonnegative().optional(),
  activeSessions: z.number().int().nonnegative().optional(),
  spentUsd: z.number().nonnegative().optional(),
  summary: z.string().min(1).optional(),
}).strict();
export type GoalHeartbeat = z.infer<typeof GoalHeartbeatSchema>;

export const GoalCompletedSchema = GoalEnvelopeSchema.extend({
  by: z.string().min(1),
  summary: z.string().min(1),
  value: z.number().optional(),
  target: z.number().optional(),
  spentUsd: z.number().nonnegative().optional(),
  pr: z.string().min(1).optional(),
}).strict();
export type GoalCompleted = z.infer<typeof GoalCompletedSchema>;

export const GoalFailedSchema = GoalEnvelopeSchema.extend({
  by: z.string().min(1),
  reason: z.string().min(1),
  summary: z.string().min(1).optional(),
  spentUsd: z.number().nonnegative().optional(),
}).strict();
export type GoalFailed = z.infer<typeof GoalFailedSchema>;

export const GOAL_LIFECYCLE_SCHEMAS = {
  "goal.opened": {
    version: 1 as const,
    schema: GoalOpenedSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "by"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        by: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        budgetUsd: { type: "number", exclusiveMinimum: 0 },
        timeoutSec: { type: "integer", minimum: 1 },
      },
    },
  },
  "goal.baseline": {
    version: 1 as const,
    schema: GoalBaselineSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "metric", "value"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        metric: { type: "string", minLength: 1 },
        value: { type: "number" },
        target: { type: "number" },
        unit: { type: "string", minLength: 1 },
        sha: { type: "string", minLength: 1 },
        receipt: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.attempt": {
    version: 1 as const,
    schema: GoalAttemptSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "attempt", "summary"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        attempt: { type: "integer", minimum: 1 },
        summary: { type: "string", minLength: 1 },
        status: { type: "string", enum: ["started", "succeeded", "failed", "skipped"] },
        value: { type: "number" },
        delta: { type: "number" },
        pr: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.heartbeat": {
    version: 1 as const,
    schema: GoalHeartbeatSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "state"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        state: { type: "string", enum: [...GOAL_STATES] },
        phase: { type: "string", minLength: 1 },
        elapsedSec: { type: "number", minimum: 0 },
        activeSessions: { type: "integer", minimum: 0 },
        spentUsd: { type: "number", minimum: 0 },
        summary: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.completed": {
    version: 1 as const,
    schema: GoalCompletedSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "by", "summary"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        by: { type: "string", minLength: 1 },
        summary: { type: "string", minLength: 1 },
        value: { type: "number" },
        target: { type: "number" },
        spentUsd: { type: "number", minimum: 0 },
        pr: { type: "string", minLength: 1 },
      },
    },
  },
  "goal.failed": {
    version: 1 as const,
    schema: GoalFailedSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal", "seq", "at", "by", "reason"],
      properties: {
        ...ENVELOPE_JSON_PROPS,
        by: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
        summary: { type: "string", minLength: 1 },
        spentUsd: { type: "number", minimum: 0 },
      },
    },
  },
};

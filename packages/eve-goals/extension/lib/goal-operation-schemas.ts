import { z } from "zod";
import { GoalClientOptionsSchema } from "./goal-client.ts";

export const MAX_GOAL_TIMEOUT_SEC = 1_209_600;

export const GoalOptionsSchema = z
  .object({
    maxInflight: z.number().int().positive().optional(),
  })
  .passthrough();

export type GoalOptions = z.infer<typeof GoalOptionsSchema>;

export const CreateGoalInputSchema = z.object({
  goal: z.string().min(1),
  budgetUsd: z.number().positive(),
  startKey: z.string().min(1),
  timeoutSec: z
    .number()
    .int()
    .positive()
    .max(MAX_GOAL_TIMEOUT_SEC)
    .describe(`Wall-clock timeout in seconds (maximum ${MAX_GOAL_TIMEOUT_SEC} / 14 days).`)
    .optional(),
  maxExperiments: z.number().int().positive().optional(),
  maxInflight: z.number().int().positive().optional(),
  repo: z.string().min(1).optional(),
  metricCmd: z.string().min(1).optional(),
  board: z.string().min(1).optional(),
  openGoalsSeen: z.array(z.string().min(1)).optional(),
  clientOptions: GoalClientOptionsSchema.optional(),
});

export type CreateGoalInput = z.infer<typeof CreateGoalInputSchema>;

export const UpdateGoalBudgetInputSchema = z.object({
  budgetUsd: z.number().positive(),
});

export type UpdateGoalBudgetInput = z.infer<typeof UpdateGoalBudgetInputSchema>;

export const StopGoalOperationInputSchema = z.object({
  slug: z.string().trim().min(1),
});

export const CompleteGoalOperationInputSchema = z.object({
  slug: z.string().trim().min(1),
});

export const UpdateGoalBudgetOperationInputSchema = UpdateGoalBudgetInputSchema.extend({
  slug: z.string().trim().min(1),
});

export const GOAL_TOOL_OPERATIONS = {
  "goal.create": {
    description:
      "Start a new autonomous goal with a budget and optional repository or metric command.",
    input: CreateGoalInputSchema,
  },
  "goal.stop": {
    description: "Stop a running autonomous goal by its slug.",
    input: StopGoalOperationInputSchema,
  },
  "goal.complete": {
    description: "Complete a running autonomous goal by its slug and run deterministic cleanup.",
    input: CompleteGoalOperationInputSchema,
  },
  "goal.budget.update": {
    description: "Update an active autonomous goal's USD budget cap mid-flight.",
    input: UpdateGoalBudgetOperationInputSchema,
  },
} as const;

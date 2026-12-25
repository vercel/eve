import { z } from "zod";
import { GoalChannelsSchema, GoalStateValueSchema } from "./goal-progress-core.ts";

export const GoalChannelOverridesSchema = GoalChannelsSchema.partial().strict();

export const GoalNotifyTargetSchema = z
  .object({
    channel: z.string().min(1),
    mention: z.string().min(1).optional(),
    states: z.array(GoalStateValueSchema).min(1).optional(),
  })
  .strict();

export const MANAGED_GOAL_LABEL_KEYS = [
  "origin.thread",
  "managed.schedule",
  "managed.recipe.agent",
  "board.task",
  "goal.log",
] as const;

const MANAGED_GOAL_LABEL_KEY_SET: ReadonlySet<string> = new Set(MANAGED_GOAL_LABEL_KEYS);

export const GoalClientOptionsSchema = z
  .object({
    labels: z
      .record(z.string().min(1), z.string())
      .superRefine((labels, ctx) => {
        for (const key of Object.keys(labels)) {
          if (MANAGED_GOAL_LABEL_KEY_SET.has(key)) {
            ctx.addIssue({
              code: "custom",
              path: [key],
              message: `The \`${key}\` label is managed and cannot be set via goal_create labels.`,
            });
          }
        }
      })
      .optional(),
    notify: GoalNotifyTargetSchema.optional(),
    channels: GoalChannelOverridesSchema.optional(),
    maxInflight: z.number().int().positive().optional(),
  })
  .strict();

export type GoalChannelOverrides = z.infer<typeof GoalChannelOverridesSchema>;
export type GoalNotifyTarget = z.infer<typeof GoalNotifyTargetSchema>;
export type GoalClientOptions = z.infer<typeof GoalClientOptionsSchema>;

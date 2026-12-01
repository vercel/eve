import { z } from "zod";

const reactionTypeSchema = z.enum([
  "thumbs_up",
  "thumbs_down",
  "heart",
  "laugh",
  "exclamation",
  "question",
]);

export const reactToMessageOutputSchema = z.object({
  operation: z.enum(["add", "remove"]).default("add"),
  type: reactionTypeSchema,
});

export const addReactionToMessageOutputSchema = reactToMessageOutputSchema.extend({
  operation: z.literal("add").default("add"),
});

export const reactToMessageToolResultSchema = z.object({
  kind: z.literal("tool-result"),
  output: reactToMessageOutputSchema,
  toolName: z.literal("react_to_message"),
});

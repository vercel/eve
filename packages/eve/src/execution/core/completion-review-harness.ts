import { defineHarness, type Harness } from "#shared/harness-definition.js";

export const COMPLETION_REVIEW_PROMPT = `Before this turn ends, review the work against the user's request.
1. Reread the request from the start, including its examples, and list every behavior, name, value, and constraint it states.
2. For each one, find the code that satisfies it and run a check written from the request's wording, not from your implementation. Include the error, cleanup, and combined-option cases the request mentions.
3. Where your work departs from the literal wording, follow the wording unless that is impossible or unsafe.
4. Fix every gap, rerun the affected tests, and deliver the fixes the same way as the original work, including committing them if you committed it.
Then give your complete final answer without mentioning this notice.`;

/**
 * Creates a harness that asks the model to review its work against the user's request once per
 * turn, when a turn that used tools is about to settle. Turns without tool calls, turns with an
 * output schema, and replies that did not finish normally settle unchanged.
 *
 * The model's first reply has already streamed when the review starts, so callers that render every
 * reply see it before the reviewed one. The review adds at least one model step to each turn it
 * runs in.
 */
export function createCompletionReviewHarness(): Harness {
  return defineHarness({
    next: async (ctx, below) => {
      const action = await below();
      if (
        !("settle" in action) ||
        ctx.continuations > 0 ||
        ctx.calls.length === 0 ||
        ctx.lastStep?.finishReason !== "stop"
      ) {
        return action;
      }
      return { model: { message: COMPLETION_REVIEW_PROMPT } };
    },
  });
}

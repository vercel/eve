import { committedMessages } from "#harness/session-machine/commit.js";
import { postReply } from "#harness/session-machine/content.js";
import { settleTurn } from "#harness/step/after-model.js";
import { openTurn, type Step } from "#harness/step/context.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessStepInput, StepResult } from "#harness/types.js";

export function isReplyInput(step: Step, input: HarnessStepInput | undefined): boolean {
  const rows = step.view().projection.view.deliveries;
  return input?.deliveries?.some(({ deliveryId }) => rows[deliveryId]?.reply === true) === true;
}

export async function replyDirectly(step: Step, input: HarnessStepInput): Promise<StepResult> {
  const text = input.message;
  if (typeof text !== "string") {
    throw new Error("A direct reply carries its text as a string message.");
  }
  const failed = await openTurn(step, { deliveries: input.deliveries, input: [] });
  if (failed !== undefined) return failed;
  throwIfTurnAborted(step.config.abortSignal);
  const reply = postReply(step.view(), text);
  await step.apply(reply, [...step.session.history, ...committedMessages(reply)]);
  return settleTurn(step, { stepOutput: text });
}

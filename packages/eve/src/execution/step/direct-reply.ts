import { settleTurn } from "#execution/step/after-model.js";
import {
  failTurnForEffect,
  openTurn,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import { committedMessages } from "#harness/session-machine/commit.js";
import { postReply } from "#harness/session-machine/content.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { HarnessStepInput, StepResult } from "#harness/types.js";

export function isReplyInput(store: SessionStore, input: HarnessStepInput | undefined): boolean {
  const rows = store.view().projection.view.deliveries;
  return input?.deliveries?.some(({ deliveryId }) => rows[deliveryId]?.reply === true) === true;
}

export async function replyDirectly(
  runtime: StepRuntime,
  store: SessionStore,
  input: HarnessStepInput,
): Promise<StepResult> {
  const text = input.message;
  if (typeof text !== "string") {
    throw new Error("A direct reply carries its text as a string message.");
  }
  const failed = await openTurn(runtime, store, {
    deliveries: input.deliveries,
    input: [],
    ...(input.metadata !== undefined && { metadata: input.metadata }),
  });
  if (failed !== undefined) return failed;
  const hookFailed = await failTurnForEffect(runtime, store);
  if (hookFailed !== undefined) return hookFailed;
  throwIfTurnAborted(runtime.config.abortSignal);
  const reply = postReply(store.view(), text);
  await store.apply(reply, [...store.session().history, ...committedMessages(reply)]);
  return settleTurn(runtime, store, { stepOutput: text });
}

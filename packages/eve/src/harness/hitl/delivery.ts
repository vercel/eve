import { openRequests, promptQueueHead } from "#protocol/session-projection/reader.js";

import { answerFromText } from "#shared/resolve-text.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import { readAnswerText, readInputText } from "#shared/input-text.js";
import type { Answer } from "#shared/input.js";
import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";
import { batchApprovalAsks } from "#harness/session-machine/suspended-steps.js";
import { ownOpenRequestIds } from "#harness/session-machine/view.js";
import type { SessionView } from "#harness/session-machine/view.js";
import {
  compactInput,
  isEmptyInput,
  turnInputOnly,
  withoutTurnInput,
  type ResolvedStepInput,
} from "./input-queue.js";

export { compactInput, isEmptyInput, turnInputOnly, withoutTurnInput, type ResolvedStepInput };

export function awaitedRequestIds(view: SessionView): ReadonlySet<string> {
  const tables = view.projection.view;
  return new Set([
    ...ownOpenRequestIds(view),
    ...(view.turn.continuations ?? []).flatMap((entry) =>
      (entry.waiting?.hookTokens ?? []).filter((id) => tables.interactions[id]?.status === "open"),
    ),
    ...view.turn.batches.flatMap((batch) =>
      batchApprovalAsks(batch)
        .filter((ask) => tables.interactions[ask.interactionId] === undefined)
        .map((ask) => ask.interactionId),
    ),
  ]);
}

export function resolveTextInput(
  view: SessionTables,
  stepInput: HarnessStepInput | undefined,
): ResolvedStepInput | undefined {
  const text = readAnswerText(stepInput);
  if (stepInput === undefined || text === undefined) return stepInput;
  const batchRequestIds = new Set(openRequests(view).map((row) => row.interactionId));
  if (stepInput.answers?.some((answer) => batchRequestIds.has(answer.interactionId))) {
    return stepInput;
  }
  const first = promptQueueHead(view);
  const response = first === undefined ? undefined : answerFromText(text, first);
  const answers = typedAnswers(stepInput, response === undefined ? [] : [response]);
  if (answers === undefined) return stepInput;
  return compactInput(consumeTypedMessage(stepInput, answers));
}

export function resolveTypedApproval(
  view: Pick<SessionView, "projection" | "turn">,
  stepInput: HarnessStepInput | undefined,
): ResolvedStepInput | undefined {
  const text = readAnswerText(stepInput);
  if (stepInput === undefined || text === undefined) return stepInput;
  const answered = new Set((stepInput.answers ?? []).map(({ interactionId }) => interactionId));
  const first = promptQueueHead(view.projection.view, (interactionId) =>
    answered.has(interactionId),
  );
  if (first === undefined) return stepInput;
  const parkedOwnApproval =
    first.request.kind === "approval" &&
    view.turn.batches.some((batch) =>
      batchApprovalAsks(batch).some((ask) => ask.interactionId === first.interactionId),
    );
  const hooked = (view.turn.continuations ?? []).some(
    (entry) => entry.waiting?.hookTokens?.includes(first.interactionId) === true,
  );
  if (!parkedOwnApproval && !hooked) return stepInput;
  const allowFreeformQuestion =
    readInputText(stepInput) !== undefined ||
    stepInput.deliveries?.some(
      (d) => d.source !== undefined && "channel" in d.source && d.source.channel !== undefined,
    ) === true;
  const response =
    first.request.kind === "approval" || first.request.kind === "budget"
      ? answerFromText(text, first)
      : first.request.kind === "question"
        ? allowFreeformQuestion
          ? answerFromText(text, first)
          : (first.request.options?.length ?? 0) > 0
            ? answerFromText(text, {
                interactionId: first.interactionId,
                request: { allowFreeform: false, options: first.request.options },
              })
            : undefined
        : undefined;
  const answers = typedAnswers(stepInput, response === undefined ? [] : [response]);
  if (answers === undefined) return stepInput;
  return consumeTypedMessage(stepInput, answers);
}

function consumeTypedMessage(
  input: HarnessStepInput,
  answers: readonly SubmittedAnswer[],
): ResolvedStepInput {
  return {
    ...input,
    answers: [...(input.answers ?? []), ...answers],
    context: undefined,
    deliveries: withoutHistory(input.deliveries),
    history: undefined,
    message: undefined,
    messageConsumed: true,
  };
}

export function withoutHistory(
  deliveries: HarnessStepInput["deliveries"],
): HarnessStepInput["deliveries"] {
  return deliveries?.map(({ history: _history, ...delivery }) => delivery);
}

function typedAnswers(
  input: HarnessStepInput,
  answers: readonly Answer[],
): readonly SubmittedAnswer[] | undefined {
  const deliveryId = input.deliveries?.at(-1)?.deliveryId;
  if (deliveryId === undefined || answers.length === 0) return undefined;
  return answers.map((answer, index) => ({
    ...answer,
    deliveryId,
    ...(input.auth !== undefined && { responder: input.auth }),
    responseId: typedResponseId(deliveryId, index),
  }));
}

export function typedResponseId(deliveryId: string, index: number): string {
  return `response_${deliveryId}_typed_${String(index)}`;
}

export function withoutResponses(
  input: ResolvedStepInput | undefined,
): HarnessStepInput | undefined {
  if (input === undefined) return undefined;
  const { answers: _answers, messageConsumed: _consumed, ...rest } = input;
  return rest;
}

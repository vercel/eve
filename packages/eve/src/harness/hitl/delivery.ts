import { openRequests, promptQueueHead } from "#protocol/session-projection/reader.js";
import {
  answeredInteractionIds,
  interactionOwner,
} from "#protocol/session-projection/selectors.js";

import { answerFromText } from "#shared/resolve-text.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import { readAnswerText } from "#shared/input-text.js";
import type { Answer } from "#shared/input.js";
import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";
import { batchApprovalAsks } from "#harness/session-machine/suspended-steps.js";
import { isDetachedOwnedBatch, ownOpenRequestIds } from "#harness/session-machine/view.js";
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
      [...(entry.waiting?.askIds ?? []), ...(entry.waiting?.hookTokens ?? [])].filter(
        (id) => tables.interactions[id]?.status === "open",
      ),
    ),
    ...view.turn.batches.flatMap((batch) =>
      batchApprovalAsks(batch)
        .filter((ask) => {
          const row = tables.interactions[ask.interactionId];
          return row === undefined || row.status === "open";
        })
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
  const first = promptQueueHead(view, (interactionId) => {
    const row = view.interactions[interactionId];
    return row !== undefined && interactionOwner(view, row).taskId !== undefined;
  });
  const response =
    first === undefined || first.request.acceptsTypedAnswers === false
      ? undefined
      : answerFromText(text, first);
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
  const isDetachedPrompt = (row: NonNullable<ReturnType<typeof promptQueueHead>>): boolean => {
    if (interactionOwner(view.projection.view, row).taskId !== undefined) return true;
    if (row.request.kind === "approval") {
      const batch = view.turn.batches.find((candidate) =>
        batchApprovalAsks(candidate).some((ask) => ask.interactionId === row.interactionId),
      );
      if (batch !== undefined && isDetachedOwnedBatch(view.turn, batch)) return true;
    }
    return false;
  };
  const isOwnAwaited = (row: NonNullable<ReturnType<typeof promptQueueHead>>): boolean =>
    !isDetachedPrompt(row) &&
    ((row.request.kind === "approval" &&
      view.turn.batches.some((batch) =>
        batchApprovalAsks(batch).some((ask) => ask.interactionId === row.interactionId),
      )) ||
      (view.turn.continuations ?? []).some(
        (entry) =>
          entry.detached !== true &&
          (entry.waiting?.askIds?.includes(row.interactionId) === true ||
            entry.waiting?.hookTokens?.includes(row.interactionId) === true),
      ));
  const first = promptQueueHead(view.projection.view, (interactionId) => {
    if (answered.has(interactionId)) return true;
    const row = view.projection.view.interactions[interactionId];
    return row !== undefined && isDetachedPrompt(row);
  });
  if (first === undefined) return stepInput;
  let response =
    first.request.acceptsTypedAnswers === false || !isOwnAwaited(first)
      ? undefined
      : first.request.kind === "approval" || first.request.kind === "budget"
        ? answerFromText(text, first)
        : first.request.kind === "question"
          ? first.origin === undefined
            ? answerFromText(text, first)
            : (first.request.options?.length ?? 0) > 0
              ? answerFromText(text, {
                  interactionId: first.interactionId,
                  request: {
                    acceptsTypedAnswers: first.request.acceptsTypedAnswers,
                    allowFreeform: false,
                    options: first.request.options,
                  },
                })
              : undefined
          : undefined;
  if (response === undefined) {
    const admitted = answeredInteractionIds(view.projection.view);
    for (const row of openRequests(view.projection.view)) {
      if (
        row.interactionId === first.interactionId ||
        row.request.kind !== "question" ||
        row.request.acceptsTypedAnswers === false ||
        answered.has(row.interactionId) ||
        admitted.has(row.interactionId) ||
        !isOwnAwaited(row) ||
        (row.request.options?.length ?? 0) === 0
      ) {
        continue;
      }
      const matched = answerFromText(text, {
        interactionId: row.interactionId,
        request: {
          acceptsTypedAnswers: row.request.acceptsTypedAnswers,
          allowFreeform: false,
          options: row.request.options,
        },
      });
      if (matched !== undefined) {
        response = matched;
        break;
      }
    }
  }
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

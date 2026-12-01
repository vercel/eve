import type { MessageContent } from "#shared/message-content.js";
import { askedCall, openRequests, promptQueueHead } from "#protocol/session-projection/reader.js";

import { answerFromText } from "#channel/resolve-text.js";
import { isSessionLimitContinuationRequestId } from "#harness/hitl/budget.js";
import { appendMessage, coalesceTurnInputs, normalizeMessage } from "#harness/messages.js";
import { ownOpenRequestIds } from "#harness/session-machine/view.js";
import type { SessionView, TurnState } from "#harness/session-machine/view.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import { attachClientContext, readClientContext } from "#internal/client-context.js";
import { readAnswerText } from "#internal/input-text.js";
import type { Answer } from "#shared/input.js";
import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";

export function deliver(
  view: SessionView,
  input: HarnessStepInput | undefined,
  options: { readonly takeQueued: boolean; readonly typedAnswers?: boolean },
): {
  readonly input?: HarnessStepInput;
  readonly displayMessage?: MessageContent;
  readonly takeQueued: boolean;
} {
  const tables = view.projection.view;
  const queued = options.takeQueued ? view.turn.queued : undefined;
  const limit = openRequests(tables).find((row) => row.request.kind === "budget");
  const incoming =
    queued !== undefined && limit !== undefined && options.typedAnswers !== false
      ? resolveTextInput(tables, input)
      : input;
  const merged =
    queued === undefined
      ? incoming
      : incoming === undefined
        ? queued
        : coalesceTurnInputs(queued, incoming);
  const pendingRequestIds = new Set([
    ...ownOpenRequestIds(view),
    ...view.turn.suspended.flatMap((step) =>
      step.requests
        .filter((ask) => tables.interactions[ask.interactionId] === undefined)
        .map((ask) => ask.interactionId),
    ),
  ]);
  const resolved = resolveStaleAnswers(merged, tables, pendingRequestIds);
  return {
    input: resolved.stepInput,
    takeQueued: options.takeQueued,
    ...(resolved.displayMessage !== undefined && { displayMessage: resolved.displayMessage }),
  };
}

export type ResolvedStepInput = HarnessStepInput & { readonly messageConsumed?: boolean };

export function resolveTextInput(
  view: SessionTables,
  stepInput: HarnessStepInput | undefined,
): ResolvedStepInput | undefined {
  if (stepInput === undefined) return stepInput;
  const batchRequestIds = new Set(openRequests(view).map((row) => row.interactionId));
  if (stepInput.answers?.some((answer) => batchRequestIds.has(answer.interactionId))) {
    return stepInput;
  }
  return answerTyped(stepInput, promptQueueHead(view), true);
}

export function resolveTypedApproval(
  view: Pick<SessionView, "projection" | "turn">,
  stepInput: HarnessStepInput | undefined,
): ResolvedStepInput | undefined {
  if (stepInput === undefined) return stepInput;
  const answered = new Set((stepInput.answers ?? []).map(({ interactionId }) => interactionId));
  const first = promptQueueHead(view.projection.view, (interactionId) =>
    answered.has(interactionId),
  );
  const parked = view.turn.suspended.some((step) =>
    step.requests.some((ask) => ask.interactionId === first?.interactionId),
  );
  if (first === undefined || !parked || first.request.kind !== "approval") return stepInput;
  return answerTyped(stepInput, first, false);
}

function answerTyped(
  input: HarnessStepInput,
  prompt: Parameters<typeof answerFromText>[1] | undefined,
  compact: boolean,
): ResolvedStepInput {
  const text = readAnswerText(input);
  if (text === undefined || prompt === undefined) return input;
  const deliveryId = input.deliveries?.at(-1)?.deliveryId;
  const response = answerFromText(text, prompt);
  if (deliveryId === undefined || response === undefined) return input;
  const answer: SubmittedAnswer = {
    ...response,
    deliveryId,
    responseId: typedResponseId(deliveryId, 0),
  };
  const consumed = consumeTypedMessage(input, [answer]);
  return compact ? compactInput(consumed) : consumed;
}

function consumeTypedMessage(
  input: HarnessStepInput,
  answers: readonly SubmittedAnswer[],
): ResolvedStepInput {
  return {
    ...input,
    answers: [...(input.answers ?? []), ...answers],
    context: undefined,
    deliveries: input.deliveries?.map(({ history: _history, ...delivery }) => delivery),
    history: undefined,
    message: undefined,
    messageConsumed: true,
  };
}

function typedResponseId(deliveryId: string, index: number): string {
  return `response_${deliveryId}_typed_${String(index)}`;
}

export function isEmptyInput(input: HarnessStepInput): boolean {
  return Object.keys(compactInput(input)).length === 0;
}

export function withoutResponses(
  input: ResolvedStepInput | undefined,
): HarnessStepInput | undefined {
  if (input === undefined) return undefined;
  const { answers: _answers, messageConsumed: _consumed, ...rest } = input;
  return rest;
}

const INPUT_FIELDS = [
  "deliveries",
  "context",
  "history",
  "answers",
  "message",
  "messageConsumed",
  "outputSchema",
] as const;

type InputField = (typeof INPUT_FIELDS)[number];

function pick(
  input: ResolvedStepInput | undefined,
  fields: readonly InputField[],
): ResolvedStepInput {
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    const value = input?.[field];
    if (value === undefined || value === false || (Array.isArray(value) && value.length === 0)) {
      continue;
    }
    picked[field] = value;
  }
  return picked as ResolvedStepInput;
}

export function turnInputOnly(input: ResolvedStepInput | undefined): HarnessStepInput | undefined {
  if (input === undefined) return undefined;
  const fields: readonly InputField[] =
    input.messageConsumed === true ? ["context", "history"] : ["context", "history", "message"];
  const turnInput = attachClientContext(pick(input, fields), readClientContext(input));
  return isEmptyInput(turnInput) ? undefined : turnInput;
}

export function withoutTurnInput(input: ResolvedStepInput | undefined): ResolvedStepInput {
  return pick(input, ["answers", "deliveries", "outputSchema"]);
}

export function compactInput(input: ResolvedStepInput | undefined): ResolvedStepInput {
  return attachClientContext(pick(input, INPUT_FIELDS), readClientContext(input));
}

export function withQueued(turn: TurnState, queued: HarnessStepInput | undefined): TurnState {
  if (queued === undefined || isEmptyInput(queued)) return turn;
  return {
    ...turn,
    queued: turn.queued === undefined ? queued : coalesceTurnInputs(turn.queued, queued),
  };
}

function resolveStaleAnswers(
  input: HarnessStepInput | undefined,
  tables: SessionTables,
  pendingRequestIds: ReadonlySet<string>,
): { readonly displayMessage?: MessageContent; readonly stepInput?: HarnessStepInput } {
  if (input === undefined) return {};
  const answers = input.answers ?? [];
  const live = answers.filter(({ interactionId }) => pendingRequestIds.has(interactionId));
  const stale = answers.filter(
    ({ interactionId }) =>
      !pendingRequestIds.has(interactionId) &&
      !isSessionLimitContinuationRequestId(interactionId) &&
      tables.interactions[interactionId]?.request.kind !== "budget",
  );
  let stepInput: HarnessStepInput = input;
  if (live.length !== answers.length) {
    const { answers: _answers, ...rest } = input;
    stepInput = live.length === 0 ? rest : { ...rest, answers: live };
  }
  if (stale.length === 0) return { stepInput };
  return {
    displayMessage: appendOptionalUserContent(
      stepInput.message,
      formatDisplayMessage(stale, tables),
    ),
    stepInput: {
      ...stepInput,
      message: appendOptionalUserContent(input.message, formatModelMessage(stale, tables)),
    },
  };
}

function formatModelMessage(responses: readonly Answer[], view: SessionTables): string {
  const resolvedResponses = responses.map((response) => {
    const row = view.interactions[response.interactionId];
    const request = row?.request;
    const option = request?.options?.find((candidate) => candidate.id === response.optionId);

    return {
      requestId: response.interactionId,
      response: {
        optionId: response.optionId,
        selectedOption:
          option === undefined
            ? undefined
            : { id: option.id, label: option.label, description: option.description },
        text: response.text,
      },
      ...(request?.kind === "approval" && {
        prompt: request.prompt,
        requestType: "approval",
        toolName: askedCall(view, row!)?.name,
      }),
    };
  });

  return [
    "The user submitted the following response to an earlier interactive prompt.",
    "Treat it as new input at the current point in the conversation and decide whether it is still relevant. This does not authorize an earlier action; request approval again if that action is still needed.",
    JSON.stringify(resolvedResponses, null, 2),
  ].join("\n");
}

function formatDisplayMessage(responses: readonly Answer[], view: SessionTables): string {
  return responses
    .map((response) => {
      if (response.text !== undefined && response.text.length > 0) {
        return response.text;
      }

      const option = view.interactions[response.interactionId]?.request.options?.find(
        (candidate) => candidate.id === response.optionId,
      );
      return option?.label ?? response.optionId ?? "Response to an earlier interactive prompt";
    })
    .join("\n");
}

function appendOptionalUserContent(
  existing: MessageContent | undefined,
  appended: string,
): MessageContent {
  const normalizedExisting = normalizeMessage(existing);
  if (normalizedExisting === undefined) {
    return appended;
  }

  return appendMessage({ appended, existing: normalizedExisting });
}

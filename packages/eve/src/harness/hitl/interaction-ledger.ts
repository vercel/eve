import { type SessionEvent } from "#protocol/session-event.js";
import { type SubmittedAnswer } from "#harness/types.js";
import {
  interactionSettled,
  responseAdmitted,
  responseSettled,
  responseSubmitted,
} from "#harness/interaction-facts.js";
import type { InteractionOutcome } from "#protocol/session-events/families/interaction.js";
import type { ResponseOutcome } from "#protocol/session-events/families/response.js";
import {
  type ResponseRow,
  type SessionView as PublicView,
} from "#protocol/session-projection/tables.js";
import type { Answer } from "#shared/input.js";
import { type ApprovedCall, type Batch } from "#harness/session-machine/view.js";

export function standingAnswers(tables: PublicView): ReadonlyMap<string, ResponseRow> {
  const standing = new Map<string, ResponseRow>();
  const rows = Object.values(tables.responses).sort((a, b) => a.introducedAt - b.introducedAt);
  for (const row of rows) {
    if (row.status === "admitted") standing.set(row.interactionId, row);
  }
  return standing;
}

export function responseOf(
  interactionId: string,
  row: ResponseRow | undefined,
): Answer | undefined {
  if (row?.value === undefined) return undefined;
  const response: { interactionId: string; optionId?: string; text?: string } = { interactionId };
  if (row.value.optionId !== undefined) response.optionId = row.value.optionId;
  if (row.value.text !== undefined) response.text = row.value.text;
  return response;
}

export interface RunnableCall {
  readonly approval: ApprovedCall;
  readonly batch: Batch;
}

export function settleInteraction(
  responses: ReturnType<typeof responseLedger>,
  interactionId: string,
  outcome: InteractionOutcome,
  options: {
    readonly answer?: ResponseRow;
    readonly reason?: string;
    readonly response?: Answer;
  } = {},
): SessionEvent {
  const { answer, reason, response } = options;
  if (answer !== undefined) responses.settle(answer.responseId, "applied");
  responses.closeOthers(interactionId, answer?.responseId);
  return interactionSettled(interactionId, outcome, {
    cause: answer === undefined ? undefined : { responseId: answer.responseId },
    reason,
    response,
  });
}

interface ResponseLedger {
  submit(
    answers: readonly SubmittedAnswer[],
    allowClosedIds?: ReadonlySet<string | undefined>,
  ): void;
  admit(responseId: string): void;
  settle(responseId: string, outcome: ResponseOutcome, reason?: string): void;
  closeOthers(interactionId: string, decidedBy: string | undefined): void;
  facts(): SessionEvent[];
}

export function responseLedger(tables: PublicView): ResponseLedger {
  const facts: SessionEvent[] = [];
  const fresh = new Map<string, SubmittedAnswer>();
  const status = new Map<string, "submitted" | "admitted" | "settled">();
  for (const row of Object.values(tables.responses)) status.set(row.responseId, row.status);
  const submit = (
    answers: readonly SubmittedAnswer[],
    allowClosedIds?: ReadonlySet<string | undefined>,
  ) => {
    for (const answer of answers) {
      const { deliveryId, interactionId, optionId, responseId, text } = answer;
      if (status.has(responseId)) continue;
      const row = tables.interactions[interactionId];
      if (row === undefined || (row.status !== "open" && !allowClosedIds?.has(responseId)))
        continue;
      fresh.set(responseId, answer);
      status.set(responseId, "submitted");
      const value: { optionId?: string; text?: string } = {};
      if (optionId !== undefined) value.optionId = optionId;
      if (text !== undefined) value.text = text;
      facts.push(responseSubmitted({ deliveryId, interactionId, responseId, value }));
    }
  };
  const interactionOf = (responseId: string) =>
    fresh.get(responseId)?.interactionId ?? tables.responses[responseId]?.interactionId;
  const order = (responseId: string) =>
    tables.responses[responseId]?.introducedAt ?? Number.MAX_SAFE_INTEGER;
  const openFor = (interactionId: string) =>
    [...status]
      .filter(([id, state]) => state !== "settled" && interactionOf(id) === interactionId)
      .map(([id]) => id)
      .sort((a, b) => order(a) - order(b));
  const settle = (responseId: string, outcome: ResponseOutcome, reason?: string) => {
    const current = status.get(responseId);
    if (current === undefined || current === "settled") return;
    status.set(responseId, "settled");
    facts.push(responseSettled(responseId, outcome, reason));
  };
  return {
    admit(responseId) {
      if (status.get(responseId) !== "submitted") return;
      const interactionId = interactionOf(responseId);
      if (interactionId !== undefined) {
        for (const other of openFor(interactionId)) {
          if (other !== responseId && status.get(other) === "admitted")
            settle(other, "abandoned", "revised");
        }
      }
      status.set(responseId, "admitted");
      facts.push(responseAdmitted(responseId));
    },
    closeOthers(interactionId, decidedBy) {
      for (const other of openFor(interactionId)) {
        if (other === decidedBy) continue;
        settle(other, status.get(other) === "admitted" ? "abandoned" : "withdrawn");
      }
    },
    facts: () => facts,
    submit,
    settle,
  };
}

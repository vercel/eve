import type { Principal } from "#protocol/session-events/envelope.js";
import type {
  InteractionOpenedData,
  InteractionOutcome,
  InteractionRequest,
  InteractionSettledData,
} from "#protocol/session-events/families/interaction.js";
import type { ResponseSettledData } from "#protocol/session-events/families/response.js";
import { interactionBatches, interactionOwner } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import {
  interaction,
  decidingAnswer,
  responderOf,
  type Interaction,
} from "#protocol/session-projection/reader.js";
import type { Answer } from "#shared/input.js";

export {
  interaction,
  signInEnding,
  type Interaction,
} from "#protocol/session-projection/reader.js";

export interface RequestBatch {
  readonly requests: readonly Interaction[];
  readonly turnId: string;
  readonly taskId?: string;
  readonly callId?: string;
}

/** How a request ended, with the answer that decided it and who gave it. */
export interface RequestSettlement {
  readonly interactionId: string;
  readonly kind: InteractionRequest["kind"];
  readonly outcome: InteractionOutcome;
  readonly reason?: string;
  readonly answer?: Answer;
  /** Who gave the deciding answer, through its delivery. */
  readonly responder?: Principal;
}

export interface RefusedAnswer {
  readonly interactionId: string;
  readonly outcome: "refused" | "failed";
  readonly reason?: string;
  readonly responder?: Principal;
}

export function requestBatchOf(
  view: SessionView,
  data: InteractionOpenedData,
): RequestBatch | undefined {
  const row = view.interactions[data.interactionId];
  const batch = interactionBatches(view).find((entries) => entries[0] === row);
  if (row === undefined || batch === undefined) return undefined;
  const requests = batch.flatMap((entry) => interaction(view, entry.interactionId) ?? []);
  if (requests.length === 0) return undefined;
  const owner = interactionOwner(view, row);
  const callId =
    (row.origin !== undefined || row.request.kind === "question") && "callId" in row.subject
      ? row.subject.callId
      : undefined;
  return {
    requests,
    turnId: owner.turnId ?? "",
    ...(owner.taskId !== undefined && { taskId: owner.taskId }),
    ...(callId !== undefined && { callId }),
  };
}

export function requestSettlementOf(
  view: SessionView,
  data: InteractionSettledData,
): RequestSettlement | undefined {
  const row = view.interactions[data.interactionId];
  if (row === undefined || row.request.kind === "sign-in") return undefined;
  const answer = decidingAnswer({ ...row, response: data.response });
  const responder =
    data.cause !== undefined && "responseId" in data.cause
      ? responderOf(view, data.cause.responseId)
      : undefined;
  return {
    interactionId: row.interactionId,
    kind: row.request.kind,
    outcome: data.outcome,
    ...(answer !== undefined && { answer }),
    ...(data.reason !== undefined && { reason: data.reason }),
    ...(responder !== undefined && { responder }),
  };
}

export function refusedAnswerOf(
  view: SessionView,
  data: ResponseSettledData,
): RefusedAnswer | undefined {
  if (data.outcome !== "refused" && data.outcome !== "failed") return undefined;
  const row = view.responses[data.responseId];
  if (row === undefined) return undefined;
  const responder = responderOf(view, data.responseId);
  return {
    interactionId: row.interactionId,
    outcome: data.outcome,
    ...(data.reason !== undefined && { reason: data.reason }),
    ...(responder !== undefined && { responder }),
  };
}

export function optionStyle(option: {
  readonly style?: string;
}): "primary" | "danger" | "default" | undefined {
  const { style } = option;
  return style === "primary" || style === "danger" || style === "default" ? style : undefined;
}

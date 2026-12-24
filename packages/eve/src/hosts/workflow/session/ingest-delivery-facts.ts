import { answerFromText } from "#shared/resolve-text.js";
import type { DeliverHookPayload, DeliverPayload } from "#channel/types.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { SessionStepState } from "#execution/publish-session-events.js";
import {
  canSupersedeWaitingTasks,
  tasksAwaitingPerson,
  type WorkflowToolTaskSummary,
} from "#execution/tools/workflow/continuation-state.js";
import { unsettledResponseInteractionIds } from "#protocol/session-projection/task-requests.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { readAnswerText } from "#shared/input-text.js";
import type { SteeringTurn } from "#kernel/admission.js";
import { promptQueueHead } from "#protocol/session-projection/reader.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

export type IngestDecision =
  | { readonly kind: "cancel-turn" }
  | { readonly kind: "consumed" }
  | { readonly kind: "queue"; readonly delivery: DeliverHookPayload }
  | { readonly kind: "steer"; readonly delivery: DeliverHookPayload; readonly context: string };

export interface IngestDeliveryInput {
  readonly delivery: DeliverHookPayload;
  readonly turn?: SteeringTurn;
}

export function waitingTasks(
  state: Pick<SessionStepState, "serializedContext" | "sessionState">,
  delivery: DeliverHookPayload,
  turn: SteeringTurn | undefined,
): readonly WorkflowToolTaskSummary[] {
  if (turn === undefined || !canSupersedeWaitingTasks(delivery, state.serializedContext, turn)) {
    return [];
  }
  const session = readDurableSession(state.sessionState);
  const excluded = new Set((delivery.deliveryMetadata ?? []).map((entry) => entry.deliveryId));
  return tasksAwaitingPerson(storedProjection(session.state).view, session.state, excluded);
}

export function answersPromptHead(view: SessionView): (payload: DeliverPayload) => boolean {
  const responded = unsettledResponseInteractionIds(view);
  const head = promptQueueHead(view, (id) => responded.has(id));
  return (payload) => {
    if ((payload.answers?.length ?? 0) > 0 || head === undefined) return false;
    const text = readAnswerText(payload);
    return text !== undefined && answerFromText(text, head) !== undefined;
  };
}

import type { DeliverHookPayload } from "#channel/types.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionStepInput } from "#execution/publish-session-events.js";
import {
  waitingTasks,
  type IngestDecision,
  type IngestDeliveryInput,
} from "#hosts/workflow/session/ingest-delivery-facts.js";
import { ingestDeliveryStep } from "#hosts/workflow/session/ingest-delivery-step.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { isStaleRelayedOrBudgetAnswer } from "#kernel/relay.js";

export type { IngestDecision, IngestDeliveryInput };

export async function ingestDelivery(
  input: SessionStepInput & IngestDeliveryInput,
): Promise<WithSessionStateDelta<IngestDecision>> {
  if (routesToChildren(input.delivery, input.sessionState)) return await ingestDeliveryStep(input);
  const waiting = waitingTasks(input, input.delivery, input.turn);
  if (waiting.length === 0) return { delivery: input.delivery, kind: "queue", stateDelta: {} };
  return await ingestDeliveryStep({ ...input, route: false, waiting });
}

function routesToChildren(delivery: DeliverHookPayload, state: DurableSessionState): boolean {
  if (state.hasProxyInputRequests) return true;
  const answers = delivery.payloads.flatMap((payload) => payload.answers ?? []);
  if (answers.length === 0) return false;
  const tables = storedProjection(readDurableSession(state).state).view;
  return answers.some((answer) => isStaleRelayedOrBudgetAnswer(tables, answer.interactionId));
}

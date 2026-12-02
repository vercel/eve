import type { DeliverHookPayload } from "#channel/types.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import {
  routeProxiedDeliverStep,
  type RoutedDeliverResult,
} from "#execution/proxied-deliver-step.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { isStaleRelayedOrBudgetAnswer } from "#harness/hitl/budget-request.js";
import { storedProjection } from "#harness/session-machine/view.js";

export async function routeDeliverToChildren(input: {
  readonly delivery: DeliverHookPayload;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sessionState: DurableSessionState;
  readonly serializedContext: Record<string, unknown>;
}): Promise<WithSessionStateDelta<RoutedDeliverResult>> {
  if (
    !input.sessionState.hasProxyInputRequests &&
    !hasStaleRelayedOrBudgetAnswer(input.delivery, input.sessionState)
  ) {
    return { kind: "continue", remainder: input.delivery, stateDelta: {} };
  }

  return await routeProxiedDeliverStep(input);
}

function hasStaleRelayedOrBudgetAnswer(
  delivery: DeliverHookPayload,
  sessionState: DurableSessionState,
): boolean {
  const answers = delivery.payloads.flatMap((payload) => payload.answers ?? []);
  if (answers.length === 0) return false;
  const tables = storedProjection(readDurableSession(sessionState).state).view;
  return answers.some((answer) => isStaleRelayedOrBudgetAnswer(tables, answer.interactionId));
}

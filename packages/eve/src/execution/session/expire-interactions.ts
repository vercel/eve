import { readDurableSession } from "#execution/durable-session-store.js";
import {
  commitSessionStep,
  type Entered,
  type PublishedSessionEvents,
  type SessionStepInput,
  type SessionStepState,
} from "#execution/publish-session-events.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { SessionStateTransition } from "#execution/session/state-delta.js";
import type { WorkflowToolRunControlMessage } from "#execution/tools/workflow/messages.js";
import { resumeRoutedHook, sessionSignInCallbacks, signInDelivery } from "#execution/hosts.js";
import { ownCallbacks, settleSignIns, signInsEnded } from "#execution/hitl/sign-in-callbacks.js";
import {
  expireApprovals,
  expireSignIns,
  INTERACTION_EXPIRED_REASON,
  isInteractionExpired,
  readHitlState,
} from "#harness/hitl/index.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { withdrawInteractions } from "#harness/session-machine/transitions.js";
import { ownOpenRequestIds, storedProjection } from "#harness/session-machine/view.js";
import { walkCauseChain } from "#shared/errors.js";
import { isRunTargetGone } from "#shared/run-errors.js";

export async function ignoreGoneHookTarget(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    if (isRunTargetGone(error)) return;
    for (const cause of walkCauseChain(error)) {
      const status =
        typeof cause === "object" && cause !== null ? Reflect.get(cause, "status") : undefined;
      if (status === 404 || status === 409 || status === 410) return;
    }
    throw error;
  }
}

export async function expireInteractionsDuringCalls(
  input: SessionStepInput & { readonly now?: number; readonly relayedOnly?: boolean },
): Promise<SessionStateTransition> {
  return await withSessionStateDelta(input, runExpireInteractionsDuringCalls);
}

async function runExpireInteractionsDuringCalls(
  input: Entered<SessionStepInput & { readonly now?: number; readonly relayedOnly?: boolean }>,
): Promise<PublishedSessionEvents> {
  const now = input.now ?? Date.now();
  const { sessionId, state } = readDurableSession(input.sessionState);
  const projection = storedProjection(state);
  const tables = projection.view;
  const admitted = new Set(
    Object.values(tables.responses)
      .filter((response) => response.status === "admitted")
      .map((response) => response.interactionId),
  );
  const expiredAsks: { readonly control: string; readonly requestId: string }[] = [];
  for (const [requestId, route] of readHitlState(state).relays) {
    if (route.workflowAsk === undefined || admitted.has(requestId)) continue;
    const row = tables.interactions[requestId];
    if (row !== undefined && isInteractionExpired(row, now)) {
      expiredAsks.push({ control: route.workflowAsk.control, requestId });
    }
  }
  for (const { control, requestId } of expiredAsks) {
    const decision: WorkflowToolRunControlMessage = { kind: "expired", requestId };
    await ignoreGoneHookTarget(resumeRoutedHook(control, decision));
  }
  if (input.relayedOnly === true) {
    return await commitSessionStep(
      input,
      (view) =>
        expiredAsks.length === 0
          ? []
          : [
              withdrawInteractions(
                view,
                expiredAsks.map((entry) => entry.requestId),
                INTERACTION_EXPIRED_REASON,
                "expired",
              ),
            ],
      { origin: "relayed" },
    );
  }
  const initialView = sessionView(projection, state);
  const expiredOwnQuestionIds: string[] = [];
  for (const interactionId of ownOpenRequestIds(initialView)) {
    if (admitted.has(interactionId)) continue;
    const row = tables.interactions[interactionId];
    if (row?.request.kind === "question" && isInteractionExpired(row, now)) {
      expiredOwnQuestionIds.push(interactionId);
    }
  }
  const previewSignIns = expireSignIns(initialView, now);
  const previewApprovals = expireApprovals(initialView, now);
  const endingEvents = [...previewSignIns.events, ...previewApprovals.events];
  if (endingEvents.length > 0) {
    const callbacks = sessionSignInCallbacks(sessionId);
    const own =
      callbacks === undefined ? undefined : ownCallbacks(sessionId, callbacks.callbackBaseUrl);
    if (callbacks !== undefined && own !== undefined) {
      const endings = endingEvents.flatMap((event) => {
        if (event.type !== "interaction.settled") return [];
        const row = tables.interactions[event.data.interactionId];
        if (row?.status !== "open" || row.request.signIn === undefined) return [];
        return signInsEnded(
          tables,
          {
            interactionId: event.data.interactionId,
            reason: event.data.reason ?? event.data.outcome,
          },
          own,
        );
      });
      if (endings.length > 0) await settleSignIns(signInDelivery(callbacks.deliver), endings);
    }
  }
  let current: SessionStepState = input;
  if (expiredAsks.length > 0) {
    const published = await commitSessionStep(
      current,
      (view) => [
        withdrawInteractions(
          view,
          expiredAsks.map((entry) => entry.requestId),
          INTERACTION_EXPIRED_REASON,
          "expired",
        ),
      ],
      { origin: "relayed" },
    );
    current = { ...current, ...published };
  }
  if (expiredOwnQuestionIds.length > 0) {
    const published = await commitSessionStep(
      current,
      (view) => [
        withdrawInteractions(view, expiredOwnQuestionIds, INTERACTION_EXPIRED_REASON, "expired"),
      ],
      { origin: "own" },
    );
    current = { ...current, ...published };
  }
  const afterSignIns = await commitSessionStep(current, (view) => [expireSignIns(view, now)], {
    origin: "own",
  });
  current = { ...current, ...afterSignIns };
  return await commitSessionStep(current, (view) => [expireApprovals(view, now)], {
    origin: "own",
  });
}

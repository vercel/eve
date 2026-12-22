import { agentLimits } from "#execution/core/effective-agent-config.js";
import {
  callsBackFor,
  ownCallbacks,
  settleSignIns,
  type SignInAnswer,
  type SignInEnding,
  signInsAnswered,
  signInsEnded,
} from "#execution/hitl/sign-in-callbacks.js";
import type { SubagentInteractionHookPayload } from "#channel/types.js";
import {
  commitSessionStep,
  restoreSessionStep,
  type PublishedSessionEvents,
  type RestoredSessionStep,
  type SessionStepInput,
} from "#execution/publish-session-events.js";
import { type SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { readHitlState, withInteractionExpiresAt } from "#harness/hitl/index.js";
import type { WorkflowAskRoute } from "#harness/hitl/relays.js";
import { relay, relayedMirror } from "#harness/session-machine/host-transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { sessionSignInCallbacks, signInDelivery } from "#execution/hosts.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";

export async function runProxySubagentEventStep(
  input: SessionStepInput & {
    readonly workflowAsk?: WorkflowAskRoute;
    readonly runId?: string;
    readonly hookPayload: SubagentInteractionHookPayload;
  },
): Promise<SessionStateTransition> {
  "use step";

  return await withSessionStateDelta(input, async (target) =>
    emitProxiedSubagentEvent({
      ...(await restoreSessionStep(target)),
      workflowAsk: target.workflowAsk,
      runId: target.runId,
      hookPayload: target.hookPayload,
    }),
  );
}

export async function emitProxiedSubagentEvent(
  input: RestoredSessionStep & {
    readonly workflowAsk?: WorkflowAskRoute;
    readonly runId?: string;
    readonly hookPayload: SubagentInteractionHookPayload;
  },
): Promise<PublishedSessionEvents> {
  const { hookPayload, runId, workflowAsk } = input;
  const { sessionId } = input.durableSession;
  const callbacks = sessionSignInCallbacks(sessionId);
  const own =
    callbacks === undefined ? undefined : ownCallbacks(sessionId, callbacks.callbackBaseUrl);
  if (callbacks !== undefined && own !== undefined) {
    const tables = storedProjection(input.durableSession.state).view;
    await settleSignIns(signInDelivery(callbacks.deliver), [
      ...relayedAnswers(tables, hookPayload).flatMap((answer) =>
        signInsAnswered(tables, answer, own),
      ),
      ...relayedEndings(tables, hookPayload).flatMap((ending) => signInsEnded(tables, ending, own)),
    ]);
  }
  const agent = workflowAsk === undefined ? undefined : input.ctx.get(SessionAgentKey);
  const timeoutMs =
    agent === undefined ? undefined : agentLimits(agent, input.ctx)?.interactionTimeoutMs;
  const payload: SubagentInteractionHookPayload =
    typeof timeoutMs !== "number"
      ? hookPayload
      : {
          ...hookPayload,
          events: hookPayload.events.map((event) =>
            event.type === "interaction.opened"
              ? {
                  ...event,
                  data: {
                    ...event.data,
                    request: withInteractionExpiresAt(event.data.request, Date.now(), timeoutMs),
                  },
                }
              : event,
          ),
        };
  return await commitSessionStep(
    input,
    (view) => [
      relay(view, {
        callsBack: own === undefined ? undefined : callsBackFor(own),
        payload,
        relays: readHitlState(input.durableSession.state).relays,
        runId,
        workflowAsk,
      }),
    ],
    {
      origin: "relayed",
      inputSource:
        hookPayload.route === undefined
          ? undefined
          : JSON.stringify([
              hookPayload.route.childContinuationToken,
              hookPayload.route.inputSource ?? null,
            ]),
    },
  );
}

export function relayedAnswers(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInAnswer[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome !== "accepted" && outcome !== "declined") return [];
    const answered = relayedMirror(tables, payload, interactionId);
    const signIn = answered?.request.signIn;
    if (answered?.status !== "open" || signIn === undefined) return [];
    return [{ interactionId, outcome, signIn }];
  });
}

function relayedEndings(
  tables: SessionView,
  payload: SubagentInteractionHookPayload,
): readonly SignInEnding[] {
  return payload.events.flatMap((event) => {
    if (event.type !== "interaction.settled") return [];
    const { interactionId, outcome } = event.data;
    if (outcome === "accepted" || outcome === "declined") return [];
    const ended = relayedMirror(tables, payload, interactionId);
    if (ended?.status !== "open" || ended.request.signIn === undefined) return [];
    return [{ interactionId, reason: event.data.reason ?? outcome }];
  });
}

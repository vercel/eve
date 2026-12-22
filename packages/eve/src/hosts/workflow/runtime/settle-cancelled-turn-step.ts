import { resolveCoreHost } from "#context/core-host.js";
import { sessionAgent } from "#definitions/agent.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { withAttachedStackContinuations } from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { removeBlockingWorkflowToolRuns } from "#execution/core/workflow-tool-runs.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import {
  publishFromSessionStep,
  restoreSessionStep,
  type Entered,
  type SessionHistoryStepInput,
} from "#execution/publish-session-events.js";
import { type WithSessionStateDelta } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import {
  applyTransition,
  saveTransition,
  sessionView,
  unchangedBy,
} from "#harness/session-machine/commit.js";
import { cancel, controlled, endContinuation } from "#harness/session-machine/transitions.js";
import {
  detachedContinuations,
  runtimeWait,
  storedProjection,
  turnPosition,
} from "#harness/session-machine/view.js";
import { sessionUsage, takeSessionUsageDelta } from "#harness/session-usage.js";
import type { ControlDelivery, HarnessSession } from "#harness/types.js";
import { nextTaskHold } from "#kernel/session-state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { createEveCoreHost } from "#runtime/register-eve-host.js";
import type { TokenUsage } from "#shared/token-usage.js";

export interface CancelledTurnSettleResult {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly history: HarnessModelMessage[];
  readonly usage?: TokenUsage;
}

interface CancelledTurnSettleInput extends SessionHistoryStepInput {
  readonly reportUsage: boolean;
  readonly control?: ControlDelivery;
}

export async function settleCancelledTurnStep(
  input: CancelledTurnSettleInput,
): Promise<WithSessionStateDelta<CancelledTurnSettleResult>> {
  "use step";
  return await withSessionStateDelta(input, settleCancelledTurn);
}

export async function settleCancelledTurn(
  input: Entered<CancelledTurnSettleInput>,
): Promise<CancelledTurnSettleResult> {
  try {
    const step = { ...(await restoreSessionStep(input)), history: input.history };
    const durableState = step.durableSession.state;
    const owningTurnId =
      runtimeWait(durableState)?.event.turnId ??
      activeTurnIdOf(storedProjection(durableState)) ??
      "";
    const detached = detachedContinuations(durableState);
    const makeCancel = (state: HarnessSession["state"]) =>
      controlled(input.control, "cancel", (cause) =>
        cancel(sessionView(storedProjection(state), state), { cause }),
      );
    const resolveCancelDrivers = async () => {
      if (detached.length === 0) return undefined;
      try {
        const harness = await sessionAgent(step.ctx).harness();
        return {
          drivers: withAttachedStackContinuations(defaultContinuationDrivers(), harness),
          harness,
        };
      } catch {
        return undefined;
      }
    };
    const cancelDrivers = await resolveCancelDrivers();
    const { published, result: usage } = await publishFromSessionStep(step, {
      origin: "own",
      publish: async (emit, session) => {
        let current = session;
        if (detached.length > 0) {
          const store: SessionStore = {
            apply: async (change) => {
              const transition =
                "turn" in change
                  ? change
                  : unchangedBy(
                      change,
                      sessionView(storedProjection(current.state), current.state).turn,
                    );
              current = await applyTransition(current, transition, emit);
            },
            position: () => turnPosition(storedProjection(current.state)),
            publish: async () => {},
            session: () => current,
            setSession: (next) => {
              current = next;
            },
            view: () => sessionView(storedProjection(current.state), current.state),
          };
          const rt: StepRuntime | undefined =
            cancelDrivers !== undefined
              ? {
                  config: {
                    continuations: cancelDrivers.drivers,
                    ctx: step.ctx,
                    harness: cancelDrivers.harness,
                    resolveModel: () => {
                      throw new Error("Cannot resolve model while cancelling turn.");
                    },
                  },
                  consumeDeferCallerSteeredClear: () => false,
                  ctx: step.ctx,
                  emit: undefined,
                  endsTurn: false,
                  finalReplyOnly: false,
                  hasDelegatedCaller: false,
                  hostPorts: resolveCoreHost(createEveCoreHost()),
                  instrumentation: undefined,
                  isFrameworkTool: () => false,
                  setFrameworkTools: () => {},
                }
              : undefined;
          for (const entry of [...detached].reverse()) {
            const owner = rt?.config.continuations?.find((d) => d.kind === entry.kind);
            if (owner && rt) {
              await owner.cancel(rt, store, entry.callId).catch(() => {});
            }
            if (detachedContinuations(current.state).some((c) => c.callId === entry.callId)) {
              current = await applyTransition(
                current,
                endContinuation(
                  sessionView(storedProjection(current.state), current.state),
                  entry.callId,
                  "cancelled",
                ),
                emit,
              );
            }
          }
        }
        return await applyTransition(current, makeCancel(current.state), emit);
      },
      updateSession(_session, cancelled) {
        const settled = cancelled ?? saveTransition(_session, makeCancel(_session.state));
        const clearedHold =
          nextTaskHold.read(settled.state) !== undefined
            ? { ...settled, state: nextTaskHold.write(settled.state, undefined) }
            : settled;
        const cancelledSession = removeBlockingWorkflowToolRuns(
          { ...clearedHold, outputSchema: undefined },
          owningTurnId,
        );
        const spent = sessionUsage(settled);
        const spentNothing =
          spent.inputTokens +
            spent.outputTokens +
            spent.cacheReadTokens +
            spent.cacheWriteTokens ===
            0 && spent.costUsd === undefined;
        if (!input.reportUsage || spentNothing) {
          return { session: cancelledSession };
        }
        const reported = takeSessionUsageDelta(cancelledSession);
        return { result: reported.delta, session: reported.session };
      },
    });
    return usage === undefined ? published : { ...published, usage };
  } finally {
    forgetSessionLive(input.sessionState.sessionId);
  }
}

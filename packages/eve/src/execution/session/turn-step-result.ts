import { storedProjection } from "#harness/session-machine/view.js";
import { createDurableSessionValues } from "#execution/durable-session-store.js";
import {
  pausedOnCalls,
  pausedOnContinuations,
  pausedOnInteraction,
  pausedOnTasks,
} from "#execution/session/pending-turn-state.js";
import type {
  DurableStepResult,
  DurableStepResultFields,
} from "#execution/session/turn-step-types.js";
import { sessionUsage, takeSessionUsageDelta } from "#harness/session-usage.js";
import type { HarnessSession, SettledTurn, StepResult } from "#harness/types.js";

export function resolveSessionStepResult(
  stepResult: StepResult,
  nextSerializedContext: Record<string, unknown>,
): DurableStepResult {
  const values = {
    serializedContext: nextSerializedContext,
    ...createDurableSessionValues(stepResult.session),
  };
  const { outcome, session } = stepResult;
  switch (outcome.kind) {
    case "continue":
      return { action: "continue", ...values };
    case "ended":
      return {
        action: "done",
        output: outcome.output,
        isError: outcome.isError,
        ...values,
        usage: sessionUsage(session),
        usageDelta: takeSessionUsageDelta(session).delta,
      };
    case "waiting": {
      if (outcome.hold?.kind === "tasks") {
        return {
          action: "paused",
          ...pausedOnTasks(outcome.hold.taskIds, outcome.wakeAt),
          ...values,
        };
      }
      if (outcome.hold?.kind === "request") {
        return {
          action: "paused",
          ...pausedOnInteraction(session, storedProjection(session.state), outcome.wakeAt),
          ...values,
        };
      }
      const calls = pausedOnCalls(session);
      if (calls !== undefined) {
        return {
          action: "paused",
          ...calls,
          ...(outcome.wakeAt !== undefined && { wakeAt: outcome.wakeAt }),
          ...values,
        };
      }
      const continuations = pausedOnContinuations(session, outcome.wakeAt);
      if (continuations !== undefined) return { action: "paused", ...continuations, ...values };
      return pausedOrParked(session, values);
    }
    case "idle":
      return pausedOrParked(session, values);
    case "settled": {
      if (outcome.turn === undefined) return pausedOrParked(session, values);
      const reported = takeSessionUsageDelta(session);
      return pausedOrParked(
        session,
        {
          serializedContext: nextSerializedContext,
          ...createDurableSessionValues(reported.session),
        },
        {
          output: outcome.turn.output,
          isError: outcome.turn.isError,
          usage: reported.delta,
        },
      );
    }
  }
}

export function pausedOrParked(
  session: HarnessSession,
  fields: DurableStepResultFields,
  settled?: SettledTurn,
): DurableStepResult {
  const calls = pausedOnCalls(session);
  if (calls !== undefined) return { action: "paused", ...calls, ...fields };
  return { action: "parked", ...(settled !== undefined && { settled }), ...fields };
}

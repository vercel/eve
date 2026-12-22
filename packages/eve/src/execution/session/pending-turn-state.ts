import { sessionView } from "#harness/session-machine/commit.js";
import { interactionDeadline } from "#harness/hitl/view.js";
import { runtimeWait, ownOpenRequestIds } from "#harness/session-machine/view.js";
import type { TaskToolCall } from "#protocol/task-calls.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";

export type TurnPause =
  | {
      readonly on: "interaction";
      readonly attemptIds: readonly string[];
      readonly requestIds: readonly string[];
      readonly wakeAt?: number;
    }
  | { readonly on: "tasks"; readonly taskIds: readonly string[] }
  | {
      readonly on: "calls";
      readonly callIds: readonly string[];
      readonly dispatch: boolean;
      readonly taskToolCalls: readonly TaskToolCall[];
    };

export function pausedOnInteraction(
  session: HarnessSession,
  projection: SessionProjection,
  wakeAt?: number,
): TurnPause {
  const view = sessionView(projection, session.state);
  const effectiveWakeAt = wakeAt ?? interactionDeadline(view);
  return {
    attemptIds: view.signIns.flatMap((challenge) =>
      challenge.attemptId === undefined ? [] : [challenge.attemptId],
    ),
    on: "interaction",
    requestIds: [...ownOpenRequestIds(view)],
    ...(effectiveWakeAt !== undefined && { wakeAt: effectiveWakeAt }),
  };
}

export function pausedOnTasks(taskIds: readonly string[]): TurnPause {
  return { on: "tasks", taskIds };
}

export function pausedOnCalls(session: HarnessSession): TurnPause | undefined {
  const waiting = runtimeWait(session.state);
  if (waiting === undefined) return undefined;
  return {
    callIds: waiting.callIds,
    dispatch: waiting.tasks.length > 0,
    on: "calls",
    taskToolCalls: waiting.taskToolCalls,
  };
}

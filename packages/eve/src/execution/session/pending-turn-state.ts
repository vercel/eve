import { sessionView } from "#harness/session-machine/commit.js";
import {
  detachedContinuations,
  ownOpenRequestIds,
  runtimeWait,
  storedProjection,
} from "#harness/session-machine/view.js";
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
  | { readonly on: "tasks"; readonly taskIds: readonly string[]; readonly wakeAt?: number }
  | {
      readonly on: "continuations";
      readonly hookTokens?: readonly string[];
      readonly wakeAt?: number;
    }
  | {
      readonly on: "calls";
      readonly callIds: readonly string[];
      readonly dispatch: boolean;
      readonly taskToolCalls: readonly TaskToolCall[];
      readonly wakeAt?: number;
    };

export function pausedOnInteraction(
  session: HarnessSession,
  projection: SessionProjection,
  wakeAt?: number,
): TurnPause {
  const challenges = sessionView(projection, session.state).signIns;
  return {
    attemptIds: challenges.flatMap((challenge) =>
      challenge.attemptId === undefined ? [] : [challenge.attemptId],
    ),
    on: "interaction",
    requestIds: [...ownOpenRequestIds(sessionView(projection, session.state))],
    ...(wakeAt !== undefined && { wakeAt }),
  };
}

export function pausedOnTasks(taskIds: readonly string[], wakeAt?: number): TurnPause {
  return { on: "tasks", taskIds, ...(wakeAt !== undefined && { wakeAt }) };
}

export function pausedOnContinuations(
  session: HarnessSession,
  wakeAt?: number,
): TurnPause | undefined {
  const view = sessionView(storedProjection(session.state), session.state);
  const hookTokens: string[] = [];
  for (const entry of [
    ...(view.turn.continuations ?? []),
    ...detachedContinuations(session.state),
  ]) {
    for (const token of entry.waiting?.hookTokens ?? []) {
      if (!hookTokens.includes(token)) hookTokens.push(token);
    }
  }
  if (wakeAt === undefined && hookTokens.length === 0) return undefined;
  return {
    on: "continuations",
    ...(hookTokens.length > 0 && { hookTokens }),
    ...(wakeAt !== undefined && { wakeAt }),
  };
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

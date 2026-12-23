import { sessionView } from "#harness/session-machine/commit.js";
import { interactionDeadline } from "#harness/hitl/view.js";
import {
  detachedContinuations,
  ownOpenRequestIds,
  storedProjection,
} from "#harness/session-machine/view.js";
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

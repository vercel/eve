/** Where a goal stands. Only `active` goals must keep a check-in scheduled. */
export type GoalStatus = "active" | "paused" | "done";

/** What a goal thread's session remembers about its own loop. */
export interface GoalLoop {
  readonly status: GoalStatus;
  /** The one-time check-in this session last scheduled in its thread. */
  readonly wake?: { readonly id: string; readonly at: string };
  /** Settled turns in a row that ended with no check-in after being asked for one. */
  readonly nudges: number;
}

/** Times the hook asks for a missing check-in before it stops asking. */
export const MAX_NUDGES = 2;

export const initialLoop: GoalLoop = { status: "active", nudges: 0 };

export function scheduled(loop: GoalLoop, id: string, at: string): GoalLoop {
  return { ...loop, wake: { id, at }, nudges: 0 };
}

export function cancelled(loop: GoalLoop, id: string): GoalLoop {
  if (loop.wake?.id !== id) return loop;
  const { wake: _wake, ...rest } = loop;
  return rest;
}

export function withStatus(loop: GoalLoop, status: GoalStatus): GoalLoop {
  return { ...loop, status, nudges: 0 };
}

/** What to do when a goal thread's turn completes. */
export type AfterTurn =
  | { readonly kind: "ok"; readonly loop: GoalLoop }
  | { readonly kind: "nudge"; readonly loop: GoalLoop }
  | { readonly kind: "give-up"; readonly loop: GoalLoop };

/**
 * An active goal must end every turn with a check-in still ahead of it. A turn
 * that leaves none gets one nudge to schedule it, up to {@link MAX_NUDGES} in a
 * row, so a confused model can't loop forever on the reminder.
 */
export function afterTurn(loop: GoalLoop, now: Date): AfterTurn {
  if (loop.status !== "active") return { kind: "ok", loop: { ...loop, nudges: 0 } };
  if (loop.wake !== undefined && Date.parse(loop.wake.at) > now.getTime()) {
    return { kind: "ok", loop: { ...loop, nudges: 0 } };
  }
  if (loop.nudges >= MAX_NUDGES) return { kind: "give-up", loop };
  return { kind: "nudge", loop: { ...loop, nudges: loop.nudges + 1 } };
}

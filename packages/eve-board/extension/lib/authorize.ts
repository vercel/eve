import type { SessionAuthContext } from "eve/context";

/** Operation passed to {@link BoardAuthorize}. */
export type BoardAuthorizeAction = "watch" | "watches" | "unwatch" | "claim_task";

/** Context passed to `authorize` before creating, listing, or removing board watches, or claiming a task with `claim_task`. */
export interface BoardAuthorizeRequest {
  /** Which operation is being requested. */
  readonly action: BoardAuthorizeAction;
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** The board identifier: a configured board key, a discovered board ID (`brd_…`), or `"default"` for a pinned single-board mount. */
  readonly board: string;
  /** The board's display or configured name, when known. */
  readonly boardName?: string;
  /** The board's configured team, when set. */
  readonly team?: string;
  /** For `"watch"`, the channel selector being watched. */
  readonly channel?: string;
  /** For `"watch"` with `claim`, or `"claim_task"`, the task's channel or queue channel selector. */
  readonly claimChannel?: string;
  /** For `"unwatch"`, the watch ID being removed. */
  readonly watchId?: string;
  /** For `"claim_task"` by ID, the ID of the task being claimed. */
  readonly taskId?: string;
}

/**
 * Decides whether the current caller may create, list, or remove watches on a board, or claim
 * a task with `claim_task`.
 * Return `true` to allow the operation; any other value denies it.
 */
export type BoardAuthorize = (request: BoardAuthorizeRequest) => boolean | Promise<boolean>;

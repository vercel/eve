import type { SessionAuthContext } from "eve/context";

/** Operation passed to {@link BoardAuthorize}. */
export type BoardAuthorizeAction =
  | "watch"
  | "watches"
  | "unwatch"
  | "create_channel"
  | "add_channel_users";

/** Context passed to `authorize` before creating, updating, listing, or removing board watches, or before creating a channel or granting access to one. */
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
  /** For `"watch"`, the channel selector being watched; for `"create_channel"`, the channel to create. */
  readonly channel?: string;
  /** For `"add_channel_users"`, the channel patterns the grant covers. */
  readonly patterns?: readonly string[];
  /** For `"watch"` with `claim`, the queue channel selector. */
  readonly claimChannel?: string;
  /** For `"unwatch"`, or for `"watch"` when updating an existing watch in place, the watch ID. */
  readonly watchId?: string;
}

/**
 * Decides whether the current caller may create, update, list, or remove watches on a board, create
 * a channel, or grant people access to channels.
 * Return `true` to allow the operation; any other value denies it.
 */
export type BoardAuthorize = (request: BoardAuthorizeRequest) => boolean | Promise<boolean>;

/** Operation passed to {@link BoardClaimAuthorize}. */
export type BoardClaimAuthorizeAction = "claim_task" | "schedule";

/** Context passed to `authorizeClaim` before claiming a board task with `claim_task` or scheduling a board check-in with `schedule`. */
export interface BoardClaimAuthorizeRequest {
  /** Which operation is being requested. */
  readonly action: BoardClaimAuthorizeAction;
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** The board identifier: a configured board key, a discovered board ID (`brd_…`), or `"default"` for a pinned single-board mount. */
  readonly board: string;
  /** The board's display or configured name, when known. */
  readonly boardName?: string;
  /** The board's configured team, when set. */
  readonly team?: string;
  /** The task's or thread's channel, or the queue channel selector. */
  readonly claimChannel?: string;
  /** For `claim_task` by ID, the ID of the task being claimed. */
  readonly taskId?: string;
}

/**
 * Decides whether the current caller may claim a board task with `claim_task` or schedule a board
 * check-in with `schedule`. Return `true` to allow the operation; any other value denies it.
 */
export type BoardClaimAuthorize = (
  request: BoardClaimAuthorizeRequest,
) => boolean | Promise<boolean>;

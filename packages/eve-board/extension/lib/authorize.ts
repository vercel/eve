import type { SessionAuthContext } from "eve/context";

/** Operation passed to {@link BoardAuthorize}. */
export type BoardAuthorizeAction = "watch" | "watches" | "unwatch";

/** Context passed to `authorize` before creating, updating, listing, or removing board watches. */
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
  /** For `"watch"` with `claim`, the queue channel selector. */
  readonly claimChannel?: string;
  /** For `"unwatch"`, or for `"watch"` when updating an existing watch in place, the watch ID. */
  readonly watchId?: string;
}

/**
 * Decides whether the current caller may create, update, list, or remove watches on a board.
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

/** Every board tool name gated by `authorizeTool` (excludes eve's `no_reply` control tool). */
export const BOARD_TOOL_NAMES = [
  "actors",
  "assign_task",
  "block_task",
  "boards",
  "cancel_schedule",
  "channels",
  "claim_task",
  "complete_task",
  "create_task",
  "fail_task",
  "label",
  "note",
  "post",
  "react",
  "read",
  "release_task",
  "reply",
  "schedule",
  "schedules",
  "tasks",
  "unwatch",
  "watch",
  "watches",
] as const;

/** A tool name passed to {@link BoardToolAuthorize}. */
export type BoardToolName = (typeof BOARD_TOOL_NAMES)[number];

/** Context passed to `authorizeTool` before offering a board tool on a turn. */
export interface BoardToolAuthorizeRequest {
  /** Which `@eve/board` tool is being resolved. */
  readonly tool: BoardToolName;
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** The active session's channel kind and metadata. */
  readonly channel: {
    readonly kind: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  };
}

/**
 * Decides whether a board tool is offered on the current turn. Return `true` to offer the tool;
 * any other value or a thrown error omits it.
 */
export type BoardToolAuthorize = (request: BoardToolAuthorizeRequest) => boolean | Promise<boolean>;

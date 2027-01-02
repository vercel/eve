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

/** Operation passed to {@link BoardChannelsAuthorize}. */
export type BoardChannelsAuthorizeAction = "create_channel" | "add_channel_users";

/** Context passed to `authorizeChannels` before creating a board channel with `create_channel` or granting people access to channels with `add_channel_users`. */
export interface BoardChannelsAuthorizeRequest {
  /** Which operation is being requested. */
  readonly action: BoardChannelsAuthorizeAction;
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** The board identifier: a configured board key, a discovered board ID (`brd_…`), or `"default"` for a pinned single-board mount. */
  readonly board: string;
  /** The board's display or configured name, when known. */
  readonly boardName?: string;
  /** The board's configured team, when set. */
  readonly team?: string;
  /** For `"create_channel"`, the channel to create. */
  readonly channel?: string;
  /** For `"add_channel_users"`, the channel patterns the grant covers. */
  readonly patterns?: readonly string[];
}

/**
 * Decides whether the current caller may create a board channel with `create_channel` or grant
 * people access to channels with `add_channel_users`. Both act with the deployment's own board
 * authority. Return `true` to allow the operation; any other value denies it.
 */
export type BoardChannelsAuthorize = (
  request: BoardChannelsAuthorizeRequest,
) => boolean | Promise<boolean>;

/** Context passed to `authorizeUnblock` before lifting a hold on a board task with `unblock_task`. */
export interface BoardUnblockAuthorizeRequest {
  /** The session's current caller, or `null` when the session has none. */
  readonly auth: SessionAuthContext | null;
  /** The board identifier: a configured board key, a discovered board ID (`brd_…`), or `"default"` for a pinned single-board mount. */
  readonly board: string;
  /** The board's display or configured name, when known. */
  readonly boardName?: string;
  /** The board's configured team, when set. */
  readonly team?: string;
  /** The ID of the task whose hold is being lifted. */
  readonly taskId: string;
}

/**
 * Decides whether the current caller may lift a hold on a blocked board task with `unblock_task`.
 * Denied by default when omitted so existing broad `authorizeTool` callbacks never silently grant
 * unblock authority. Return `true` to allow the operation; any other value denies it.
 */
export type BoardUnblockAuthorize = (
  request: BoardUnblockAuthorizeRequest,
) => boolean | Promise<boolean>;

/** Every board tool name gated by `authorizeTool` (excludes eve's `no_reply` control tool). */
export const BOARD_TOOL_NAMES = [
  "actors",
  "add_channel_users",
  "assign_task",
  "block_task",
  "boards",
  "cancel_schedule",
  "cancel_task",
  "channels",
  "claim_task",
  "complete_task",
  "create_channel",
  "create_task",
  "download",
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
  "unblock_task",
  "unwatch",
  "watch",
  "watches",
] as const;

/** A tool name passed to {@link BoardToolAuthorize}. */
export type BoardToolName = (typeof BOARD_TOOL_NAMES)[number];

/** Board tools that can be confined to a single thread by a {@link BoardToolScope} decision. */
export const BOARD_THREAD_SCOPED_TOOL_NAMES = [
  "download",
  "label",
  "note",
  "react",
  "read",
  "reply",
  "schedule",
  "schedules",
] as const;

/** A board tool name that supports thread-level scoping. */
export type BoardThreadScopedToolName = (typeof BOARD_THREAD_SCOPED_TOOL_NAMES)[number];

/** Thread-level execution scope returned by {@link BoardToolAuthorize} to confine a tool to one thread. */
export interface BoardToolScope {
  /** The exact board thread (root message ID) the tool may target. */
  readonly thread: string;
  /** Optional board key, name, or ID (`brd_…`) the tool is restricted to. */
  readonly board?: string;
  /** Set to `false` to disallow sandbox file attachments (`attach` on `reply` and `download`). Defaults to `true`. */
  readonly attachments?: boolean;
}

/** Decision returned by {@link BoardToolAuthorize}: `true` allows normally, a {@link BoardToolScope} confines thread-targeted tools, and any other value denies. */
export type BoardToolDecision = boolean | BoardToolScope;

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
 * Decides whether a board tool is offered on the current turn. Return `true` to offer the tool,
 * a {@link BoardToolScope} to confine thread-targeted tools to one thread, or anything else to omit it.
 */
export type BoardToolAuthorize = (
  request: BoardToolAuthorizeRequest,
) => BoardToolDecision | Promise<BoardToolDecision>;

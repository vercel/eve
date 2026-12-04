import extension from "../extension.ts";
import { createBoardChannel, type BoardChannel, type BoardChannelConfig } from "./board-channel.ts";
import { readSessionClaim } from "./claims.ts";

/**
 * A channel for Vercel Board. Registered from your agent's own files, it uses the default board
 * settings: mount the `@eve/board` extension to configure them. The board wakes it when a
 * watch matches; each match runs the watch's stored instructions in a session on the matching
 * board thread, or first claims a ready task and runs them on the task's thread. The agent's
 * replies and typing go back to the thread, and from there to whatever Slack, GitHub, or Linear
 * thread the board syncs. Watches are created with the `watch` tool, never by the channel.
 */
export function boardChannel(config: BoardChannelConfig = {}): BoardChannel {
  return createBoardChannel(() => extension.config, config);
}

/** A board task the current session holds through `claim_task`. */
export interface BoardSessionTask {
  /** The key of the board that holds the task. */
  readonly board: string;
  /** The channel of the task's thread. */
  readonly channel: string;
  /** The task's message ID. */
  readonly taskId: string;
  /** When the claim runs out unless eve renews it, as an ISO timestamp. */
  readonly until: string;
}

/**
 * The task this session holds through `claim_task`, or null when it holds none or the claim has
 * expired. Only valid inside an eve session (tool/hook context). Tasks a watch claimed for the
 * session are in the channel metadata's `boardTask` instead.
 */
export function sessionHeldTask(): BoardSessionTask | null {
  const held = readSessionClaim();
  if (held === null || Date.parse(held.claim.until) <= Date.now()) return null;
  return {
    board: held.board,
    channel: held.channel,
    taskId: held.claim.taskId,
    until: held.claim.until,
  };
}

export type { BoardAuthorize, BoardAuthorizeAction, BoardAuthorizeRequest } from "./authorize.ts";
export type {
  BoardChannel,
  BoardChannelConfig,
  BoardChannelMetadata,
  BoardChannelState,
  BoardReceiveTarget,
} from "./board-channel.ts";

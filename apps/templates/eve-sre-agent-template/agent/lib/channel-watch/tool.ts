import type { SlackUserAuthLike, SlackUserIdentity } from "#lib/auth.ts";
import { resolveSlackUser } from "#lib/auth.ts";
import { ChannelWatchStoreError } from "./store.ts";

/**
 * Turns a store failure into the failed result the model can act on.
 *
 * @param error - The thrown value.
 * @param action - What failed, such as `watch`, used in the fallback message.
 * @returns A failed tool result carrying the store's message.
 */
export function channelWatchFailure(
  error: unknown,
  action: "unwatch" | "watch"
): { error: string; success: false } {
  if (error instanceof ChannelWatchStoreError) {
    return { error: error.message, success: false };
  }
  console.error(`[sre/channel-watch] failed to ${action} Slack channel`, error);
  return {
    error:
      error instanceof Error
        ? error.message
        : `Failed to ${action} the Slack channel.`,
    success: false,
  };
}

/**
 * Reads the caller's Slack identity for a watch operation.
 *
 * @param auth - The session's current auth.
 * @returns The caller's identity, or the failed result to return when the caller is not a Slack
 * user.
 */
export function channelWatchCaller(
  auth: SlackUserAuthLike | null | undefined
): { error: string; success: false } | { user: SlackUserIdentity } {
  const user = resolveSlackUser(auth);
  return user
    ? { user }
    : {
        error: "Authorization denied: not in a Slack context",
        success: false,
      };
}

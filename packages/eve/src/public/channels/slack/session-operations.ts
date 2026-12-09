import {
  bindChannelSessionOperations,
  type BoundChannelRespondOptions,
  type BoundChannelSendOptions,
  type BoundChannelSessionOperations,
  type ChannelFrom,
  type ChannelResolveSession,
} from "#channel/channel-operations.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { SlackChannelState } from "#public/channels/slack/slackChannel.js";

/** Options for a message send already bound to one Slack thread. */
export type SlackSendOptions = BoundChannelSendOptions<SlackChannelState>;

/** Options for an input response already bound to one Slack thread. */
export type SlackRespondOptions = BoundChannelRespondOptions<SlackChannelState>;

/** Current-owner operations already bound to one Slack thread. */
export interface SlackSessionOperations extends BoundChannelSessionOperations<SlackChannelState> {}

export function bindSlackSessionOperations(input: {
  readonly address: string;
  readonly defaultAuth: SessionAuthContext | null;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly state: SlackChannelState;
}): SlackSessionOperations {
  return bindChannelSessionOperations({
    ...input,
    respondState: (state) => withSlackResponder(state, input.state.triggeringUserId),
  });
}

export function withSlackResponder(
  state: Partial<SlackChannelState> | undefined,
  slackUserId: string | null | undefined,
): Partial<SlackChannelState> | undefined {
  if (!slackUserId) return state;
  return { ...state, triggeringUserId: slackUserId };
}

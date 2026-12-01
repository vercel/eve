import { nextPrompt } from "#protocol/session-projection/public-view.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { Interaction } from "#channel/interaction-prompts.js";

/** Channel state tracking the single open request shown on text-only channels. */
export interface PromptQueueState {
  /** @internal */
  shownPromptId?: string;
}

export function promptQueue<TChannel extends { state: PromptQueueState }>(
  show: (channel: TChannel, request: Interaction) => Promise<boolean | void>,
) {
  return async (
    _line: unknown,
    { channel, view }: { readonly channel: TChannel; readonly view: SessionView },
  ): Promise<void> => {
    const first = nextPrompt(view);
    if (!first) {
      delete channel.state.shownPromptId;
      return;
    }
    if (first.interactionId === channel.state.shownPromptId) return;
    if ((await show(channel, first)) !== false) channel.state.shownPromptId = first.interactionId;
  };
}

import type { TelegramInstrumentationMetadata } from "#public/channels/telegram/index.js";
import type { TelegramChannelState } from "#public/channels/telegram/telegramChannel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type {
  AudienceContext,
  ConversationSpace,
  ConversationSpaceContext,
} from "#shared/conversation-context.js";

export const telegramInstrumentation = {
  audience: ({ state }: AudienceContext<TelegramChannelState>): ChannelAudience =>
    state.chatType ? "private" : "unknown",
  metadata: (state: TelegramChannelState): TelegramInstrumentationMetadata => ({
    chatId: state.chatId,
    chatType: state.chatType,
    triggeringUserId: state.triggeringUserId ?? null,
  }),
  space: ({
    state,
  }: ConversationSpaceContext<TelegramChannelState>): ConversationSpace | undefined => {
    if (!state.chatId || !state.chatType) return undefined;
    const id = `telegram:${state.chatId}`;
    if (state.chatType === "private") return { id, type: "direct", visibility: "private" };
    if (state.chatType === "group") return { id, type: "shared", visibility: "private" };
    return { id, type: "shared" };
  },
} as const;

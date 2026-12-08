import { createInkboxAdapter } from "@inkbox/chat-sdk-adapter";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

export const inkbox = createInkboxAdapter({
  apiKey: process.env.INKBOX_API_KEY!,
  agentHandle: process.env.INKBOX_AGENT_HANDLE!,
  signingSecret: process.env.INKBOX_SIGNING_SECRET!,
  // Ignore Slack bot messages to avoid reply loops, and ignore A2A by default
  // because A2A replies require explicit task-bound inkbox.send() handlers.
  onMessage: (message) =>
    message.route.channel !== "a2a" &&
    !(message.route.channel === "slack" && message.isBot === true),
});

export const { bot, channel, send } = chatSdkChannel({
  userName: "My Agent",
  adapters: { inkbox },
  state: createMemoryState(),
  // Hand every message to eve, even mid-reply, so eve can steer the running turn.
  concurrency: "concurrent",
  // Email and phone messages can't be edited after they're sent, so send each reply whole.
  streaming: false,
});

async function handleMessage(thread: Thread, message: Message) {
  await thread.subscribe();
  // Unresolved call observations have no messaging destination; record them without replying.
  if (inkbox.decodeThreadId(thread.id).channel === "voice") {
    await thread.setState({ lastCall: { id: message.id, text: message.text } });
    return;
  }
  await send(messageContentOf(message), { thread });
}

bot.onNewMention(handleMessage);
bot.onSubscribedMessage(handleMessage);

export default channel;

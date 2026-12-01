import type { Message } from "#compiled/chat/index.js";

export interface MessageLookup {
  fetchMessage?(threadId: string, messageId: string): Promise<Message | null>;
}

export async function fetchMessageBestEffort(
  adapter: MessageLookup,
  threadId: string,
  messageId: string,
): Promise<Message | null> {
  if (!adapter.fetchMessage) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      adapter.fetchMessage(threadId, messageId),
      new Promise<null>((r) => {
        timer = setTimeout(r, 3000, null);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

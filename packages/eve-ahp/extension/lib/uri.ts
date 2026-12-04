import type { URI } from "@microsoft/agent-host-protocol";

export const ROOT_URI: URI = "ahp-root://";
export const SESSION_PREFIX = "ahp-session:/";
export const CHAT_PREFIX = "ahp-chat:/";

export function sessionUri(id: string): URI {
  return `${SESSION_PREFIX}${id}`;
}

export function chatUri(id: string): URI {
  return `${CHAT_PREFIX}${id}`;
}

export function parseSessionUri(uri: URI): string | undefined {
  return uri.startsWith(SESSION_PREFIX) && uri.length > SESSION_PREFIX.length
    ? uri.slice(SESSION_PREFIX.length)
    : undefined;
}

export function parseChatUri(uri: URI): string | undefined {
  return uri.startsWith(CHAT_PREFIX) && uri.length > CHAT_PREFIX.length
    ? uri.slice(CHAT_PREFIX.length)
    : undefined;
}

export function channelAddress(principal: string, sessionId: string, chatId: string): string {
  return `ahp:${encodeURIComponent(principal)}:${encodeURIComponent(sessionId)}:${encodeURIComponent(chatId)}`;
}

export function isRootUri(uri: URI): boolean {
  return uri === ROOT_URI;
}

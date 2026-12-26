import { describe, expect, it } from "vitest";

import { createMemoryState } from "@chat-adapter/state-memory";
import type { StateAdapter } from "chat";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import type { SessionAuthContext } from "#channel/types.js";
import { chatSdkChannel } from "#channels/chat-sdk/index.js";
import { defaultTeamsAuth } from "#channels/teams/defaults.js";
import type { TeamsMessageActivity } from "#channels/teams/inbound.js";
import { teamsChannel } from "#channels/teams/teamsChannel.js";
import { defaultTelegramAuth } from "#channels/telegram/defaults.js";
import { telegramChannel } from "#channels/telegram/telegramChannel.js";
import { canCoalesceFollowup } from "#kernel/admission.js";

function preserveOf(channel: unknown): readonly string[] | undefined {
  if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
  return channel.adapter.preserveAuthAttributes;
}

function combines(
  preserve: readonly string[] | undefined,
  first: SessionAuthContext | null,
  next: SessionAuthContext | null,
): boolean {
  return canCoalesceFollowup(first, undefined, {
    auth: next,
    ...(preserve !== undefined && { preserveAuthAttributes: preserve }),
  });
}

function telegramAuth(messageId: string, chatTitle = "Team"): SessionAuthContext | null {
  return defaultTelegramAuth({
    chat: { id: "-100", title: chatTitle, type: "group" },
    from: { id: "42", isBot: false, username: "alice" },
    messageId,
  } as Parameters<typeof defaultTelegramAuth>[0]);
}

function teamsAuth(id: string, userName = "Alice"): SessionAuthContext {
  return defaultTeamsAuth({
    attachments: [],
    channelData: {},
    conversation: { id: "conv-1" },
    from: { id: "user-1", name: userName },
    id,
    isBotMentioned: true,
    mentions: [],
    raw: {},
    recipient: { id: "bot" },
    scope: "personal",
    serviceUrl: "https://smba.example.com/",
    text: "hi",
    type: "message",
  } as unknown as TeamsMessageActivity);
}

const chatSdkState = () => createMemoryState() as StateAdapter;

describe("queued deliveries and preserveAuthAttributes", () => {
  it("telegramChannel() ignores message_id by default when combining queued messages", () => {
    const preserve = preserveOf(telegramChannel());
    expect(preserve).toEqual(["message_id"]);
    expect(combines(preserve, telegramAuth("1"), telegramAuth("2"))).toBe(true);
    expect(combines(preserve, telegramAuth("1"), telegramAuth("2", "Renamed"))).toBe(false);
  });

  it("telegramChannel() accepts preserveAuthAttributes overrides", () => {
    expect(preserveOf(telegramChannel({ preserveAuthAttributes: ["custom"] }))).toEqual(["custom"]);
    expect(preserveOf(telegramChannel({ preserveAuthAttributes: [] }))).toBeUndefined();
  });

  it("teamsChannel() ignores activity_id by default when combining queued messages", () => {
    const preserve = preserveOf(teamsChannel());
    expect(preserve).toEqual(["activity_id"]);
    expect(combines(preserve, teamsAuth("a1"), teamsAuth("a2"))).toBe(true);
    expect(combines(preserve, teamsAuth("a1"), teamsAuth("a2", "Bob"))).toBe(false);
  });

  it("teamsChannel() accepts preserveAuthAttributes overrides", () => {
    expect(preserveOf(teamsChannel({ preserveAuthAttributes: ["custom"] }))).toEqual(["custom"]);
    expect(preserveOf(teamsChannel({ preserveAuthAttributes: [] }))).toBeUndefined();
  });

  it("chatSdkChannel() passes preserveAuthAttributes through", () => {
    const listed = chatSdkChannel({
      adapters: {},
      preserveAuthAttributes: ["message_id"],
      state: chatSdkState(),
      userName: "eve",
    });
    const preserve = preserveOf(listed.channel);
    expect(preserve).toEqual(["message_id"]);
    const auth = (messageId: string, role = "member"): SessionAuthContext => ({
      attributes: { message_id: messageId, role },
      authenticator: "chat-sdk",
      principalId: "user-1",
      principalType: "user",
    });
    expect(combines(preserve, auth("1"), auth("2"))).toBe(true);
    expect(combines(preserve, auth("1"), auth("2", "admin"))).toBe(false);
    expect(
      preserveOf(chatSdkChannel({ adapters: {}, state: chatSdkState(), userName: "eve" }).channel),
    ).toBeUndefined();
  });
});

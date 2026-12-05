import { describe, expect, it, vi } from "vitest";

import type { SignIn } from "#channel/sign-in.js";
import type { Adapter, Thread } from "#compiled/chat/index.js";
import { chatSdkSignIns } from "#public/channels/chat-sdk/authorization.js";
import type { ChatSdkChannelState } from "#public/channels/chat-sdk/chatSdkChannel.js";

type SignInChannel = Parameters<typeof chatSdkSignIns>[0];

const SIGN_IN: SignIn = {
  displayName: "Calendar",
  interactionId: "sign-in-1",
  name: "calendar",
  principalId: "alice",
  url: "https://calendar.test/login",
  userCode: "WXYZ",
};

function groupThread(usedFallback: boolean) {
  const editMessage = vi.fn<Adapter["editMessage"]>();
  const postEphemeral = vi.fn(async () => ({
    id: "private-message-1",
    raw: {},
    threadId: usedFallback ? "adapter:direct-message:U1" : "adapter:group",
    usedFallback,
  }));
  const state: ChatSdkChannelState = { thread: null, usersByPrincipal: { alice: "U1" } };
  const adapter: Partial<Adapter> = { editMessage };
  const thread: Partial<Thread> = {
    adapter: adapter as Adapter,
    id: "adapter:group",
    isDM: false,
    postEphemeral,
  };
  const channel = { state, thread: thread as Thread } as SignInChannel;
  return { channel, editMessage };
}

const CANCELLED = "Calendar sign-in cancelled.";

describe("a Chat SDK sign-in sent privately", () => {
  it("replaces the fallback DM with the cancellation once", async () => {
    const { channel, editMessage } = groupThread(true);
    const surface = chatSdkSignIns(channel)!;

    expect(await surface.deliverPrivately!(SIGN_IN)).toBe(true);
    await surface.endPrivately!(SIGN_IN, CANCELLED);
    await surface.endPrivately!(SIGN_IN, CANCELLED);

    expect(editMessage).toHaveBeenCalledExactlyOnceWith(
      "adapter:direct-message:U1",
      "private-message-1",
      { markdown: CANCELLED },
    );
  });

  it("leaves a native ephemeral alone, since it can't be edited", async () => {
    const { channel, editMessage } = groupThread(false);
    const surface = chatSdkSignIns(channel)!;

    expect(await surface.deliverPrivately!(SIGN_IN)).toBe(true);
    await surface.endPrivately!(SIGN_IN, CANCELLED);

    expect(editMessage).not.toHaveBeenCalled();
  });

  it("still ends the sign-in when the DM can't be edited", async () => {
    const { channel, editMessage } = groupThread(true);
    editMessage.mockRejectedValueOnce(new Error("message_not_found"));
    const surface = chatSdkSignIns(channel)!;

    await surface.deliverPrivately!(SIGN_IN);
    await expect(surface.endPrivately!(SIGN_IN, CANCELLED)).resolves.toBeUndefined();
    expect(editMessage).toHaveBeenCalledTimes(1);
  });
});

import { NotImplementedError } from "#compiled/chat/index.js";
import { describe, expect, it, vi } from "vitest";

import {
  applyStreamDelta,
  canStreamEdits,
  editChatSdkMessage,
  finalizeStream,
  resetStream,
  type ChatSdkStreamChannel,
  type ChatSdkStreamState,
} from "#channels/chat-sdk/stream.js";

function createHarness(overrides?: {
  readonly editError?: Error;
  readonly streaming?: boolean;
  readonly streamingEditIntervalMs?: number;
}) {
  const posted: Array<unknown> = [];
  const edited: Array<{ readonly messageId: string; readonly message: unknown }> = [];
  const state: ChatSdkStreamState = {};
  const thread: NonNullable<ChatSdkStreamChannel["thread"]> = {
    adapter: {
      editMessage: vi.fn(async (_threadId: string, messageId: string, message: unknown) => {
        if (overrides?.editError !== undefined) throw overrides.editError;
        edited.push({ message, messageId });
        return { id: messageId, raw: {}, threadId: "t1" };
      }),
    },
    id: "t1",
    post: vi.fn(async (message: unknown) => {
      posted.push(message);
      return { id: `m-${posted.length}`, raw: {}, threadId: "t1" };
    }),
  };

  const channel: ChatSdkStreamChannel = {
    state,
    streaming: overrides?.streaming ?? true,
    streamingEditIntervalMs: overrides?.streamingEditIntervalMs ?? 0,
    thread,
  };
  return { channel, edited, posted, state, thread };
}

describe("chat-sdk stream state machine", () => {
  it("posts the first delta, throttles edits, and finalizes cleanly", async () => {
    const { channel, edited, posted, state } = createHarness({ streamingEditIntervalMs: 60_000 });

    await applyStreamDelta(channel, { delta: "Hel", kind: "text", partId: "p1" });
    await applyStreamDelta(channel, { delta: "lo", partId: "p1" });
    expect(posted).toEqual([{ markdown: "Hel" }]);
    expect(edited).toEqual([]);
    expect(state.anchorMessageId).toBe("m-1");

    await finalizeStream(channel, "p1", "Hello", true);
    expect(edited).toEqual([{ message: { markdown: "Hello" }, messageId: "m-1" }]);
    expect(state.anchorMessageId).toBeNull();
    expect(state.streamPartId).toBeNull();
  });

  it("degrades editSupported to false when adapter throws NotImplementedError", async () => {
    const { state, thread } = createHarness({
      editError: new NotImplementedError("editMessage"),
    });
    expect(canStreamEdits(true, state)).toBe(true);

    const ok = await editChatSdkMessage({
      message: { markdown: "updated" },
      messageId: "m-1",
      state,
      thread,
    });

    expect(ok).toBe(false);
    expect(state.editSupported).toBe(false);
    expect(canStreamEdits(true, state)).toBe(false);
  });

  it("resets all ephemeral stream fields without clearing editSupported", () => {
    const state: ChatSdkStreamState = {
      anchorMessageId: "m-1",
      editSupported: false,
      lastEditAtMs: 123,
      shownText: "a",
      streamPartId: "p1",
      streamText: "ab",
    };

    resetStream(state);

    expect(state).toEqual({
      anchorMessageId: null,
      editSupported: false,
      lastEditAtMs: null,
      shownText: null,
      streamPartId: null,
      streamText: null,
    });
  });
});

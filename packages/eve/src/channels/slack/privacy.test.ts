import { describe, expect, it, vi } from "vitest";

import {
  createSlackConversationKindReader,
  readSlackConversationKind,
  readSlackConversationPrivacy,
} from "#channels/slack/privacy.js";

async function isPrivateSlackConversation(
  input: Parameters<typeof readSlackConversationKind>[0],
): Promise<boolean> {
  return (await readSlackConversationKind(input)).isPrivate;
}

describe("Slack conversation privacy", () => {
  it("reads explicit conversation types without an API lookup", async () => {
    const request = vi.fn();

    expect(readSlackConversationPrivacy({ channel_type: "channel" })).toBe("public");
    expect(readSlackConversationPrivacy({ channel_type: "im" })).toBe("private");
    expect(readSlackConversationPrivacy({ channel_type: "mpim" })).toBe("private");
    expect(readSlackConversationPrivacy({ channel_type: "group" })).toBe("private");
    expect(readSlackConversationPrivacy({})).toBe("unknown");
    await expect(
      isPrivateSlackConversation({
        channelId: "C01",
        raw: { channel_type: "channel" },
        request,
      }),
    ).resolves.toBe(false);
    await expect(
      isPrivateSlackConversation({ channelId: "D01", raw: { channel_type: "im" }, request }),
    ).resolves.toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { isPrivate: false, expected: false },
    { isPrivate: true, expected: true },
  ])(
    "resolves events without channel_type through conversations.info when is_private is $isPrivate",
    async ({ isPrivate, expected }) => {
      const request = vi.fn().mockResolvedValue({
        ok: true,
        channel: { is_private: isPrivate },
      });

      await expect(
        isPrivateSlackConversation({ channelId: "C01", raw: {}, request }),
      ).resolves.toBe(expected);
      expect(request).toHaveBeenCalledWith("conversations.info", { channel: "C01" });
    },
  );

  it.each([
    { response: { ok: true, channel: { is_private: true } }, label: "private channel" },
    { response: { ok: true, channel: { is_im: true } }, label: "DM" },
    { response: { ok: true, channel: { is_mpim: true } }, label: "group DM" },
    { response: { ok: true, channel: {} }, label: "ambiguous response" },
    { response: { ok: false, error: "missing_scope" }, label: "failed response" },
  ])("treats a $label lookup as private", async ({ response }) => {
    await expect(
      isPrivateSlackConversation({
        channelId: "C01",
        raw: {},
        request: vi.fn().mockResolvedValue(response),
      }),
    ).resolves.toBe(true);
  });

  it("fails closed when conversations.info throws", async () => {
    await expect(
      isPrivateSlackConversation({
        channelId: "C01",
        raw: {},
        request: vi.fn().mockRejectedValue(new Error("missing_scope")),
      }),
    ).resolves.toBe(true);
  });

  it.each([
    { channel: { is_im: true }, spaceType: "direct" },
    { channel: { is_mpim: true, is_private: true }, spaceType: "shared" },
    { channel: { is_channel: true, is_private: false }, spaceType: "shared" },
    { channel: { is_private: true }, spaceType: "shared" },
    { channel: {}, spaceType: undefined },
  ])(
    "reads an app mention's space type from conversations.info: $spaceType",
    async ({ channel, spaceType }) => {
      const request = vi.fn().mockResolvedValue({ ok: true, channel });
      const kind = await readSlackConversationKind({ channelId: "G01", raw: {}, request });
      expect(kind.spaceType).toBe(spaceType);
    },
  );

  it("reports visibility from the event or the lookup, and none when it can't tell", async () => {
    const lookup = (channel: unknown) => vi.fn().mockResolvedValue({ ok: true, channel });
    const kind = (raw: Record<string, unknown>, request = lookup({})) =>
      readSlackConversationKind({ channelId: "C01", raw, request });

    expect((await kind({ channel_type: "channel" })).visibility).toBe("public");
    expect((await kind({ channel_type: "group" })).visibility).toBe("private");
    expect((await kind({}, lookup({ is_private: false }))).visibility).toBe("public");
    expect((await kind({}, lookup({ is_private: true }))).visibility).toBe("private");
    const unknown = await kind(
      {},
      vi.fn().mockResolvedValue({ ok: false, error: "missing_scope" }),
    );
    expect(unknown).toEqual({ isPrivate: true });
  });

  it("caches conversations.info per team and channel, shares in-flight lookups, and refreshes after TTL", async () => {
    let time = 1_000;
    const read = createSlackConversationKindReader(() => time);
    const pending = Promise.withResolvers<{ ok: boolean; channel: { is_private: boolean } }>();
    const request = vi.fn().mockReturnValueOnce(pending.promise);

    const first = read({ channelId: "C01", raw: {}, request, teamId: "T01" });
    const concurrent = read({ channelId: "C01", raw: {}, request, teamId: "T01" });
    pending.resolve({ ok: true, channel: { is_private: false } });
    await expect(Promise.all([first, concurrent])).resolves.toEqual([
      { isPrivate: false, spaceType: "shared", visibility: "public" },
      { isPrivate: false, spaceType: "shared", visibility: "public" },
    ]);
    expect(request).toHaveBeenCalledTimes(1);

    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T01" })).resolves.toEqual({
      isPrivate: false,
      spaceType: "shared",
      visibility: "public",
    });
    expect(request).toHaveBeenCalledTimes(1);

    request.mockResolvedValueOnce({ ok: true, channel: { is_private: true } });
    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T02" })).resolves.toEqual({
      isPrivate: true,
      spaceType: "shared",
      visibility: "private",
    });
    expect(request).toHaveBeenCalledTimes(2);

    time += 5 * 60 * 1000 + 1;
    request.mockResolvedValueOnce({ ok: true, channel: { is_private: true } });
    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T01" })).resolves.toEqual({
      isPrivate: true,
      spaceType: "shared",
      visibility: "private",
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("retries failed conversations.info lookups after the shorter failure TTL", async () => {
    let time = 1_000;
    const read = createSlackConversationKindReader(() => time);
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "missing_scope" })
      .mockResolvedValueOnce({ ok: true, channel: { is_private: false } });

    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T01" })).resolves.toEqual({
      isPrivate: true,
    });
    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T01" })).resolves.toEqual({
      isPrivate: true,
    });
    expect(request).toHaveBeenCalledTimes(1);

    time += 60_001;
    await expect(read({ channelId: "C01", raw: {}, request, teamId: "T01" })).resolves.toEqual({
      isPrivate: false,
      spaceType: "shared",
      visibility: "public",
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

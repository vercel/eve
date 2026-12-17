import { describe, expect, it, vi } from "vitest";

import { surfaceEvents, type ChannelSurface } from "#channel/surface.js";
import type { ChannelEventContext, ChannelEventOf } from "#definitions/authoring/channel.js";

interface TestChannel {
  readonly state: object;
  readonly name: string;
}

const reply = {
  data: { kind: "text", phase: "reply", value: "hello" },
} as ChannelEventOf<"content.completed">;

function contextOf(channel: TestChannel): ChannelEventContext<TestChannel> {
  return { channel } as ChannelEventContext<TestChannel>;
}

function surfaceWith(omitReply?: ChannelSurface<TestChannel>["omitReply"]) {
  const post = vi.fn(async (_channel: TestChannel, _text: string) => undefined);
  const typing = vi.fn(async (_channel: TestChannel) => undefined);
  const surface: ChannelSurface<TestChannel> = {
    ...(omitReply !== undefined && { omitReply }),
    post,
    typing,
    requests: { showOne: async () => true },
    restart: "restart",
    signIns: () => {
      throw new Error("unused");
    },
  };
  return { events: surfaceEvents(surface), post, typing };
}

describe("surfaceEvents omitReply", () => {
  const channel: TestChannel = { name: "a", state: {} };

  it("posts the reply by default", async () => {
    const { events, post } = surfaceWith();
    await events["content.completed"](reply, contextOf(channel));
    expect(post).toHaveBeenCalledWith(channel, "hello");
  });

  it("posts the reply when omitReply is false", async () => {
    const { events, post } = surfaceWith(false);
    await events["content.completed"](reply, contextOf(channel));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("does not post the reply when omitReply is true", async () => {
    const { events, post } = surfaceWith(true);
    await events["content.completed"](reply, contextOf(channel));
    expect(post).not.toHaveBeenCalled();
  });

  it("asks a predicate per channel", async () => {
    const { events, post } = surfaceWith((ch) => ch.name === "b");
    const other: TestChannel = { name: "b", state: {} };
    await events["content.completed"](reply, contextOf(other));
    expect(post).not.toHaveBeenCalled();
    await events["content.completed"](reply, contextOf(channel));
    expect(post).toHaveBeenCalledWith(channel, "hello");
  });

  it("is respected by a wrapper handler that does its own work first", async () => {
    const { events, post } = surfaceWith(true);
    const cleared = vi.fn();
    const wrapped = async (
      event: ChannelEventOf<"content.completed">,
      ctx: ChannelEventContext<TestChannel>,
    ) => {
      cleared();
      await events["content.completed"](event, ctx);
    };
    await wrapped(reply, contextOf(channel));
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("still posts failure notices when omitReply is true", async () => {
    const { events, post } = surfaceWith(true);
    await events["turn.settled"](
      { data: { outcome: "failed", error: { code: "x", message: "boom" } } } as never,
      contextOf(channel),
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("still shows typing when omitReply is true", async () => {
    const { events, post, typing } = surfaceWith(true);
    await events["call.requested"]!({ data: { owner: {} } } as never, contextOf(channel));
    expect(typing).toHaveBeenCalledWith(channel);
    expect(post).not.toHaveBeenCalled();
  });
});

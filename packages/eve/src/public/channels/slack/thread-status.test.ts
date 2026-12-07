import { describe, expect, it, vi } from "vitest";

import { defaultEvents } from "#public/channels/slack/defaults.js";
import type { SlackChannelState, SlackEventContext } from "#public/channels/slack/slackChannel.js";
import {
  clearStatus,
  hideStatus,
  showStatus,
  showStatusBehindTurn,
  statusWritesSettled,
} from "#public/channels/slack/thread-status.js";
import type { ChannelEventContext } from "#public/definitions/channel.js";

function createDeferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function createHarness() {
  const calls: Array<string | undefined> = [];
  const gates: Array<ReturnType<typeof createDeferred>> = [];
  const state = {} as SlackChannelState;
  const startTyping = vi.fn((status?: string) => {
    calls.push(status);
    const gate = createDeferred();
    gates.push(gate);
    return gate.promise;
  });
  const channel: SlackEventContext = {
    slack: { channelId: "C01", codeChannel: false, request: vi.fn() } as never,
    state,
    thread: { startTyping } as never,
  };
  const waitUntilTasks: Promise<unknown>[] = [];
  const ctx: ChannelEventContext<SlackEventContext> = {
    channel,
    view: { calls: {}, tasks: {}, turns: {} } as never,
    waitUntil: (task: Promise<unknown>) => {
      waitUntilTasks.push(task);
    },
  } as never;
  return { calls, channel, ctx, gates, startTyping, state, waitUntilTasks };
}

describe("Slack thread status coalescing", () => {
  it("coalesces superseded intermediate writes while a status write is in flight", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();

    showStatusBehindTurn(ctx, () => ({ text: "Step 1" }));
    showStatusBehindTurn(ctx, () => ({ text: "Step 2" }));
    showStatusBehindTurn(ctx, () => ({ text: "Step 3" }));
    showStatusBehindTurn(ctx, () => ({ text: "Step 4" }));

    expect(calls).toEqual(["Step 1"]);
    expect(waitUntilTasks).toHaveLength(4);

    await expect(waitUntilTasks[1]).resolves.toBeUndefined();
    await expect(waitUntilTasks[2]).resolves.toBeUndefined();

    gates[0]!.resolve();
    await vi.waitFor(() => expect(calls).toEqual(["Step 1", "Step 4"]));

    gates[1]!.resolve();
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);
    expect(channel.state.threadStatus?.text).toBe("Step 4");
  });

  it("drops unsent pending status updates on clearStatus, hideStatus, and showStatus while waiting for in-flight writes", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();

    showStatusBehindTurn(ctx, () => ({ text: "Thinking..." }));
    showStatusBehindTurn(ctx, () => ({ text: "Running bash..." }));

    const clearing = clearStatus(channel);
    expect(calls).toEqual(["Thinking..."]);

    gates[0]!.resolve();
    await vi.waitFor(() => expect(calls).toEqual(["Thinking...", undefined]));

    gates[1]!.resolve();
    await clearing;
    await Promise.all(waitUntilTasks);
    expect(channel.state.threadStatus).toBeNull();

    showStatusBehindTurn(ctx, () => ({ text: "Working..." }));
    showStatusBehindTurn(ctx, () => ({ text: "Stale intermediate" }));
    const hiding = hideStatus(channel);
    gates[2]!.resolve();
    await vi.waitFor(() =>
      expect(calls).toEqual(["Thinking...", undefined, "Working...", undefined]),
    );
    gates[3]!.resolve();
    await hiding;

    showStatusBehindTurn(ctx, () => ({ text: "Alpha" }));
    showStatusBehindTurn(ctx, () => ({ text: "Beta" }));
    const explicit = showStatus(channel, "Gamma");
    gates[4]!.resolve();
    await vi.waitFor(() => expect(calls.at(-1)).toBe("Gamma"));
    gates[5]!.resolve();
    await explicit;
    expect(calls).not.toContain("Beta");
  });

  it("propagates a failed write to its waitUntil promise without blocking later writes", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();

    showStatusBehindTurn(ctx, () => ({ text: "First" }));
    showStatusBehindTurn(ctx, () => ({ text: "Second" }));
    const firstHandled = waitUntilTasks[0]!.catch((error: unknown) => error);

    const boom = new Error("slack_500");
    gates[0]!.reject(boom);
    await expect(firstHandled).resolves.toBe(boom);

    await vi.waitFor(() => expect(calls).toEqual(["First", "Second"]));
    gates[1]!.resolve();
    await statusWritesSettled(channel);
    expect(channel.state.threadStatus?.text).toBe("Second");
  });

  it("schedules call.requested status updates without blocking tool dispatch and coalesces bursts", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();
    const request = (callId: string) =>
      defaultEvents["call.requested"]!(
        {
          data: {
            callId,
            capability: { kind: "tool", name: "bash" },
            owner: { runId: "run_0" },
          },
          scope: { runId: "run_0", turnId: "turn_0" },
          type: "call.requested",
        } as never,
        ctx,
      );

    request("c1");
    request("c2");
    request("c3");

    expect(calls).toHaveLength(1);
    expect(waitUntilTasks).toHaveLength(3);

    gates[0]!.resolve();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toContain("+2 more");

    gates[1]!.resolve();
    await statusWritesSettled(channel);
  });
});

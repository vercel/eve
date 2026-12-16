import { describe, expect, it, vi } from "vitest";

import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { emptySessionView as emptyTables, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { defaultEvents } from "#channels/slack/defaults.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import {
  clearStatus,
  hideStatus,
  restoreStatus,
  showStatus,
  showStatusBehindTurn,
  statusWritesSettled,
} from "#channels/slack/thread-status.js";
import type { ChannelEventContext } from "#definitions/authoring/channel.js";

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
    view: emptySessionView(),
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

  it("waits for queued statuses before restoreStatus reads and re-applies threadStatus", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();
    channel.state.threadStatus = { atMs: Date.now() - 10_000, text: "Thinking..." };

    showStatusBehindTurn(ctx, () => ({ text: "A" }));
    showStatusBehindTurn(ctx, () => ({ text: "B" }));
    const restoring = restoreStatus(channel);

    expect(calls).toEqual(["A"]);
    gates[0]!.resolve();
    await vi.waitFor(() => expect(calls).toEqual(["A", "B"]));

    gates[1]!.resolve();
    await vi.waitFor(() => expect(calls).toEqual(["A", "B", "B"]));

    gates[2]!.resolve();
    await restoring;
    await Promise.all(waitUntilTasks);
    expect(channel.state.threadStatus?.text).toBe("B");
  });

  it("holds call.progress while a recently enqueued call.requested status is still in flight", async () => {
    const { calls, channel, ctx, gates } = createHarness();
    channel.state.threadStatus = { atMs: Date.now() - 10_000, text: "Thinking..." };

    defaultEvents["call.requested"]!(
      {
        data: {
          callId: "c1",
          capability: { kind: "tool", name: "bash" },
          owner: { runId: "run_0" },
        },
        scope: { runId: "run_0", turnId: "turn_0" },
        type: "call.requested",
      } as never,
      ctx,
    );
    defaultEvents["call.progress"]!(
      {
        data: { callId: "c1", label: "Progress label" },
        scope: { runId: "run_0", turnId: "turn_0" },
        type: "call.progress",
      } as never,
      ctx,
    );

    expect(calls).toEqual(["Bash"]);
    gates[0]!.resolve();
    await statusWritesSettled(channel);
    expect(calls).toEqual(["Bash"]);
  });

  it("does not strand a status enqueued in the microtask right as the pump finishes", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();

    showStatusBehindTurn(ctx, () => ({ text: "Step 1" }));
    const enqueued = waitUntilTasks[0]!.then(() => {
      showStatusBehindTurn(ctx, () => ({ text: "Step 2" }));
    });

    gates[0]!.resolve();
    await enqueued;

    await vi.waitFor(() => expect(calls).toEqual(["Step 1", "Step 2"]), { timeout: 250 });
    gates[1]!.resolve();
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);
    expect(channel.state.threadStatus?.text).toBe("Step 2");
  });

  it("recovers cleanly if the initial status callback throws synchronously", async () => {
    const { calls, channel, ctx, gates, waitUntilTasks } = createHarness();
    const boom = new Error("bad_spec");

    showStatusBehindTurn(ctx, () => {
      throw boom;
    });
    const firstHandled = waitUntilTasks[0]!.catch((error: unknown) => error);
    await expect(firstHandled).resolves.toBe(boom);

    showStatusBehindTurn(ctx, () => ({ text: "Recovered" }));
    expect(calls).toEqual(["Recovered"]);
    gates[0]!.resolve();
    await statusWritesSettled(channel);
    expect(channel.state.threadStatus?.text).toBe("Recovered");
  });
});

describe("Slack thread status after an ignored delivery", () => {
  function queuedView() {
    const tables = emptyTables();
    foldLine(
      tables,
      {
        at: "2026-12-16T00:00:00.000Z",
        facts: [
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
        ],
      } as never,
      0,
      { retention: "operational" },
    );
    return snapshotOf(tables);
  }

  async function settle(
    outcome: "ignored" | "applied",
    options: { readonly busy?: boolean; readonly codeChannel?: boolean } = {},
  ) {
    const { calls, channel, ctx, gates } = createHarness();
    (channel.slack as { codeChannel: boolean }).codeChannel = options.codeChannel === true;
    const context = options.busy === true ? { ...ctx, view: queuedView() } : ctx;
    const settled = defaultEvents["delivery.settled"]!(
      { data: { deliveryId: "d_2", outcome }, type: "delivery.settled" } as never,
      context,
    );
    await vi.waitFor(() => expect(gates.length).toBeLessThanOrEqual(1));
    gates[0]?.resolve();
    await settled;
    return [
      ...calls,
      ...vi.mocked(channel.slack.request).mock.calls.map(([operation]) => operation),
    ];
  }

  it("hides the status when an idle session ignores a delivery", async () => {
    expect(await settle("ignored")).toEqual([undefined]);
  });

  it("leaves the status alone while work is queued, after an applied delivery, or in a code channel", async () => {
    expect(await settle("ignored", { busy: true })).toEqual([]);
    expect(await settle("applied")).toEqual([]);
    expect(await settle("ignored", { codeChannel: true })).toEqual([]);
  });
});

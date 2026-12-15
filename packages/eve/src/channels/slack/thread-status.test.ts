import { describe, expect, it, vi } from "vitest";

import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { defaultEvents } from "#channels/slack/defaults.js";
import { captureLogRecords } from "#testing/log-records.js";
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

describe("Slack ordinary-thread Agent Session lifecycle", () => {
  function createThreadSessionHarness(
    sessionResponse: (body: Record<string, unknown>) => Record<string, unknown> = () => ({
      ok: true,
    }),
  ) {
    const events: Array<{ readonly api: string; readonly value: unknown }> = [];
    const state = {
      channelId: "C01",
      teamId: "T01",
      threadTs: "1700000000.000001",
    } as SlackChannelState;
    const request = vi.fn(async (operation: string, body: unknown) => {
      const record = body as Record<string, unknown>;
      events.push({ api: operation, value: record.status });
      return sessionResponse(record);
    });
    const post = vi.fn(async () => ({ id: "1.2", raw: { ok: true } }));
    const startTyping = vi.fn(async (status?: string) => {
      events.push({ api: "assistant.threads.setStatus", value: status ?? "" });
    });
    const channel: SlackEventContext = {
      slack: {
        channelId: "C01",
        codeChannel: false,
        request,
        teamId: "T01",
        threadTs: "1700000000.000001",
      } as never,
      state,
      thread: { post, startTyping } as never,
    };
    const waitUntilTasks: Promise<unknown>[] = [];
    const ctx: ChannelEventContext<SlackEventContext> = {
      channel,
      view: emptySessionView(),
      waitUntil: (task: Promise<unknown>) => {
        waitUntilTasks.push(task);
      },
    } as never;
    const sessionStatuses = () =>
      events
        .filter((entry) => entry.api === "agents.sessions.setStatus")
        .map((entry) => entry.value);
    return { channel, ctx, events, request, sessionStatuses, startTyping, state, waitUntilTasks };
  }

  it("transitions processing once, suspends after clearing typing on pause, resumes processing, and clears on settle", async () => {
    const { channel, ctx, events, sessionStatuses, waitUntilTasks } = createThreadSessionHarness();

    await showStatus(channel, "Thinking...");
    showStatusBehindTurn(ctx, () => ({ text: "Running bash..." }));
    showStatusBehindTurn(ctx, () => ({ text: "Writing a reply..." }));
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);

    expect(sessionStatuses()).toEqual(["processing"]);

    await hideStatus(channel);
    expect(sessionStatuses()).toEqual(["processing", "suspended"]);
    const lastTwo = events.slice(-2);
    expect(lastTwo).toEqual([
      { api: "assistant.threads.setStatus", value: "" },
      { api: "agents.sessions.setStatus", value: "suspended" },
    ]);

    await showStatus(channel, "Resuming...");
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing"]);

    await hideStatus(channel);
    defaultEvents["call.started"]!(
      {
        data: { callId: "c1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.started",
      } as never,
      ctx,
    );
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);
    expect(sessionStatuses()).toEqual([
      "processing",
      "suspended",
      "processing",
      "suspended",
      "processing",
    ]);

    await clearStatus(channel);
    expect(sessionStatuses()).toEqual([
      "processing",
      "suspended",
      "processing",
      "suspended",
      "processing",
      "active",
    ]);
  });

  it("clears Agent Session status on failed, cancelled, and completed turns", async () => {
    for (const outcome of ["completed", "cancelled", "failed"] as const) {
      const { channel, ctx, sessionStatuses } = createThreadSessionHarness();

      await showStatus(channel, "Thinking...");
      await defaultEvents["turn.settled"]!(
        {
          data: {
            ...(outcome === "failed" && {
              error: { code: "model_error", message: "boom", retryable: false },
            }),
            outcome,
            turnId: "t1",
          },
          type: "turn.settled",
        } as never,
        ctx,
      );

      expect(sessionStatuses()).toEqual(["processing", "active"]);
    }
  });

  it.each(["not_authorized", "feature_disabled"] as const)(
    "stops retrying agents.sessions.setStatus silently on %s and resumes on the next turn",
    async (error) => {
      let agentEnabled = false;
      const { records } = captureLogRecords();
      const { channel, sessionStatuses, startTyping } = createThreadSessionHarness(() =>
        agentEnabled ? { ok: true } : { error, ok: false },
      );

      await showStatus(channel, "Thinking...");
      await showStatus(channel, "Running bash...");
      await hideStatus(channel);
      await clearStatus(channel);

      expect(sessionStatuses()).toEqual(["processing"]);
      expect(records.filter((entry) => entry.level === "warn" || entry.level === "error")).toEqual(
        [],
      );
      expect(startTyping.mock.calls.map(([text]) => text ?? "")).toEqual([
        "Thinking...",
        "Running bash...",
        "",
        "",
      ]);

      agentEnabled = true;
      await showStatus(channel, "Next turn...");
      await clearStatus(channel);
      expect(sessionStatuses()).toEqual(["processing", "processing", "active"]);
    },
  );

  it("backs off after a failed agents.sessions.setStatus write instead of retrying every update", async () => {
    const { records } = captureLogRecords();
    const { channel, sessionStatuses } = createThreadSessionHarness(() => ({
      error: "ratelimited",
      ok: false,
    }));

    await showStatus(channel, "Thinking...");
    await showStatus(channel, "Running bash...");
    await showStatus(channel, "Writing a reply...");
    await clearStatus(channel);

    expect(sessionStatuses()).toEqual(["processing"]);
    expect(records.filter((entry) => entry.level === "warn")).toHaveLength(1);
  });

  it("still clears Agent Session status to active at turn end after a transient suspend failure", async () => {
    let failNext = false;
    const { channel, sessionStatuses } = createThreadSessionHarness(() => {
      if (failNext) {
        failNext = false;
        return { error: "ratelimited", ok: false };
      }
      return { ok: true };
    });

    await showStatus(channel, "Thinking...");
    failNext = true;
    await hideStatus(channel);
    await clearStatus(channel);

    expect(sessionStatuses()).toEqual(["processing", "suspended", "active"]);
  });

  it("does not mint an Agent Session on a quiet turn that never showed status", async () => {
    const { channel, sessionStatuses } = createThreadSessionHarness();
    channel.state.quietStatus = true;

    await showStatus(channel, "Thinking...");
    await clearStatus(channel);

    expect(sessionStatuses()).toEqual([]);
  });
});

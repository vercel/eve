import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { emptySessionView as emptyTables, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { defaultEvents } from "#channels/slack/defaults.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { captureLogRecords } from "#testing/log-records.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import {
  clearStatus,
  hideStatus,
  restoreStatus,
  SESSION_STATUS_REFRESH_MS,
  showStatus,
  showStatusBehindTurn,
  STATUS_KEEPALIVE_INTERVAL_MS,
  statusWritesSettled,
  stopStatusKeepalive,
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

describe("Slack ordinary-thread Agent Session lifecycle", () => {
  function createThreadSessionHarness(
    sessionResponse: (
      body: Record<string, unknown>,
      operation: string,
    ) => Record<string, unknown> = () => ({ ok: true }),
    options?: { readonly codeChannel?: boolean; readonly pendingSessionTitle?: string },
  ) {
    const events: Array<{
      readonly api: string;
      readonly body?: Record<string, unknown>;
      readonly value: unknown;
    }> = [];
    const state = {
      channelId: "C01",
      ...(options?.codeChannel === true && { codeChannel: true }),
      ...(options?.pendingSessionTitle !== undefined && {
        pendingSessionTitle: options.pendingSessionTitle,
      }),
      teamId: "T01",
      threadTs: options?.codeChannel === true ? null : "1700000000.000001",
    } as SlackChannelState;
    const request = vi.fn(async (operation: string, body: unknown) => {
      const record = body as Record<string, unknown>;
      events.push({ api: operation, body: record, value: record.status });
      return sessionResponse(record, operation);
    });
    const startTyping = vi.fn(async (status?: string) => {
      events.push({ api: "assistant.threads.setStatus", value: status ?? "" });
    });
    const channel: SlackEventContext = {
      slack: {
        channelId: "C01",
        codeChannel: options?.codeChannel === true,
        request,
        teamId: "T01",
        threadTs: options?.codeChannel === true ? "" : "1700000000.000001",
      } as never,
      state,
      thread: { post: vi.fn(async () => ({ id: "1.2", raw: { ok: true } })), startTyping } as never,
    };
    const waitUntilTasks: Promise<unknown>[] = [];
    const ctx: ChannelEventContext<SlackEventContext> = {
      channel,
      view: emptySessionView(),
      waitUntil: (task: Promise<unknown>) => void waitUntilTasks.push(task),
    } as never;
    const sessionStatuses = () =>
      events
        .filter((entry) => entry.api === "agents.sessions.setStatus")
        .map((entry) => entry.value);
    return { channel, ctx, events, sessionStatuses, startTyping, waitUntilTasks };
  }

  it("transitions processing once, suppresses redundant assistant.threads.setStatus, suspends, resumes on call.started, and clears on every settle outcome", async () => {
    const { channel, ctx, events, sessionStatuses, startTyping, waitUntilTasks } =
      createThreadSessionHarness();

    await showStatus(channel, "Thinking...");
    showStatusBehindTurn(ctx, () => ({ text: "Running bash..." }));
    showStatusBehindTurn(ctx, () => ({ text: "Writing a reply..." }));
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);
    await restoreStatus(channel);
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(startTyping).not.toHaveBeenCalled();

    await hideStatus(channel);
    expect(events.slice(-2).map(({ api, value }) => ({ api, value }))).toEqual([
      { api: "agents.sessions.setStatus", value: "processing" },
      { api: "agents.sessions.setStatus", value: "suspended" },
    ]);
    expect(startTyping).not.toHaveBeenCalled();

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
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing"]);
    expect(startTyping).not.toHaveBeenCalled();

    for (const outcome of ["completed", "cancelled", "failed"] as const) {
      const turn = createThreadSessionHarness();
      await showStatus(turn.channel, "Thinking...");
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
        turn.ctx,
      );
      expect(turn.sessionStatuses()).toEqual(["processing", "active"]);
      expect(turn.startTyping).not.toHaveBeenCalled();
    }
  });

  it("sends pendingSessionTitle on the first agents.sessions.setStatus call, falls back to rename when session already exists, clears stale title on unsupported, and skips redundant code-channel clear", async () => {
    let echoTitle = true;
    const { channel, events, startTyping } = createThreadSessionHarness(
      (record, operation) =>
        operation === "agents.sessions.setStatus"
          ? {
              ok: true,
              ...(echoTitle && typeof record.title === "string" && { title: record.title }),
            }
          : { ok: true },
      { pendingSessionTitle: "  Deploy   triage  " },
    );

    await showStatus(channel, "Thinking...");
    await clearStatus(channel);
    const rpcCalls = () =>
      events
        .filter((entry) => entry.body !== undefined)
        .map(({ api, body }) => ({ body, method: api }));
    expect(rpcCalls()).toEqual([
      {
        body: {
          channel_id: "C01",
          status: "processing",
          thread_ts: "1700000000.000001",
          title: "Deploy triage",
        },
        method: "agents.sessions.setStatus",
      },
      {
        body: { channel_id: "C01", status: "active", thread_ts: "1700000000.000001" },
        method: "agents.sessions.setStatus",
      },
    ]);
    expect(channel.state.agentSessionTitle).toBe("Deploy triage");
    expect(channel.state.pendingSessionTitle).toBeNull();
    expect(startTyping).not.toHaveBeenCalled();

    echoTitle = false;
    channel.state.pendingSessionTitle = "Updated topic";
    await showStatus(channel, "Turn 2...");
    await clearStatus(channel);
    expect(rpcCalls().slice(2)).toEqual([
      {
        body: {
          channel_id: "C01",
          status: "processing",
          thread_ts: "1700000000.000001",
          title: "Updated topic",
        },
        method: "agents.sessions.setStatus",
      },
      {
        body: {
          channel_id: "C01",
          thread_ts: "1700000000.000001",
          title: "Updated topic",
        },
        method: "agents.sessions.rename",
      },
      {
        body: { channel_id: "C01", status: "active", thread_ts: "1700000000.000001" },
        method: "agents.sessions.setStatus",
      },
    ]);
    expect(channel.state.agentSessionTitle).toBe("Updated topic");
    expect(startTyping).not.toHaveBeenCalled();

    await hideStatus(channel);
    expect(startTyping).toHaveBeenCalledWith();

    const unsupported = createThreadSessionHarness(
      () => ({ error: "feature_disabled", ok: false }),
      {
        pendingSessionTitle: "Plain app title",
      },
    );
    await showStatus(unsupported.channel, "Thinking...");
    expect(unsupported.channel.state.pendingSessionTitle).toBeNull();

    const codeChannel = createThreadSessionHarness(undefined, { codeChannel: true });
    codeChannel.channel.state.agentSessionStatus = { atMs: Date.now(), status: "cleared" };
    await clearStatus(codeChannel.channel);
    expect(codeChannel.startTyping).not.toHaveBeenCalled();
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

  it("backs off on transient failures, preserves active cleanup after a failed suspend, and skips quiet turns", async () => {
    const { records } = captureLogRecords();
    const rateLimited = createThreadSessionHarness(() => ({ error: "ratelimited", ok: false }));
    await showStatus(rateLimited.channel, "Thinking...");
    await showStatus(rateLimited.channel, "Running bash...");
    await clearStatus(rateLimited.channel);
    expect(rateLimited.sessionStatuses()).toEqual(["processing"]);
    expect(records.filter((entry) => entry.level === "warn")).toHaveLength(1);

    let failSuspend = false;
    const transientSuspend = createThreadSessionHarness(() =>
      failSuspend ? ((failSuspend = false), { error: "ratelimited", ok: false }) : { ok: true },
    );
    await showStatus(transientSuspend.channel, "Thinking...");
    failSuspend = true;
    await hideStatus(transientSuspend.channel);
    await clearStatus(transientSuspend.channel);
    expect(transientSuspend.sessionStatuses()).toEqual(["processing", "suspended", "active"]);

    const quiet = createThreadSessionHarness();
    quiet.channel.state.quietStatus = true;
    await showStatus(quiet.channel, "Thinking...");
    await clearStatus(quiet.channel);
    expect(quiet.sessionStatuses()).toEqual([]);
  });
});

describe("Slack thread status active-step keepalive", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createActiveHarness(sessionSupported = false) {
    const startTyping = vi.fn(async (_status?: string) => {});
    const request = vi.fn(async () =>
      sessionSupported ? { ok: true } : { error: "feature_disabled", ok: false },
    );
    const state = {} as SlackChannelState;
    const channel: SlackEventContext = {
      slack: { channelId: "C01", codeChannel: false, request, threadTs: "1.0" } as never,
      state,
      thread: { startTyping } as never,
    };
    return { channel, request, startTyping };
  }

  it("refreshes legacy assistant status every keepalive interval and refreshes Agent Sessions only every 30m", async () => {
    vi.useFakeTimers();
    const { channel, startTyping } = createActiveHarness(false);

    await showStatus(channel, "Thinking...");
    expect(startTyping.mock.calls.map(([text]) => text)).toEqual(["Thinking..."]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS - 1_000);
    expect(startTyping).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await statusWritesSettled(channel);
    expect(startTyping.mock.calls.map(([text]) => text)).toEqual(["Thinking...", "Thinking..."]);

    await vi.advanceTimersByTimeAsync(40_000);
    await showStatus(channel, "Running bash...");
    expect(startTyping.mock.calls.map(([text]) => text)).toEqual([
      "Thinking...",
      "Thinking...",
      "Running bash...",
    ]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS - 1_000);
    expect(startTyping).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_000);
    await statusWritesSettled(channel);
    expect(startTyping.mock.calls.map(([text]) => text)).toEqual([
      "Thinking...",
      "Thinking...",
      "Running bash...",
      "Running bash...",
    ]);

    await clearStatus(channel);

    const agentSession = createActiveHarness(true);
    await showStatus(agentSession.channel, "Thinking...");
    expect(agentSession.request).toHaveBeenCalledTimes(1);
    expect(agentSession.startTyping).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 3);
    expect(agentSession.request).toHaveBeenCalledTimes(1);
    expect(agentSession.startTyping).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SESSION_STATUS_REFRESH_MS);
    await statusWritesSettled(agentSession.channel);
    expect(agentSession.request).toHaveBeenCalledTimes(2);
    expect(agentSession.startTyping).not.toHaveBeenCalled();

    await clearStatus(agentSession.channel);
  });

  it("stops refreshing on clearStatus, hideStatus, and adapter.close", async () => {
    vi.useFakeTimers();
    const first = createActiveHarness();
    await showStatus(first.channel, "Thinking...");
    await clearStatus(first.channel);
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    expect(first.startTyping.mock.calls.map(([text]) => text ?? "")).toEqual(["Thinking...", ""]);

    const second = createActiveHarness();
    await showStatus(second.channel, "Working...");
    await hideStatus(second.channel);
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    expect(second.startTyping.mock.calls.map(([text]) => text ?? "")).toEqual(["Working...", ""]);

    const third = createActiveHarness();
    await showStatus(third.channel, "Long step...");
    const compiled = slackChannel();
    expect(isCompiledChannel(compiled)).toBe(true);
    if (isCompiledChannel(compiled)) {
      compiled.adapter.close?.(third.channel.state);
    }
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    expect(third.startTyping.mock.calls.map(([text]) => text)).toEqual(["Long step..."]);
  });

  it("drains an in-flight keepalive write before clearStatus clears the indicator", async () => {
    vi.useFakeTimers();
    const { calls, channel, gates } = createHarness();

    const initial = showStatus(channel, "Thinking...");
    await Promise.resolve();
    gates[0]!.resolve();
    await initial;

    vi.advanceTimersByTime(STATUS_KEEPALIVE_INTERVAL_MS);
    expect(calls).toEqual(["Thinking...", "Thinking..."]);

    const clearing = clearStatus(channel);
    expect(calls).toEqual(["Thinking...", "Thinking..."]);

    gates[1]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["Thinking...", "Thinking...", undefined]);
    gates[2]!.resolve();
    await clearing;
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("does not arm keepalive timers for code channels", async () => {
    vi.useFakeTimers();
    const startTyping = vi.fn(async () => {});
    const state = { codeChannel: true } as SlackChannelState;
    const channel: SlackEventContext = {
      slack: { channelId: "C01", codeChannel: true, request: vi.fn(), threadTs: "" } as never,
      state,
      thread: { startTyping } as never,
    };

    await showStatus(channel, "Thinking...");
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 3);
    expect(startTyping).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending keepalive before showStatus writes so a slow write cannot be overwritten by stale text", async () => {
    vi.useFakeTimers();
    const { calls, channel, gates } = createHarness();

    const first = showStatus(channel, "Thinking...");
    await Promise.resolve();
    gates[0]!.resolve();
    await first;

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS - 1_000);
    const second = showStatus(channel, "Waiting for sign-in...");
    await Promise.resolve();
    expect(calls).toEqual(["Thinking...", "Waiting for sign-in..."]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(["Thinking...", "Waiting for sign-in..."]);

    gates[1]!.resolve();
    await second;
    expect(channel.state.threadStatus?.text).toBe("Waiting for sign-in...");

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    expect(calls).toEqual(["Thinking...", "Waiting for sign-in...", "Waiting for sign-in..."]);
    gates[2]!.resolve();
    await statusWritesSettled(channel);
    stopStatusKeepalive(channel.state, { close: true });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { STATUS_HOLD_MS } from "#channel/live-status.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import {
  calls as selectCalls,
  emptySessionView,
} from "#protocol/session-projection/public-view.js";
import { emptySessionView as emptyTables, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { defaultEvents } from "#channels/slack/defaults.js";
import { defineSlackRenderer, type SlackRenderer } from "#channels/slack/renderers.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";
import { captureLogRecords } from "#testing/log-records.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import {
  clearStatus,
  hasActiveStatus,
  hideStatus,
  refreshActiveStatus,
  restoreStatus,
  showStatus,
  showStatusBehindTurn,
  STATUS_KEEPALIVE_INTERVAL_MS,
  STATUS_SUSPENDED_MAX_REFRESHES,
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

  it("transitions processing once, suspends after clearing typing, resumes on call.started, and clears on every settle outcome", async () => {
    const { channel, ctx, events, sessionStatuses, waitUntilTasks } = createThreadSessionHarness();

    await showStatus(channel, "Thinking...");
    showStatusBehindTurn(ctx, () => ({ text: "Running bash..." }));
    showStatusBehindTurn(ctx, () => ({ text: "Writing a reply..." }));
    await statusWritesSettled(channel);
    await Promise.all(waitUntilTasks);
    expect(sessionStatuses()).toEqual(["processing"]);

    await hideStatus(channel);
    expect(events.slice(-2)).toEqual([
      { api: "assistant.threads.setStatus", value: "" },
      { api: "agents.sessions.setStatus", value: "suspended" },
    ]);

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

  function createActiveHarness() {
    const startTyping = vi.fn(async (_status?: string) => {});
    const request = vi.fn(async () => ({ ok: true }));
    const state = {} as SlackChannelState;
    const channel: SlackEventContext = {
      slack: { channelId: "C01", codeChannel: false, request, threadTs: "1.0" } as never,
      state,
      thread: { startTyping } as never,
    };
    return { channel, startTyping };
  }

  it("refreshes the active status every keepalive interval and resets when status changes", async () => {
    vi.useFakeTimers();
    const { channel, startTyping } = createActiveHarness();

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
    const request = vi.fn(async () => ({ ok: true }));
    const state = { codeChannel: true } as SlackChannelState;
    const channel: SlackEventContext = {
      slack: { channelId: "C01", codeChannel: true, request, threadTs: "" } as never,
      state,
      thread: { startTyping: vi.fn(async () => {}) } as never,
    };

    await showStatus(channel, "Thinking...");
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 3);
    expect(request).toHaveBeenCalledTimes(1);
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

  it("refreshes active status once via refreshActiveStatus without arming an in-process timer", async () => {
    vi.useFakeTimers();
    const { channel, startTyping } = createActiveHarness();
    expect(hasActiveStatus(channel.state)).toBe(false);
    await expect(refreshActiveStatus(channel)).resolves.toBe(false);

    channel.state.threadStatus = { atMs: Date.now() - 80_000, text: "Waiting on subagent..." };
    expect(hasActiveStatus(channel.state)).toBe(true);
    await expect(refreshActiveStatus(channel)).resolves.toBe(true);
    expect(startTyping.mock.calls.map(([text]) => text)).toEqual(["Waiting on subagent..."]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 3);
    expect(startTyping).toHaveBeenCalledTimes(1);

    channel.state.threadStatus = { atMs: 0, text: "Hidden..." };
    expect(hasActiveStatus(channel.state)).toBe(false);
    await expect(refreshActiveStatus(channel)).resolves.toBe(false);

    channel.state.threadStatus = { atMs: Date.now(), text: "Quiet..." };
    channel.state.quietStatus = true;
    expect(hasActiveStatus(channel.state)).toBe(false);

    const compiled = slackChannel();
    expect(isCompiledChannel(compiled)).toBe(true);
    if (isCompiledChannel(compiled)) {
      expect(compiled.adapter.statusKeepalive).toMatchObject({
        intervalMs: STATUS_KEEPALIVE_INTERVAL_MS,
        maxRefreshes: STATUS_SUSPENDED_MAX_REFRESHES,
      });
    }
  });
});

describe("Slack renderer status hook", () => {
  const settle = (callId: string, runId: string, label?: string): SessionEvent => ({
    data: { callId, outcome: "completed", output: "ok", ...(label !== undefined && { label }) },
    scope: { runId, turnId: "t1" },
    type: "call.settled",
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createChannelHarness(
    renderers: readonly SlackRenderer[],
    options: {
      readonly codeChannel?: boolean;
      readonly respond?: (method: string, body: Record<string, unknown>) => Response | undefined;
      readonly threadTs?: null;
    } = {},
  ) {
    const apiEvents: Array<{
      readonly body: Record<string, unknown>;
      readonly method: string;
    }> = [];
    const waitUntilTasks: Promise<unknown>[] = [];
    const definition = slackChannel({
      api: {
        fetch: async (input, init) => {
          const method = String(input).replace("https://slack.com/api/", "");
          const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
          const body = init?.body
            ? (decodeSlackApiBody(init.body, contentType) as Record<string, unknown>)
            : {};
          apiEvents.push({ body, method });
          return (
            options.respond?.(method, body) ??
            Response.json({ ok: true, ts: `ts_${apiEvents.length}` })
          );
        },
      },
      credentials: { botToken: "xoxb-test" },
      renderers,
    });
    const codeChannel = options.codeChannel === true;
    const { channel } = slackRenderingHarness(
      definition,
      {
        audience: "private",
        channelId: "C01",
        ...(codeChannel && { codeChannel: true }),
        teamId: "T01",
        threadTs: codeChannel || options.threadTs === null ? null : "1700000000.000001",
      },
      { waitUntil: (task) => void waitUntilTasks.push(task) },
    );
    if (!isCompiledChannel(definition)) throw new Error("Expected compiled channel.");
    const adapter = definition.adapter;
    const store = new ContextContainer();
    store.setVirtualContext(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "s1",
      turn: { id: "t1", sequence: 0 },
    });
    const tables = emptyTables();
    let position = 0;

    async function drain(): Promise<void> {
      let drained = 0;
      while (drained < waitUntilTasks.length) {
        const pending = waitUntilTasks.slice(drained);
        drained = waitUntilTasks.length;
        await Promise.allSettled(pending);
      }
      await statusWritesSettled(channel);
    }

    async function commit(...facts: SessionEvent[]): Promise<void> {
      await emit(facts, true);
    }

    async function emit(facts: readonly SessionEvent[], shouldDrain = false): Promise<void> {
      const linePosition = position;
      position += 1;
      foldLine(
        tables,
        { at: `2026-12-20T00:00:${String(10 + linePosition).padStart(2, "0")}.000Z`, facts },
        linePosition,
        { retention: "operational" },
      );
      const adapterCtx = {
        ...channel,
        position: { index: 0, line: linePosition },
        view: tables,
        waitUntil: (task: Promise<unknown>) => void waitUntilTasks.push(task),
      };
      for (const fact of facts) {
        const handler = adapter[fact.type as keyof typeof adapter] as
          | ((event: SessionEvent, context: typeof adapterCtx) => void | Promise<void>)
          | undefined;
        await contextStorage.run(store, () => handler?.(fact, adapterCtx));
      }
      const committed = adapter.committed as
        | ((
            line: { facts: readonly SessionEvent[]; position: number },
            context: typeof adapterCtx,
          ) => void | Promise<void>)
        | undefined;
      await contextStorage.run(store, () =>
        committed?.({ facts, position: linePosition }, adapterCtx),
      );
      if (shouldDrain) await drain();
    }

    const sessionStatuses = () =>
      apiEvents
        .filter((entry) => entry.method === "agents.sessions.setStatus")
        .map((entry) => entry.body.status);
    const typingStatuses = () =>
      apiEvents
        .filter((entry) => entry.method === "assistant.threads.setStatus")
        .map((entry) => entry.body.status);

    const methods = () =>
      apiEvents.map((entry) => entry.method).filter((method) => method !== "chat.getPermalink");
    const refreshSuspended = async () =>
      await adapter.statusKeepalive?.refresh(channel as never, { turnId: "t1", view: tables });

    const firstRefreshMs = () => adapter.statusKeepalive?.firstRefreshMs?.(channel.state as never);
    const settleStep = async () => await adapter.settle?.(channel.state as never);
    const startStep = () => {
      (channel as { state: SlackChannelState }).state = { ...channel.state };
    };

    return {
      channel,
      commit,
      drain,
      emit,
      firstRefreshMs,
      methods,
      refreshSuspended,
      settleStep,
      startStep,
      sessionStatuses,
      typingStatuses,
    };
  }

  const hasPlan = (view: Parameters<typeof selectCalls>[0], turnId: string) =>
    selectCalls(view, { name: "update_progress", turnId }).some((entry) => {
      const tasks = (entry.input as { readonly tasks?: readonly unknown[] } | undefined)?.tasks;
      return Array.isArray(tasks) && tasks.length > 0;
    });

  const deferUntilPlan = defineSlackRenderer({
    status(ctx, next) {
      const status = next(ctx);
      if (ctx.codeChannel || ctx.phase !== "working") return status;
      return hasPlan(ctx.view, ctx.turnId) ? status : { ...status, session: null };
    },
  });

  const modelRunFacts = (runId: string): SessionEvent[] => [
    {
      data: { owner: { turnId: "t1" }, runId },
      scope: { runId, turnId: "t1" },
      type: "model.requested",
    },
    {
      data: { attempt: 0, modelId: "test-model", runId },
      scope: { runId, turnId: "t1" },
      type: "model.started",
    },
  ];

  const startTurn = (commit: (...facts: SessionEvent[]) => Promise<void>, runId?: string) =>
    commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
      ...(runId === undefined ? [] : modelRunFacts(runId)),
    );

  const callReq = (
    callId: string,
    name: string,
    owner: { readonly runId: string } | { readonly callId: string },
    options: {
      readonly input?: Record<string, unknown>;
      readonly kind?: "agent" | "tool";
      readonly runId?: string;
    } = {},
  ): SessionEvent => ({
    data: {
      callId,
      capability: { kind: options.kind ?? "tool", name },
      input: (options.input ?? {}) as never,
      owner,
    },
    scope: { runId: options.runId ?? ("runId" in owner ? owner.runId : "r1"), turnId: "t1" },
    type: "call.requested",
  });

  const planInput = { tasks: [{ status: "in_progress", title: "Inspecting logs" }] };

  it("defers Agent Session status until a plan tool runs without reverting typing or breaking keepalive", async () => {
    vi.useFakeTimers();
    const { channel, commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      deferUntilPlan,
    ]);

    await startTurn(commit, "r1");
    expect(typingStatuses()).toEqual(["Thinking..."]);
    expect(sessionStatuses()).toEqual([]);

    await commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);
    expect(sessionStatuses()).toEqual([]);

    await commit({
      data: { awaiting: [{ interactionId: "i1" }], turnId: "t1" },
      type: "turn.paused",
    });
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", ""]);
    expect(sessionStatuses()).toEqual([]);

    await commit({
      data: { callId: "c1" },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.started",
    });
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", "", "Read file"]);
    expect(sessionStatuses()).toEqual([]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await drain();
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", "", "Read file", "Read file"]);
    expect(sessionStatuses()).toEqual([]);

    await commit(
      ...modelRunFacts("r2"),
      callReq("c2", "read_file", { runId: "r2" }),
      callReq("c3", "update_progress", { runId: "r2" }, { input: planInput }),
    );
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses().at(-1)).toBe("Read file +1 more");

    await commit({
      data: { awaiting: [{ interactionId: "i2" }], turnId: "t1" },
      type: "turn.paused",
    });
    expect(sessionStatuses()).toEqual(["processing", "suspended"]);

    await commit({
      data: { callId: "c3" },
      scope: { runId: "r2", turnId: "t1" },
      type: "call.started",
    });
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing"]);

    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing", "active"]);
    expect(typingStatuses().at(-1)).toBe("");
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("activates session status on committed nested calls and keeps typing clean on same-line plan calls", async () => {
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([deferUntilPlan]);

    await startTurn(commit, "r1");
    await commit(
      callReq("c1", "read_file", { runId: "r1" }),
      callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput }),
    );
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);

    const typingBeforeReply = typingStatuses().length;
    await commit({
      data: { kind: "text", partId: "p1", phase: "reply", runId: "r1", value: "All done." },
      scope: { runId: "r1", turnId: "t1" },
      type: "content.completed",
    });
    await commit({
      data: { callId: "c1", outcome: "completed", output: "ok" },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.settled",
    });
    expect(typingStatuses()).toHaveLength(typingBeforeReply);

    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "active"]);
  });

  it("resolves unscoped task.started to its turn and never opens a session when suppressed", async () => {
    let allow = false;
    const { commit, sessionStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const base = next(ctx);
          return allow ? base : { ...base, session: null };
        },
      }),
    ]);

    await startTurn(commit, "r1");
    await commit(callReq("c_sub", "researcher", { runId: "r1" }, { kind: "agent" }));
    expect(sessionStatuses()).toEqual([]);

    allow = true;
    await commit({
      data: { kind: "agent", name: "researcher", startedBy: { callId: "c_sub" }, taskId: "task_1" },
      type: "task.started",
    });
    expect(sessionStatuses()).toEqual(["processing"]);
    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "active"]);

    allow = false;
    const neverOpened = createChannelHarness([
      defineSlackRenderer({
        status: (ctx, next) => ({ ...next(ctx), session: null }),
      }),
    ]);
    await startTurn(neverOpened.commit, "r1");
    await neverOpened.commit(callReq("c_sub", "researcher", { runId: "r1" }, { kind: "agent" }));
    await neverOpened.commit({
      data: { outcome: "completed", turnId: "t1" },
      type: "turn.settled",
    });
    expect(neverOpened.sessionStatuses()).toEqual([]);
    expect(neverOpened.typingStatuses().at(-1)).toBe("");
  });

  const deferFor = (ms: number) => {
    const startedAt = Date.now();
    return defineSlackRenderer({
      status: (ctx, next) => {
        const status = next(ctx);
        return Date.now() - startedAt >= ms ? status : { ...status, session: null };
      },
    });
  };

  it("re-evaluates the status hook when it refreshes a long tool call", async () => {
    vi.useFakeTimers();
    const { commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      deferFor(60_000),
    ]);
    await startTurn(commit, "r1");
    await commit(callReq("c1", "bash", { runId: "r1" }));
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS - 1);
    expect(sessionStatuses()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await drain();
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual(["Thinking...", "Bash", "Bash"]);
  });

  it("re-evaluates the status hook when it refreshes a suspended turn", async () => {
    vi.useFakeTimers();
    const refresh = async (renderers: readonly SlackRenderer[]) => {
      const harness = createChannelHarness(renderers);
      await startTurn(harness.commit, "r1");
      await vi.advanceTimersByTimeAsync(70_000);
      const active = await harness.refreshSuspended();
      return { active, sessions: harness.sessionStatuses(), typing: harness.typingStatuses() };
    };

    const thinking = ["Thinking...", "Thinking..."];
    expect(await refresh([deferFor(60_000)])).toEqual({
      active: true,
      sessions: ["processing"],
      typing: thinking,
    });
    expect(await refresh([deferFor(600_000)])).toEqual({
      active: true,
      sessions: [],
      typing: thinking,
    });
    expect(await refresh([])).toEqual({ active: true, sessions: ["processing"], typing: thinking });
  });

  const postedInThread = (method: string) =>
    method === "chat.postMessage"
      ? Response.json({
          message: { thread_ts: "1700000000.000001" },
          ok: true,
          ts: "1700000000.000009",
        })
      : undefined;

  it.each([
    ["with a status hook", [defineSlackRenderer({ status: (ctx, next) => next(ctx) })]],
    ["without one", []],
  ] as const)(
    "restores the status after a renderer posts while the turn works, %s",
    async (_name, extra) => {
      const update = defineSlackRenderer({
        events: {
          async "call.settled"(event, ctx, next) {
            await next();
            if (event.data.callId === "c_update") await ctx.channel.thread.post("Halfway there.");
          },
        },
      });
      const { commit, methods } = createChannelHarness([update, ...extra], {
        respond: postedInThread,
      });
      await startTurn(commit, "r1");
      await commit(
        callReq("c_long", "bash", { runId: "r1" }),
        callReq("c_update", "update_progress", { runId: "r1" }),
      );
      const before = methods().length;
      await commit(settle("c_update", "r1"));
      expect(methods().slice(before)).toEqual(["chat.postMessage", "assistant.threads.setStatus"]);

      await commit(settle("c_long", "r1"));
      expect(methods().slice(before)).toHaveLength(2);
    },
  );

  it.each([
    ["with a status hook", [defineSlackRenderer({ status: (ctx, next) => next(ctx) })]],
    ["without one", []],
  ] as const)(
    "keeps a tool label for three seconds, then shows the latest one, %s",
    async (_name, renderers) => {
      vi.useFakeTimers();
      const { commit, drain, typingStatuses } = createChannelHarness(renderers);
      await startTurn(commit, "r1");
      await commit(callReq("c1", "read_file", { runId: "r1" }));
      await commit(settle("c1", "r1"));
      await vi.advanceTimersByTimeAsync(500);
      await commit(...modelRunFacts("r2"));
      await commit(callReq("c2", "grep", { runId: "r2" }));
      await commit(settle("c2", "r2"));
      await vi.advanceTimersByTimeAsync(500);
      await commit(...modelRunFacts("r3"));
      await commit(callReq("c3", "bash", { runId: "r3" }));
      expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);

      await vi.advanceTimersByTimeAsync(2_000);
      await drain();
      expect(typingStatuses()).toEqual(["Thinking...", "Read file", "Bash"]);
    },
  );

  it("bounds status writes when every step runs a different tool", async () => {
    vi.useFakeTimers();
    const { commit, drain, typingStatuses } = createChannelHarness([]);
    await startTurn(commit, "r0");
    for (let step = 0; step < 20; step += 1) {
      if (step > 0) await commit(...modelRunFacts(`r${step}`));
      await vi.advanceTimersByTimeAsync(900);
      await commit(callReq(`c${step}`, step % 2 ? "bash" : "grep", { runId: `r${step}` }));
      await vi.advanceTimersByTimeAsync(600);
      await commit(settle(`c${step}`, `r${step}`));
    }
    await drain();
    expect(typingStatuses().length).toBeLessThanOrEqual(1 + 30_000 / STATUS_HOLD_MS);
  });

  const twoQuickCalls = async (commit: (...facts: SessionEvent[]) => Promise<void>) => {
    await startTurn(commit, "r1");
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    await commit(settle("c1", "r1"));
    await commit(...modelRunFacts("r2"));
    await commit(callReq("c2", "bash", { runId: "r2" }));
  };

  it("refreshes a suspended turn early when a label is still waiting", async () => {
    vi.useFakeTimers();
    const harness = createChannelHarness([]);
    await startTurn(harness.commit, "r1");
    await harness.commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(harness.firstRefreshMs()).toBeUndefined();
    await harness.commit(settle("c1", "r1"), ...modelRunFacts("r2"));
    await vi.advanceTimersByTimeAsync(1_000);
    await harness.commit(callReq("c2", "bash", { runId: "r2" }));
    expect(harness.firstRefreshMs()).toBe(STATUS_HOLD_MS - 1_000);

    stopStatusKeepalive(harness.channel.state, { close: true });
    await vi.advanceTimersByTimeAsync(STATUS_HOLD_MS);
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file"]);

    await harness.refreshSuspended();
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file", "Bash"]);
    expect(harness.firstRefreshMs()).toBeUndefined();
  });

  it("keeps a label waiting when the next step's facts re-run the status hook", async () => {
    vi.useFakeTimers();
    const harness = createChannelHarness([
      defineSlackRenderer({ status: (ctx, next) => next(ctx) }),
    ]);
    await twoQuickCalls(harness.commit);
    stopStatusKeepalive(harness.channel.state, { close: true });
    harness.startStep();
    await harness.commit(settle("c2", "r2"));
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file"]);
    await vi.advanceTimersByTimeAsync(STATUS_HOLD_MS);
    await harness.drain();
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file", "Bash"]);
  });

  it("opens the Agent Session at once while a tool label is waiting", async () => {
    vi.useFakeTimers();
    let allow = false;
    const harness = createChannelHarness([
      defineSlackRenderer({
        status: (ctx, next) => (allow ? next(ctx) : { ...next(ctx), session: null }),
      }),
    ]);
    await twoQuickCalls(harness.commit);
    expect(harness.sessionStatuses()).toEqual([]);

    allow = true;
    await harness.commit(settle("c2", "r2"));
    expect(harness.sessionStatuses()).toEqual(["processing"]);
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file"]);

    await vi.advanceTimersByTimeAsync(STATUS_HOLD_MS);
    await harness.drain();
    expect(harness.sessionStatuses()).toEqual(["processing"]);
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file", "Bash"]);
  });

  it("waits for a refresh that is still in flight before the step ends", async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<Response>();
    const harness = createChannelHarness([deferFor(60_000)], {
      respond: (method) =>
        method === "agents.sessions.setStatus" ? (response.promise as never) : undefined,
    });
    await startTurn(harness.commit, "r1");
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    expect(harness.sessionStatuses()).toEqual(["processing"]);
    expect(harness.channel.state.agentSessionStatus).toBeUndefined();

    const settled = harness.settleStep();
    response.resolve(Response.json({ ok: true }));
    expect(await settled).toBe(true);
    expect(harness.channel.state.agentSessionStatus).toMatchObject({ status: "processing" });
    expect(await harness.settleStep()).toBe(false);
  });

  it("does not run the working status hook when it refreshes a paused status", async () => {
    vi.useFakeTimers();
    const phases: string[] = [];
    const { commit, drain, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          phases.push(ctx.phase);
          return ctx.phase === "paused" ? { session: null, text: "Waiting for you" } : next(ctx);
        },
      }),
    ]);
    await startTurn(commit, "r1");
    await commit(callReq("c1", "bash", { runId: "r1" }));
    await commit({
      data: { awaiting: [{ interactionId: "i1" }], turnId: "t1" },
      type: "turn.paused",
    });
    const before = phases.length;
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await drain();
    expect(typingStatuses().slice(-2)).toEqual(["Waiting for you", "Waiting for you"]);
    expect(phases.slice(before)).not.toContain("working");
  });

  it("restores the status after a post that finishes once its step's facts are rendered", async () => {
    vi.useFakeTimers();
    const posting = Promise.withResolvers<void>();
    const harness = createChannelHarness(
      [
        defineSlackRenderer({
          events: {
            async "call.settled"(_event, ctx, next) {
              await next();
              ctx.waitUntil(posting.promise.then(() => ctx.channel.thread.post("Halfway there.")));
            },
          },
        }),
      ],
      { respond: postedInThread },
    );
    await startTurn(harness.commit, "r1");
    await harness.commit(callReq("c1", "bash", { runId: "r1" }));
    await harness.emit([settle("c1", "r1")]);
    posting.resolve();
    await harness.drain();
    expect(harness.firstRefreshMs()).toBe(0);
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Bash"]);

    harness.startStep();
    await harness.commit(...modelRunFacts("r2"));
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Bash", "Bash"]);
  });

  it("sends a new label once when it replaces a status that a post cleared", async () => {
    vi.useFakeTimers();
    const harness = createChannelHarness([], { respond: postedInThread });
    await startTurn(harness.commit, "r1");
    await harness.commit(callReq("c1", "read_file", { runId: "r1" }));
    await vi.advanceTimersByTimeAsync(STATUS_HOLD_MS);
    await harness.channel.thread.post("Halfway there.");
    await harness.commit(
      settle("c1", "r1"),
      ...modelRunFacts("r2"),
      callReq("c2", "bash", { runId: "r2" }),
    );
    expect(harness.typingStatuses()).toEqual(["Thinking...", "Read file", "Bash"]);
  });

  it("restores the status after the post that starts the thread", async () => {
    const harness = createChannelHarness(
      [
        defineSlackRenderer({
          events: {
            async "call.requested"(_event, ctx, next) {
              await next();
              await ctx.channel.thread.post("On it.");
            },
          },
        }),
      ],
      { threadTs: null },
    );
    await startTurn(harness.commit, "r1");
    await harness.commit(callReq("c1", "bash", { runId: "r1" }));
    expect(harness.methods()).toEqual([
      "chat.postMessage",
      "agents.sessions.setStatus",
      "assistant.threads.setStatus",
    ]);
    expect(harness.typingStatuses()).toEqual(["Bash"]);
  });

  it("drops a waiting tool label when the reply posts", async () => {
    vi.useFakeTimers();
    const { commit, typingStatuses } = createChannelHarness([]);
    await startTurn(commit, "r1");
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    await commit(settle("c1", "r1"));
    await commit(...modelRunFacts("r2"));
    await commit(callReq("c2", "bash", { runId: "r2" }));
    await commit(settle("c2", "r2"));
    await commit({
      data: { kind: "text", partId: "p1", phase: "reply", runId: "r2", value: "All done." },
      scope: { runId: "r2", turnId: "t1" },
      type: "content.completed",
    });
    await vi.advanceTimersByTimeAsync(STATUS_HOLD_MS);
    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);
    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", ""]);
  });

  it("evaluates model.started lazily behind an in-flight tool label write with a status hook", async () => {
    const slowWrite = Promise.withResolvers<void>();
    let blockNext = false;
    const { channel, commit, drain, emit, typingStatuses } = createChannelHarness(
      [defineSlackRenderer({ status: (ctx, next) => next(ctx) })],
      {
        respond: (method) => {
          if (method === "assistant.threads.setStatus" && blockNext) {
            blockNext = false;
            return slowWrite.promise.then(() => Response.json({ ok: true })) as never;
          }
          return undefined;
        },
      },
    );

    await startTurn(commit, "r1");
    blockNext = true;
    await emit([callReq("c1", "read_file", { runId: "r1" })]);
    await emit([
      {
        data: { callId: "c1", outcome: "completed", output: "ok" },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.settled",
      },
      ...modelRunFacts("r2"),
    ]);
    slowWrite.resolve();
    await drain();

    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);
    expect(channel.state.threadStatus?.text).toBe("Read file");
  });

  it("keeps the latest refresh when an earlier queued refresh returns null while a write is in flight", async () => {
    const firstWrite = Promise.withResolvers<void>();
    let blockFirst = false;
    const { commit, drain, emit, sessionStatuses, typingStatuses } = createChannelHarness(
      [deferUntilPlan],
      {
        respond: (method) => {
          if (method === "assistant.threads.setStatus" && blockFirst) {
            blockFirst = false;
            return firstWrite.promise.then(() => Response.json({ ok: true })) as never;
          }
          return undefined;
        },
      },
    );

    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
      ...modelRunFacts("r1"),
    );
    blockFirst = true;
    await emit([callReq("c1", "read_file", { runId: "r1" })]);
    await vi.waitFor(() => expect(typingStatuses()).toEqual(["Thinking...", "Read file"]));
    await emit([callReq("c_hidden", "react", { callId: "c1" })]);
    await emit([callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput })]);
    firstWrite.resolve();
    await drain();

    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);
  });

  it("does not double-decorate transformed typing text across model, refresh, pause, and resume", async () => {
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const status = next(ctx);
          if (ctx.phase === "paused") return { session: null, text: "Waiting..." };
          return status.text === null ? status : { ...status, text: `custom:${status.text}` };
        },
      }),
    ]);

    await startTurn(commit, "r1");
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    await commit(callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput }));
    await commit({
      data: { awaiting: [{ interactionId: "i1" }], turnId: "t1" },
      type: "turn.paused",
    });
    await commit({
      data: { callId: "c1" },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.started",
    });
    await commit(...modelRunFacts("r2"));

    expect(typingStatuses()).toEqual([
      "custom:Thinking...",
      "custom:Read file",
      "Waiting...",
      "custom:Read file",
    ]);
    expect(sessionStatuses()).toEqual(["processing"]);
  });

  it("holds call.progress during an in-flight typed write and re-arms keepalive after a session-only write", async () => {
    vi.useFakeTimers();
    const slowTyping = Promise.withResolvers<void>();
    let blockTyping = false;
    const { channel, commit, drain, emit, sessionStatuses, typingStatuses } = createChannelHarness(
      [deferUntilPlan],
      {
        respond: (method) => {
          if (method === "assistant.threads.setStatus" && blockTyping) {
            blockTyping = false;
            return slowTyping.promise.then(() => Response.json({ ok: true })) as never;
          }
          return undefined;
        },
      },
    );

    await startTurn(commit, "r1");
    blockTyping = true;
    await emit([callReq("c1", "read_file", { runId: "r1" })]);
    await emit([
      {
        data: { callId: "c1", label: "Progress label", output: "" },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.progress",
      },
    ]);
    slowTyping.resolve();
    await drain();
    expect(typingStatuses()).toEqual(["Thinking...", "Read file"]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await drain();
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", "Read file"]);
    expect(sessionStatuses()).toEqual([]);

    await commit(callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput }));
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await drain();
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual(["Thinking...", "Read file", "Read file", "Read file"]);
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("keeps open session state on failed mid-turn active transition so turn.settled retries cleanup", async () => {
    let allowActive = false;
    let triggerMidTurnActive = false;
    const { channel, commit, sessionStatuses } = createChannelHarness(
      [
        defineSlackRenderer({
          status() {
            return { session: triggerMidTurnActive ? "active" : "processing", text: null };
          },
        }),
      ],
      {
        respond(method, body) {
          if (method === "agents.sessions.setStatus" && body.status === "active" && !allowActive) {
            return Response.json({ error: "ratelimited", ok: false });
          }
          return undefined;
        },
      },
    );

    await startTurn(commit, "r1");
    triggerMidTurnActive = true;
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(sessionStatuses()).toEqual(["processing", "active"]);
    expect(channel.state.agentSessionStatus?.status).toBe("processing");

    allowActive = true;
    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "active", "active"]);
  });

  it("clears an opened session on settle even if a renderer returns session null, and never sends stale keepalive session status", async () => {
    vi.useFakeTimers();
    let sessionValue: "processing" | "suspended" | "active" | null = "suspended";
    const { channel, commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx) {
          if (ctx.phase === "settled") return { session: null, text: null };
          return { session: sessionValue, text: "Working" };
        },
      }),
    ]);

    await startTurn(commit);
    expect(sessionStatuses()).toEqual([]);
    expect(typingStatuses()).toEqual(["Working"]);

    sessionValue = "processing";
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(sessionStatuses()).toEqual(["processing"]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    await drain();
    expect(sessionStatuses()).toEqual(["processing"]);

    sessionValue = null;
    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "active"]);
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("skips typing and keepalives when text is null", async () => {
    vi.useFakeTimers();
    const { channel, commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status: () => ({ session: "processing", text: null }),
      }),
    ]);

    await startTurn(commit);
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual([]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    await drain();
    expect(typingStatuses()).toEqual([]);
    stopStatusKeepalive(channel.state, { close: true });
  });

  it.each([
    {
      level: "error",
      name: "throws",
      renderer: defineSlackRenderer({
        status() {
          throw new Error("boom");
        },
      }),
    },
    {
      level: "warn",
      name: "returns an invalid shape",
      renderer: defineSlackRenderer({
        status: () => ({ session: "bogus", text: 123 }) as never,
      }),
    },
  ])("falls back to eve default when a status hook $name", async ({ level, renderer }) => {
    const { records } = captureLogRecords();
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([renderer]);
    await startTurn(commit);
    expect(typingStatuses()).toEqual(["Thinking..."]);
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(records.some((entry) => entry.level === level)).toBe(true);
  });

  it("clears a code-channel session opened via thread.startTyping before the turn even when status returns session null", async () => {
    const { channel, commit, sessionStatuses } = createChannelHarness(
      [defineSlackRenderer({ status: () => ({ session: null, text: null }) })],
      { codeChannel: true },
    );

    await channel.thread.startTyping("Thinking...");
    expect(sessionStatuses()).toEqual(["processing"]);
    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      {
        data: { deliveryId: "d1" },
        type: "delivery.admitted",
      } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    await commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(sessionStatuses()).toEqual(["processing", "active"]);
  });

  it("preserves defaultText and paused marker across keepalive and holds call.progress for pending hook labels", async () => {
    vi.useFakeTimers();
    const slowWrite = Promise.withResolvers<void>();
    let blockNext = false;
    const { channel, commit, drain, emit, typingStatuses } = createChannelHarness(
      [
        defineSlackRenderer({
          status(ctx, next) {
            const status = next(ctx);
            if (ctx.phase === "paused") return { session: null, text: "Waiting..." };
            return status.text === null ? status : { ...status, text: `custom:${status.text}` };
          },
        }),
      ],
      {
        respond: (method) => {
          if (method === "assistant.threads.setStatus" && blockNext) {
            blockNext = false;
            return slowWrite.promise.then(() => Response.json({ ok: true })) as never;
          }
          return undefined;
        },
      },
    );

    await startTurn(commit, "r1");
    await commit({
      data: { awaiting: [{ interactionId: "i1" }], turnId: "t1" },
      type: "turn.paused",
    });
    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await drain();
    expect(channel.state.threadStatus?.paused).toBe(true);
    expect(channel.state.threadStatus?.defaultText).toBe("Thinking...");

    await commit({
      data: { callId: "c1" },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.started",
    });
    expect(typingStatuses().at(-1)).toBe("custom:Thinking...");

    await vi.advanceTimersByTimeAsync(4_000);
    blockNext = true;
    await emit([callReq("c1", "read_file", { runId: "r1" })]);
    await emit([callReq("c2", "glob", { runId: "r1" })]);
    await emit([
      {
        data: { callId: "c2", label: "Progress label", output: "" },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.progress",
      },
    ]);
    slowWrite.resolve();
    await drain();
    expect(typingStatuses()).not.toContain("custom:Progress label");
    expect(typingStatuses().at(-1)).toBe("custom:Read file +1 more");
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("preserves raw defaultText on an in-flight committed refresh when a hook transforms output", async () => {
    const slowWrite = Promise.withResolvers<void>();
    let blockNext = false;
    const { channel, commit, drain, emit, sessionStatuses, typingStatuses } = createChannelHarness(
      [
        defineSlackRenderer({
          status(ctx, next) {
            const status = next(ctx);
            const hasPlanNow = hasPlan(ctx.view, ctx.turnId);
            return {
              session: hasPlanNow ? "processing" : null,
              text: status.text === null ? null : `${hasPlanNow ? "plan" : "pre"}:${status.text}`,
            };
          },
        }),
      ],
      {
        respond: (method) => {
          if (method === "assistant.threads.setStatus" && blockNext) {
            blockNext = false;
            return slowWrite.promise.then(() => Response.json({ ok: true })) as never;
          }
          return undefined;
        },
      },
    );

    await startTurn(commit, "r1");
    blockNext = true;
    await emit([callReq("c1", "read_file", { runId: "r1" })]);
    await emit([callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput })]);
    slowWrite.resolve();
    await drain();

    expect(sessionStatuses()).toEqual(["processing"]);
    expect(channel.state.threadStatus?.defaultText).toBe("Read file");
    expect(typingStatuses().at(-1)).toBe("plan:Read file");
  });

  it("retries failed processing on keepalive and stops refreshing when a hook suppresses session", async () => {
    vi.useFakeTimers();
    let failFirstProcessing = true;
    const retryHarness = createChannelHarness([], {
      respond(method, body) {
        if (
          method === "agents.sessions.setStatus" &&
          body.status === "processing" &&
          failFirstProcessing
        ) {
          failFirstProcessing = false;
          return Response.json({ error: "ratelimited", ok: false });
        }
        return undefined;
      },
    });
    await startTurn(retryHarness.commit, "r1");
    expect(retryHarness.sessionStatuses()).toEqual(["processing"]);
    expect(retryHarness.channel.state.agentSessionStatus?.status).toBe("failed");

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS);
    await retryHarness.drain();
    expect(retryHarness.sessionStatuses()).toEqual(["processing", "processing"]);
    expect(retryHarness.channel.state.agentSessionStatus?.status).toBe("processing");
    stopStatusKeepalive(retryHarness.channel.state, { close: true });

    let suppressSession = false;
    const suppressed = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const base = next(ctx);
          return suppressSession ? { ...base, session: null } : base;
        },
      }),
    ]);
    await startTurn(suppressed.commit, "r1");
    expect(suppressed.sessionStatuses()).toEqual(["processing"]);
    suppressSession = true;
    await suppressed.commit(callReq("c1", "read_file", { runId: "r1" }));
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await suppressed.drain();
    expect(suppressed.sessionStatuses()).toEqual(["processing"]);
    stopStatusKeepalive(suppressed.channel.state, { close: true });
  });

  it("retains raw defaultText while typing is suppressed so nested plan refresh restores the tool label", async () => {
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const base = next(ctx);
          if (ctx.phase !== "working") return base;
          return hasPlan(ctx.view, ctx.turnId) ? base : { session: null, text: null };
        },
      }),
    ]);

    await startTurn(commit, "r1");
    await commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(typingStatuses()).toEqual([]);
    expect(sessionStatuses()).toEqual([]);

    await commit(callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput }));
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual(["Read file"]);

    const cleared = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const base = next(ctx);
          if (ctx.phase !== "working") return base;
          if (hasPlan(ctx.view, ctx.turnId)) return base;
          return selectCalls(ctx.view, { name: "read_file", turnId: ctx.turnId }).length > 0
            ? { session: null, text: null }
            : { ...base, session: null };
        },
      }),
    ]);
    await startTurn(cleared.commit, "r1");
    await cleared.commit(callReq("c1", "read_file", { runId: "r1" }));
    expect(cleared.typingStatuses()).toEqual(["Thinking...", ""]);
    await cleared.commit(
      callReq("c_nested", "update_progress", { callId: "c1" }, { input: planInput }),
    );
    expect(cleared.typingStatuses()).toEqual(["Thinking...", "", "Read file"]);
  });

  it("preserves code-channel session updates and suppresses them when returned null", async () => {
    const seen: Array<{ readonly codeChannel: boolean; readonly text: string | null }> = [];
    const kept = createChannelHarness(
      [
        defineSlackRenderer({
          status(ctx, next) {
            const status = next(ctx);
            seen.push({ codeChannel: ctx.codeChannel, text: status.text });
            return ctx.codeChannel ? status : { ...status, session: null };
          },
        }),
      ],
      { codeChannel: true },
    );
    await startTurn(kept.commit);
    await kept.commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(kept.sessionStatuses()).toEqual(["processing", "active"]);
    expect(seen).toEqual([
      { codeChannel: true, text: null },
      { codeChannel: true, text: null },
    ]);

    const suppressed = createChannelHarness(
      [defineSlackRenderer({ status: () => ({ session: null, text: null }) })],
      { codeChannel: true },
    );
    await startTurn(suppressed.commit);
    await suppressed.commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(suppressed.sessionStatuses()).toEqual([]);
  });
});

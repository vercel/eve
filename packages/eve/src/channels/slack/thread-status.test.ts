import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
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
  hideStatus,
  restoreStatus,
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

describe("Slack renderer status hook", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function createChannelHarness(
    renderers: readonly SlackRenderer[],
    options: { readonly audience?: "private" | "public"; readonly codeChannel?: boolean } = {},
  ) {
    const apiEvents: Array<{
      readonly body: Record<string, unknown>;
      readonly method: string;
    }> = [];
    const waitUntilTasks: Promise<unknown>[] = [];
    const definition = slackChannel({
      api: {
        fetch: async (input, init) => {
          const url = String(input);
          const method = url.replace("https://slack.com/api/", "");
          const contentType = init?.headers ? new Headers(init.headers).get("content-type") : null;
          const body = init?.body
            ? (decodeSlackApiBody(init.body, contentType) as Record<string, unknown>)
            : {};
          apiEvents.push({ body, method });
          return Response.json({ ok: true, ts: `ts_${apiEvents.length}` });
        },
      },
      credentials: { botToken: "xoxb-test" },
      renderers,
    });
    const codeChannel = options.codeChannel === true;
    const { channel } = slackRenderingHarness(
      definition,
      {
        audience: options.audience ?? "private",
        channelId: "C01",
        ...(codeChannel && { codeChannel: true }),
        teamId: "T01",
        threadTs: codeChannel ? null : "1700000000.000001",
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
            line: { facts: SessionEvent[]; position: number },
            context: typeof adapterCtx,
          ) => void | Promise<void>)
        | undefined;
      await contextStorage.run(store, () =>
        committed?.({ facts, position: linePosition }, adapterCtx),
      );
      await drain();
    }

    const sessionStatuses = () =>
      apiEvents
        .filter((entry) => entry.method === "agents.sessions.setStatus")
        .map((entry) => entry.body.status);
    const typingStatuses = () =>
      apiEvents
        .filter((entry) => entry.method === "assistant.threads.setStatus")
        .map((entry) => entry.body.status);

    return { apiEvents, channel, commit, drain, sessionStatuses, typingStatuses };
  }

  const hasPlan = (view: Parameters<typeof selectCalls>[0], turnId: string) =>
    selectCalls(view, { name: "update_progress", turnId }).some((entry) => {
      const tasks = (entry.input as { readonly tasks?: readonly unknown[] } | undefined)?.tasks;
      return Array.isArray(tasks) && tasks.length > 0;
    });

  it("defers Agent Session status until a plan tool runs while keeping typing indicators and keepalive", async () => {
    vi.useFakeTimers();
    const { channel, commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const status = next(ctx);
          if (ctx.codeChannel || ctx.phase !== "working") return status;
          return hasPlan(ctx.view, ctx.turnId) ? status : { ...status, session: null };
        },
      }),
    ]);

    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
      {
        data: { owner: { turnId: "t1" }, runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.requested",
      },
      {
        data: { attempt: 0, modelId: "test-model", runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.started",
      },
    );
    expect(typingStatuses()).toEqual(["Thinking..."]);
    expect(sessionStatuses()).toEqual([]);

    await commit({
      data: {
        callId: "c1",
        capability: { kind: "tool", name: "read_file" },
        input: {},
        owner: { runId: "r1" },
      },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.requested",
    });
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
      {
        data: { owner: { turnId: "t1" }, runId: "r2" },
        scope: { runId: "r2", turnId: "t1" },
        type: "model.requested",
      },
      {
        data: { attempt: 0, modelId: "test-model", runId: "r2" },
        scope: { runId: "r2", turnId: "t1" },
        type: "model.started",
      },
      {
        data: {
          callId: "c2",
          capability: { kind: "tool", name: "update_progress" },
          input: { tasks: [{ status: "in_progress", title: "Inspecting logs" }] },
          owner: { runId: "r2" },
        },
        scope: { runId: "r2", turnId: "t1" },
        type: "call.requested",
      },
    );
    expect(sessionStatuses()).toEqual(["processing"]);

    await commit({
      data: { awaiting: [{ interactionId: "i2" }], turnId: "t1" },
      type: "turn.paused",
    });
    expect(sessionStatuses()).toEqual(["processing", "suspended"]);

    await commit({
      data: { callId: "c2" },
      scope: { runId: "r2", turnId: "t1" },
      type: "call.started",
    });
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing"]);

    await commit({
      data: { outcome: "completed", turnId: "t1" },
      type: "turn.settled",
    });
    expect(sessionStatuses()).toEqual(["processing", "suspended", "processing", "active"]);
    expect(typingStatuses().at(-1)).toBe("");
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("never calls agents.sessions.setStatus when a turn settles without entering a session", async () => {
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const status = next(ctx);
          return ctx.codeChannel ? status : { ...status, session: null };
        },
      }),
    ]);

    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
      {
        data: { owner: { turnId: "t1" }, runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.requested",
      },
      {
        data: { attempt: 0, modelId: "test-model", runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.started",
      },
    );
    await commit(
      {
        data: {
          callId: "c_sub",
          capability: { kind: "agent", name: "researcher" },
          input: {},
          owner: { runId: "r1" },
        },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.requested",
      },
      {
        data: {
          kind: "agent",
          name: "researcher",
          startedBy: { callId: "c_sub" },
          taskId: "task_1",
        },
        type: "task.started",
      },
      {
        data: { callId: "c_sub", taskId: "task_1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "call.started",
      },
    );
    await commit({
      data: { outcome: "completed", turnId: "t1" },
      type: "turn.settled",
    });

    expect(sessionStatuses()).toEqual([]);
    expect(typingStatuses()).toEqual(["Thinking...", "Researcher", "Researcher", ""]);
  });

  it("activates Agent Session status on committed nested calls and does not flash status after a reply", async () => {
    const { commit, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx, next) {
          const status = next(ctx);
          if (ctx.codeChannel || ctx.phase !== "working") return status;
          return hasPlan(ctx.view, ctx.turnId) ? status : { ...status, session: null };
        },
      }),
    ]);

    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
      {
        data: { owner: { turnId: "t1" }, runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.requested",
      },
      {
        data: { attempt: 0, modelId: "test-model", runId: "r1" },
        scope: { runId: "r1", turnId: "t1" },
        type: "model.started",
      },
    );
    await commit({
      data: {
        callId: "wf_1",
        capability: { kind: "tool", name: "workflow" },
        input: {},
        owner: { runId: "r1" },
      },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.requested",
    });
    expect(sessionStatuses()).toEqual([]);

    await commit({
      data: {
        callId: "c_nested",
        capability: { kind: "tool", name: "update_progress" },
        input: { tasks: [{ status: "in_progress", title: "Running workflow" }] },
        owner: { callId: "wf_1" },
      },
      scope: { runId: "r1", turnId: "t1" },
      type: "call.requested",
    });
    expect(sessionStatuses()).toEqual(["processing"]);

    const typingBeforeReply = typingStatuses().length;
    await commit({
      data: { kind: "text", partId: "p1", phase: "reply", runId: "r1", value: "All done." },
      scope: { runId: "r1", turnId: "t1" },
      type: "content.completed",
    });
    await commit({
      data: { outcome: "completed", runId: "r1", stopReason: "end-turn" },
      scope: { runId: "r1", turnId: "t1" },
      type: "model.settled",
    } as never);
    expect(typingStatuses()).toHaveLength(typingBeforeReply);

    await commit({
      data: { outcome: "completed", turnId: "t1" },
      type: "turn.settled",
    });
    expect(sessionStatuses()).toEqual(["processing", "active"]);
  });

  it("clears an opened session on settle even if a renderer returns session null, and skips typing when text is null", async () => {
    vi.useFakeTimers();
    let allowSession = true;
    const { channel, commit, drain, sessionStatuses, typingStatuses } = createChannelHarness([
      defineSlackRenderer({
        status(ctx) {
          if (ctx.phase === "settled") return { session: null, text: null };
          return {
            session: allowSession ? "processing" : null,
            text: allowSession ? null : "Working",
          };
        },
      }),
    ]);

    await commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    expect(sessionStatuses()).toEqual(["processing"]);
    expect(typingStatuses()).toEqual([]);

    await vi.advanceTimersByTimeAsync(STATUS_KEEPALIVE_INTERVAL_MS * 2);
    await drain();
    expect(typingStatuses()).toEqual([]);

    allowSession = false;
    await commit({
      data: { outcome: "completed", turnId: "t1" },
      type: "turn.settled",
    });
    expect(sessionStatuses()).toEqual(["processing", "active"]);
    stopStatusKeepalive(channel.state, { close: true });
  });

  it("falls back to eve's default status when a status hook throws or returns an invalid shape", async () => {
    const { records } = captureLogRecords();
    const throwing = createChannelHarness([
      defineSlackRenderer({
        status() {
          throw new Error("boom");
        },
      }),
    ]);
    await throwing.commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    expect(throwing.typingStatuses()).toEqual(["Thinking..."]);
    expect(throwing.sessionStatuses()).toEqual(["processing"]);

    const invalid = createChannelHarness([
      defineSlackRenderer({
        status: () => ({ session: "bogus", text: 123 }) as never,
      }),
    ]);
    await invalid.commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    expect(invalid.typingStatuses()).toEqual(["Thinking..."]);
    expect(invalid.sessionStatuses()).toEqual(["processing"]);
    expect(records.some((entry) => entry.level === "error")).toBe(true);
    expect(records.some((entry) => entry.level === "warn")).toBe(true);
  });

  it("lets a status hook suppress code-channel session updates or preserve them while opting out elsewhere", async () => {
    const seenCodeChannel: boolean[] = [];
    const seenDefaultTexts: Array<string | null> = [];
    const kept = createChannelHarness(
      [
        defineSlackRenderer({
          status(ctx, next) {
            const status = next(ctx);
            seenCodeChannel.push(ctx.codeChannel);
            seenDefaultTexts.push(status.text);
            return ctx.codeChannel ? status : { ...status, session: null };
          },
        }),
      ],
      { codeChannel: true },
    );

    await kept.commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    await kept.commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(seenCodeChannel).toEqual([true, true]);
    expect(seenDefaultTexts).toEqual([null, null]);
    expect(kept.sessionStatuses()).toEqual(["processing", "active"]);

    const suppressed = createChannelHarness(
      [
        defineSlackRenderer({
          status() {
            return { session: null, text: null };
          },
        }),
      ],
      { codeChannel: true },
    );
    await suppressed.commit(
      { data: { runtime: { name: "test" } }, type: "session.started" } as never,
      { data: { deliveryId: "d1" }, type: "delivery.admitted" } as never,
      { data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" }, type: "turn.started" },
    );
    await suppressed.commit({ data: { outcome: "completed", turnId: "t1" }, type: "turn.settled" });
    expect(suppressed.sessionStatuses()).toEqual([]);
  });
});

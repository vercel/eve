import { afterEach, describe, expect, it, vi } from "vitest";

import {
  callAdapterEventHandler,
  createAdapterEventDispatcher,
  seedChannelState,
} from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";

import { postCompletedSlackReply } from "./reply-delivery.js";
import { defineSlackRenderer, type SlackRenderer } from "./renderers.js";
import { slackChannel } from "./slackChannel.js";
import {
  STREAM_FLUSH_INTERVAL_MS,
  STREAM_MAX_LIFETIME_MS,
  type SlackStreamingOption,
} from "./stream.js";
import type { SlackChannelState } from "./types.js";

const turnId = "t1";
const runId = "r1";
const scope = { runId, turnId };

interface RecordedSlackCall {
  readonly body: Record<string, unknown>;
  readonly method: string;
}

async function createStreamHarness(
  options: {
    readonly onApi?: (
      method: string,
      body: Record<string, unknown>,
    ) => Response | undefined | Promise<Response | undefined>;
    readonly renderers?: readonly SlackRenderer[];
    readonly state?: Partial<SlackChannelState>;
    readonly streaming?: SlackStreamingOption;
  } = {},
) {
  const calls: RecordedSlackCall[] = [];
  const uploadedBytes: string[] = [];
  const channelDef = slackChannel({
    api: {
      async fetch(url, init) {
        const href = String(url);
        if (href.startsWith("https://files.slack.com/upload/")) {
          const text =
            init?.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : typeof init?.body === "string"
                ? init.body
                : "";
          uploadedBytes.push(text);
          return new Response("ok", { status: 200 });
        }
        const method = href.split("/").at(-1)!;
        const body = decodeSlackApiBody(
          init?.body,
          new Headers(init?.headers).get("content-type"),
        ) as Record<string, unknown>;
        if (method === "chat.getPermalink") {
          return Response.json({ ok: true });
        }
        calls.push({ body, method });
        const custom = await options.onApi?.(method, body);
        if (custom !== undefined) return custom;
        const ts = typeof body.ts === "string" ? body.ts : `stream_ts_${calls.length}`;
        if (method === "files.getUploadURLExternal") {
          return Response.json({
            file_id: `F_${calls.length}`,
            ok: true,
            upload_url: "https://files.slack.com/upload/v1/test",
          });
        }
        if (method === "files.completeUploadExternal") {
          return Response.json({ files: [{ id: "F_1" }], ok: true });
        }
        return Response.json({
          channel: body.channel ?? "C01",
          message: { thread_ts: body.thread_ts, ts },
          ok: true,
          ts,
        });
      },
    },
    credentials: { botToken: "xoxb-test" },
    renderers: options.renderers,
    streaming: options.streaming ?? true,
  });

  if (!isCompiledChannel(channelDef)) throw new Error("Expected compiled Slack channel");
  const baseAdapter = channelDef.adapter;
  const store = new ContextContainer();
  store.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "s1",
    turn: { id: turnId, sequence: 0 },
  });

  let liveState: Record<string, unknown> = seedChannelState(baseAdapter.state, {
    audience: "private",
    channelId: "C01",
    teamId: "T01",
    threadTs: "1700000000.000001",
    triggeringUserId: "U_ALICE",
    ...options.state,
  });

  const tables = emptySessionView();
  let position = 0;

  function buildDispatcher() {
    return createAdapterEventDispatcher({
      adapter: baseAdapter,
      async invoke(event, meta) {
        const adapter = { ...baseAdapter, state: liveState };
        const ctx = {
          ...buildAdapterContext(adapter, store),
          position: meta.position,
          scope: meta.scope,
          view: meta.view,
          waitUntil: meta.waitUntil,
        };
        await contextStorage.run(store, () => callAdapterEventHandler(adapter, event, ctx));
        liveState = ctx.state;
      },
      onClose: () => baseAdapter.close?.(liveState),
    });
  }

  let dispatcher = buildDispatcher();

  async function commit(...facts: SessionEvent[]): Promise<void> {
    foldLine(tables, { at: `2026-12-17T00:00:${String(10 + position)}.000Z`, facts }, position, {
      retention: "operational",
    });
    const linePosition = position;
    position += 1;
    await dispatcher.deliver(
      facts.map((event, index) => ({
        event,
        position: { index, line: linePosition },
        progress: false,
        view: tables,
      })),
    );
  }

  async function delta(
    partId: string,
    text: string,
    kind?: "text" | "reasoning",
    eventRunId = runId,
  ): Promise<void> {
    const event: SessionEvent = {
      data: { delta: text, ...(kind !== undefined && { kind }), partId },
      ...(kind !== undefined && { scope: { runId: eventRunId, turnId } }),
      type: "content.delta",
    };
    await dispatcher.deliver([
      {
        event,
        position: { index: 0, line: position },
        progress: true,
        view: tables,
      },
    ]);
  }

  async function rehydrate(): Promise<void> {
    await dispatcher.settle();
    dispatcher.close();
    liveState = JSON.parse(JSON.stringify(liveState)) as Record<string, unknown>;
    dispatcher = buildDispatcher();
  }

  await commit(
    { data: {}, type: "session.started" },
    { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
  );
  await commit(
    { data: { cause: { deliveryId: "d_0" }, follows: null, turnId }, type: "turn.started" },
    { data: { owner: { turnId }, runId }, scope, type: "model.requested" },
  );
  await dispatcher.settle();

  return {
    calls,
    close: () => dispatcher.close(),
    commit,
    delta,
    ofMethod: (method: string) => calls.filter((entry) => entry.method === method),
    rehydrate,
    settle: () => dispatcher.settle(),
    state: () => liveState as Partial<SlackChannelState>,
    uploadedBytes,
  };
}

const taskRequested = (callId: string, name = "researcher"): SessionEvent => ({
  data: {
    callId,
    capability: { kind: "agent", name },
    input: {},
    owner: { runId },
  },
  scope,
  type: "call.requested",
});

const taskStarted = (callId: string, taskId: string, name = "researcher"): SessionEvent[] => [
  { data: { kind: "agent", name, startedBy: { callId }, taskId }, type: "task.started" },
  { data: { callId, taskId }, scope, type: "call.started" },
];

describe("Slack native streaming", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens lazily, streams plan/task_update chunks and reply text in one unified message, and sends details once", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: true });
    expect(h.ofMethod("chat.startStream")).toEqual([]);

    await h.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await h.commit(taskRequested("c_2", "coder"), ...taskStarted("c_2", "t_2", "coder"));

    expect(h.ofMethod("chat.startStream")).toHaveLength(1);
    expect(h.ofMethod("chat.startStream")[0]?.body).toMatchObject({
      channel: "C01",
      recipient_team_id: "T01",
      recipient_user_id: "U_ALICE",
      task_display_mode: "plan",
      thread_ts: "1700000000.000001",
    });

    await h.commit({
      data: {
        interactionId: "ask_1",
        request: { kind: "question", prompt: "Which region?" },
        subject: { taskId: "t_1" },
      },
      type: "interaction.opened",
    });
    await h.commit(
      {
        data: { callId: "c_2", outcome: "completed", output: "Patched bug." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_2" }, type: "task.ended" },
    );
    await h.commit({
      data: { interactionId: "ask_1", outcome: "accepted" },
      type: "interaction.settled",
    });
    await h.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Found 3 docs." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );

    const taskUpdatesForC1 = h.calls
      .filter(
        (entry) => entry.method === "chat.startStream" || entry.method === "chat.appendStream",
      )
      .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? [])
      .filter((chunk) => chunk.type === "task_update" && chunk.id === "c_1");
    expect(taskUpdatesForC1.filter((chunk) => chunk.details !== undefined)).toHaveLength(1);

    await h.delta("p_reply", "Here is ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await h.settle();
    await h.delta("p_reply", "the summary.");

    await h.commit({
      data: {
        kind: "text",
        partId: "p_reply",
        phase: "reply",
        runId,
        value: "Here is the summary.",
      },
      scope,
      type: "content.completed",
    });
    await h.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(
      h.ofMethod("chat.postMessage").filter((entry) => entry.body.markdown_text !== undefined),
    ).toEqual([]);
    expect(h.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(h.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { title: "Finished 2 tasks in 5s", type: "plan_update" },
      { text: "the summary.", type: "markdown_text" },
    ]);
    expect(h.ofMethod("agents.sessions.setStatus").map((c) => c.body.status)).toEqual([
      "processing",
      "active",
    ]);
    h.close();
  });

  it("handles sequential task card batches and interim task_wait replies without silencing later cards or the final answer", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: true });

    await h.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await h.commit({
      data: {
        kind: "text",
        partId: "p_interim",
        phase: "reply",
        runId,
        value: "Still working on it...",
      },
      scope,
      type: "content.completed",
    });
    expect(h.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(h.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("processing");
    expect(h.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "Still working on it...", type: "markdown_text" },
    ]);

    await h.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "First done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    await h.commit(taskRequested("c_2", "coder"), ...taskStarted("c_2", "t_2", "coder"));
    await h.commit(
      {
        data: { callId: "c_2", outcome: "completed", output: "Second done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_2" }, type: "task.ended" },
    );
    await h.commit({
      data: { kind: "text", partId: "p_final", phase: "reply", runId, value: "Final answer." },
      scope,
      type: "content.completed",
    });
    await h.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    const allStreamText = h.calls
      .filter((entry) => entry.method.endsWith("Stream"))
      .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? [])
      .filter((chunk) => chunk.type === "markdown_text")
      .map((chunk) => chunk.text);
    const postedText = h.ofMethod("chat.postMessage").map((entry) => entry.body.markdown_text);
    expect([...allStreamText, ...postedText].filter(Boolean)).toEqual([
      "Still working on it...",
      "Final answer.",
    ]);
    expect(
      h.calls
        .filter((entry) => entry.method.endsWith("Stream"))
        .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? [])
        .some((chunk) => chunk.type === "task_update" && chunk.id === "c_2"),
    ).toBe(true);
    h.close();
  });

  it("reconciles complete reply text when an intermediate chat.appendStream fails and preserves durable prefix across rehydration", async () => {
    vi.useFakeTimers();
    let appendCount = 0;
    const failed = await createStreamHarness({
      onApi(method) {
        if (method !== "chat.appendStream") return undefined;
        appendCount += 1;
        if (appendCount === 1) return Response.json({ error: "internal_error", ok: false });
        return undefined;
      },
      streaming: true,
    });

    await failed.delta("p_reply", "Alpha", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await failed.settle();
    await failed.delta("p_reply", " Beta");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await failed.settle();
    await failed.delta("p_reply", " Gamma");
    await failed.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "Alpha Beta Gamma" },
      scope,
      type: "content.completed",
    });
    await failed.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(failed.ofMethod("chat.update")).toHaveLength(1);
    expect(failed.ofMethod("chat.update")[0]?.body.text).toBe("Alpha Beta Gamma");
    failed.close();

    const rehydrated = await createStreamHarness({ streaming: true });
    await rehydrated.delta("p_reply", "Hello", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await rehydrated.rehydrate();
    await rehydrated.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "Hello world" },
      scope,
      type: "content.completed",
    });
    await rehydrated.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(rehydrated.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(rehydrated.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: " world", type: "markdown_text" },
    ]);
    rehydrated.close();
  });

  it("protects content.completed reply renderers by default and avoids duplicate prefixes when streaming.text is opted in", async () => {
    vi.useFakeTimers();
    const redacted = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, _ctx, next) {
              if (event.data.phase === "reply" && event.data.kind === "text") {
                await next({ ...event, data: { ...event.data, value: "[redacted]" } });
                return;
              }
              await next();
            },
          },
        }),
      ],
      streaming: true,
    });

    await redacted.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await redacted.delta("p_reply", "private secret", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 2);
    await redacted.settle();
    const leaked = redacted.calls.some((entry) => JSON.stringify(entry.body).includes("private"));
    expect(leaked).toBe(false);

    await redacted.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    await redacted.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "private secret" },
      scope,
      type: "content.completed",
    });
    expect(redacted.ofMethod("chat.stopStream")[0]?.body.chunks).toContainEqual({
      text: "[redacted]",
      type: "markdown_text",
    });
    redacted.close();

    const optedIn = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                await postCompletedSlackReply(ctx.channel, event.data.value);
              }
            },
          },
        }),
      ],
      streaming: { text: true },
    });

    await optedIn.delta("p_reply", "alpha ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await optedIn.settle();
    await optedIn.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "alpha bravo" },
      scope,
      type: "content.completed",
    });
    expect(optedIn.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(optedIn.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "bravo", type: "markdown_text" },
    ]);
    optedIn.close();
  });

  it("stops the stream with suspended on scoped turn.paused without reopening in committed, and cancels pending timers or in-flight starts on turn.settled", async () => {
    vi.useFakeTimers();

    const paused = await createStreamHarness({ streaming: true });
    await paused.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await paused.commit(
      {
        data: {
          interactionId: "ask_1",
          request: { kind: "question", prompt: "Which region?" },
          subject: { taskId: "t_1" },
        },
        type: "interaction.opened",
      },
      {
        data: { awaiting: [{ interactionId: "ask_1" }], turnId },
        scope: { turnId },
        type: "turn.paused",
      },
    );
    expect(paused.ofMethod("chat.startStream")).toHaveLength(1);
    expect(paused.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(paused.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("suspended");
    expect(paused.state().agentSessionStatus?.status).toBe("suspended");
    expect(paused.state().activeStream).toEqual({
      kind: "fallback",
      reason: "paused",
      turnId,
    });
    paused.close();

    const pendingTimerFailed = await createStreamHarness({ streaming: true });
    await pendingTimerFailed.delta("p_reply", "Early tokens", "text");
    await pendingTimerFailed.commit({
      data: {
        error: { code: "model_error", message: "boom" },
        outcome: "failed",
        turnId,
      },
      type: "turn.settled",
    });
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    await pendingTimerFailed.settle();
    expect(pendingTimerFailed.ofMethod("chat.startStream")).toEqual([]);
    pendingTimerFailed.close();

    const releaseStart = Promise.withResolvers<void>();
    const inFlight = await createStreamHarness({
      async onApi(method) {
        if (method === "chat.startStream") {
          await releaseStart.promise;
        }
        return undefined;
      },
      streaming: true,
    });
    await inFlight.delta("p_reply", "In flight", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    const settling = inFlight.commit({
      data: { outcome: "cancelled", turnId },
      type: "turn.settled",
    });
    releaseStart.resolve();
    await settling;
    await inFlight.settle();
    expect(inFlight.ofMethod("chat.startStream")).toHaveLength(1);
    expect(inFlight.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(inFlight.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("active");
    expect(inFlight.state().agentSessionStatus).toBeNull();
    inFlight.close();
  });

  it("proactively closes idle streams at 9 minutes, uploads exact snippet bytes past 12k, and handles fallback delete vs text-only streams", async () => {
    vi.useFakeTimers();

    const idleTimeout = await createStreamHarness({ streaming: true });
    await idleTimeout.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(idleTimeout.ofMethod("chat.startStream")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(STREAM_MAX_LIFETIME_MS);
    await idleTimeout.settle();
    expect(idleTimeout.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(idleTimeout.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("processing");
    await idleTimeout.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    expect(idleTimeout.ofMethod("chat.postMessage")).toHaveLength(1);
    idleTimeout.close();

    const longReply = `${"a".repeat(6_000)}${"b".repeat(6_500)}`;
    const overflow = await createStreamHarness({ streaming: true });
    await overflow.delta("p_reply", longReply.slice(0, 200), "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await overflow.settle();
    await overflow.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: longReply },
      scope,
      type: "content.completed",
    });
    expect(overflow.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(overflow.ofMethod("files.completeUploadExternal")).toHaveLength(1);
    expect(overflow.uploadedBytes).toEqual([longReply]);
    overflow.close();

    let deleteFallback = false;
    const unsupportedDelete = await createStreamHarness({
      onApi(method) {
        if (method === "chat.startStream") {
          return Response.json({ error: "channel_type_not_supported", ok: false });
        }
        return undefined;
      },
      renderers: [
        defineSlackRenderer({
          taskCard(card, next) {
            return deleteFallback ? { action: "delete" } : next(card);
          },
        }),
      ],
      streaming: true,
    });
    await unsupportedDelete.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(unsupportedDelete.ofMethod("chat.postMessage")).toHaveLength(1);
    deleteFallback = true;
    await unsupportedDelete.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(unsupportedDelete.ofMethod("chat.delete")).toHaveLength(1);
    unsupportedDelete.close();

    const textOnlyStream = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          taskCard() {
            return { action: "delete" };
          },
        }),
      ],
      streaming: true,
    });
    await textOnlyStream.delta("p_reply", "Streaming answer...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await textOnlyStream.settle();
    await textOnlyStream.commit({
      data: {
        callId: "c_tool",
        capability: { kind: "tool", name: "lookup" },
        input: {},
        owner: { runId },
      },
      scope,
      type: "call.requested",
    });
    expect(textOnlyStream.ofMethod("chat.stopStream")).toEqual([]);
    expect(textOnlyStream.ofMethod("chat.delete")).toEqual([]);
    textOnlyStream.close();
  });

  it("supports timeline mode, DMs without recipient ids, top-level code channels, stopped_by_user, quietStatus, and timer cleanup on close", async () => {
    vi.useFakeTimers();

    const timeline = await createStreamHarness({ streaming: { taskDisplayMode: "timeline" } });
    await timeline.delta("p_narr", "Checking logs...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await timeline.settle();
    await timeline.commit({
      data: {
        kind: "text",
        partId: "p_narr",
        phase: "narration",
        runId,
        value: "Checking logs...",
      },
      scope,
      type: "content.completed",
    });
    await timeline.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await timeline.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Clean." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    await timeline.delta("p_reply", "All clear.", "text");
    await timeline.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "All clear." },
      scope,
      type: "content.completed",
    });
    expect(timeline.ofMethod("chat.startStream")[0]?.body.task_display_mode).toBe("timeline");
    const chunks = timeline.calls
      .filter((entry) => entry.method.endsWith("Stream"))
      .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? []);
    expect(chunks.some((chunk) => chunk.type === "plan_update")).toBe(false);
    expect(chunks.filter((chunk) => chunk.type === "markdown_text")).toEqual([
      { text: "Checking logs...", type: "markdown_text" },
      { text: "\n\nAll clear.", type: "markdown_text" },
    ]);
    timeline.close();

    const dm = await createStreamHarness({
      state: { channelId: "D01", spaceType: "direct", teamId: null, triggeringUserId: null },
      streaming: true,
    });
    await dm.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(dm.ofMethod("chat.startStream")).toHaveLength(1);
    expect(dm.ofMethod("chat.startStream")[0]?.body.recipient_user_id).toBeUndefined();
    dm.close();

    const codeChannel = await createStreamHarness({
      state: { channelId: "C_CODE", codeChannel: true, replyThreadTs: null, threadTs: null },
      streaming: true,
    });
    await codeChannel.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(codeChannel.ofMethod("chat.startStream")).toHaveLength(1);
    expect(codeChannel.ofMethod("chat.startStream")[0]?.body.thread_ts).toBeUndefined();
    codeChannel.close();

    const stopped = await createStreamHarness({
      onApi(method) {
        return method === "chat.appendStream"
          ? Response.json({ error: "stopped_by_user", ok: false })
          : undefined;
      },
      streaming: true,
    });
    await stopped.delta("p_reply", "Partial ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopped.settle();
    await stopped.delta("p_reply", "more.");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopped.settle();
    await stopped.commit({
      data: {
        interrupted: true,
        kind: "text",
        partId: "p_reply",
        phase: "reply",
        runId,
        value: "Partial more.",
      },
      scope,
      type: "content.completed",
    });
    expect(stopped.ofMethod("chat.postMessage")).toEqual([]);
    stopped.close();

    const closedEarly = await createStreamHarness({ streaming: true });
    await closedEarly.delta("p_reply", "Buffered delta", "text");
    closedEarly.close();
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    expect(closedEarly.ofMethod("chat.startStream")).toEqual([]);
  });

  it("isolates late background tasks from newer turn streams, preserves fallback card ts across pause, and skips redundant legacy status clears", async () => {
    vi.useFakeTimers();

    const crossTurn = await createStreamHarness({ streaming: true });
    await crossTurn.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await crossTurn.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });
    expect(crossTurn.ofMethod("assistant.threads.setStatus")).toEqual([]);

    await crossTurn.rehydrate();
    const turn2 = "t2";
    const run2 = "r2";
    const scope2 = { runId: run2, turnId: turn2 };
    await crossTurn.commit(
      { data: { deliveryId: "d_2" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_2" }, follows: null, turnId: turn2 },
        type: "turn.started",
      },
      { data: { owner: { turnId: turn2 }, runId: run2 }, scope: scope2, type: "model.requested" },
      {
        data: {
          callId: "c_2",
          capability: { kind: "agent", name: "coder" },
          input: {},
          owner: { runId: run2 },
        },
        scope: scope2,
        type: "call.requested",
      },
      {
        data: { kind: "agent", name: "coder", startedBy: { callId: "c_2" }, taskId: "t_2" },
        type: "task.started",
      },
      { data: { callId: "c_2", taskId: "t_2" }, scope: scope2, type: "call.started" },
    );
    const turn2Stream = crossTurn.state().activeStream;
    expect(turn2Stream?.kind).toBe("open");
    expect(turn2Stream?.turnId).toBe(turn2);

    await crossTurn.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Late done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    expect(crossTurn.state().activeStream).toEqual(turn2Stream);
    expect(crossTurn.ofMethod("chat.postMessage")).toHaveLength(1);
    crossTurn.close();

    const pausedFallback = await createStreamHarness({
      onApi(method) {
        if (method === "chat.startStream") {
          return Response.json({ error: "channel_type_not_supported", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await pausedFallback.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    const ordinaryTs = pausedFallback.state().taskCards?.[turnId]?.ts;
    expect(ordinaryTs).toBeTruthy();
    await pausedFallback.commit(
      {
        data: {
          interactionId: "ask_1",
          request: { kind: "question", prompt: "Proceed?" },
          subject: { taskId: "t_1" },
        },
        type: "interaction.opened",
      },
      {
        data: { awaiting: [{ interactionId: "ask_1" }], turnId },
        scope: { turnId },
        type: "turn.paused",
      },
    );
    expect(pausedFallback.state().taskCards?.[turnId]?.ts).toBe(ordinaryTs);
    await pausedFallback.commit(
      { data: { interactionId: "ask_1", outcome: "accepted" }, type: "interaction.settled" },
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(pausedFallback.ofMethod("chat.postMessage")).toHaveLength(2);
    const taskCardUpdates = pausedFallback
      .ofMethod("chat.update")
      .filter((entry) => entry.body.ts === ordinaryTs);
    expect(taskCardUpdates.length).toBeGreaterThanOrEqual(2);
    expect(taskCardUpdates.at(-1)?.body.text).toContain("Finished");
    pausedFallback.close();
  });

  it("keeps stopped_by_user absorbing, runs failed reconciliation once, coordinates postCompletedSlackReply timing, restores rehydrated 9m timer, and preserves failed stream delete ts", async () => {
    vi.useFakeTimers();

    const stopAfterAppendError = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream") {
          return Response.json({ error: "internal_error", ok: false });
        }
        if (method === "chat.stopStream") {
          return Response.json({ error: "stopped_by_user", ok: false });
        }
        return undefined;
      },
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                await postCompletedSlackReply(ctx.channel, event.data.value);
              }
            },
          },
        }),
      ],
      streaming: { text: true },
    });
    await stopAfterAppendError.delta("p_reply", "First ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopAfterAppendError.settle();
    await stopAfterAppendError.delta("p_reply", "Second");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopAfterAppendError.settle();
    await stopAfterAppendError.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "First Second" },
      scope,
      type: "content.completed",
    });
    expect(stopAfterAppendError.ofMethod("chat.update")).toEqual([]);
    expect(stopAfterAppendError.ofMethod("chat.postMessage")).toEqual([]);
    stopAfterAppendError.close();

    const failedUpdateOnce = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream") {
          return Response.json({ error: "internal_error", ok: false });
        }
        if (method === "chat.update") {
          return Response.json({ error: "cant_update_message", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await failedUpdateOnce.delta("p_reply", "Part 1 ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await failedUpdateOnce.settle();
    await failedUpdateOnce.delta("p_reply", "Part 2");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await failedUpdateOnce.settle();
    await failedUpdateOnce.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "Part 1 Part 2" },
      scope,
      type: "content.completed",
    });
    expect(failedUpdateOnce.ofMethod("chat.update")).toHaveLength(1);
    expect(failedUpdateOnce.ofMethod("chat.postMessage")).toHaveLength(1);
    failedUpdateOnce.close();

    const customEarly = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                await postCompletedSlackReply(ctx.channel, event.data.value);
              }
            },
          },
        }),
      ],
      streaming: { text: true },
    });
    await customEarly.delta("p_reply", "alpha ", "text");
    await customEarly.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "alpha bravo" },
      scope,
      type: "content.completed",
    });
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    await customEarly.settle();
    expect(customEarly.ofMethod("chat.startStream")).toEqual([]);
    expect(customEarly.ofMethod("chat.postMessage")).toHaveLength(1);
    customEarly.close();

    const customAfterTasks = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                await postCompletedSlackReply(ctx.channel, event.data.value);
              }
            },
          },
        }),
      ],
      streaming: true,
    });
    await customAfterTasks.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await customAfterTasks.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    await customAfterTasks.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "Canonical reply" },
      scope,
      type: "content.completed",
    });
    await customAfterTasks.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });
    expect(customAfterTasks.ofMethod("chat.startStream")).toHaveLength(1);
    expect(customAfterTasks.ofMethod("chat.stopStream")).toHaveLength(1);
    customAfterTasks.close();

    const rehydratedTimer = await createStreamHarness({ streaming: true });
    await rehydratedTimer.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await vi.advanceTimersByTimeAsync(1_000);
    await rehydratedTimer.rehydrate();
    await rehydratedTimer.commit({
      data: { attempt: 1, modelId: "test-model", runId },
      scope,
      type: "model.started",
    });
    await vi.advanceTimersByTimeAsync(STREAM_MAX_LIFETIME_MS);
    await rehydratedTimer.settle();
    expect(rehydratedTimer.ofMethod("chat.stopStream")).toHaveLength(1);
    rehydratedTimer.close();

    vi.useRealTimers();
    let withdrawNow = false;
    let streamDeleteCalls = 0;
    const failedStreamDelete = await createStreamHarness({
      onApi(method) {
        if (method === "chat.delete") {
          streamDeleteCalls += 1;
          return new Response(JSON.stringify({ error: "ratelimited", ok: false }), {
            headers: { "content-type": "application/json", "retry-after": "60" },
            status: 429,
          });
        }
        return undefined;
      },
      renderers: [
        defineSlackRenderer({
          taskCard(card, next) {
            return withdrawNow ? { action: "delete" } : next(card);
          },
        }),
      ],
      streaming: true,
    });
    await failedStreamDelete.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    const activeBeforeDelete = failedStreamDelete.state().activeStream;
    const streamTs = activeBeforeDelete?.kind === "open" ? activeBeforeDelete.ts : undefined;
    expect(streamTs).toBeTruthy();
    withdrawNow = true;
    await failedStreamDelete.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(streamDeleteCalls).toBe(1);
    expect(failedStreamDelete.state().taskCards?.[turnId]?.ts).toBe(streamTs);
    failedStreamDelete.close();

    const stoppedWithOpenTask = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream") {
          return Response.json({ error: "stopped_by_user", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await stoppedWithOpenTask.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await stoppedWithOpenTask.commit(
      taskRequested("c_2", "coder"),
      ...taskStarted("c_2", "t_2", "coder"),
    );
    await stoppedWithOpenTask.commit({
      data: { outcome: "completed", turnId },
      type: "turn.settled",
    });
    expect(stoppedWithOpenTask.ofMethod("chat.postMessage")).toEqual([]);
    await stoppedWithOpenTask.rehydrate();
    await stoppedWithOpenTask.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "late" },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    expect(stoppedWithOpenTask.ofMethod("chat.postMessage")).toEqual([]);
    stoppedWithOpenTask.close();
  });
});

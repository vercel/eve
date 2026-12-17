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

const taskRequested = (callId: string, name = "researcher", eventScope = scope): SessionEvent => ({
  data: {
    callId,
    capability: { kind: "agent", name },
    input: {},
    owner: { runId: eventScope.runId },
  },
  scope: eventScope,
  type: "call.requested",
});

const taskStarted = (
  callId: string,
  taskId: string,
  name = "researcher",
  eventScope = scope,
): SessionEvent[] => [
  { data: { kind: "agent", name, startedBy: { callId }, taskId }, type: "task.started" },
  { data: { callId, taskId }, scope: eventScope, type: "call.started" },
];

const taskSettled = (
  callId: string,
  taskId: string,
  output = "ok",
  eventScope = scope,
): SessionEvent[] => [
  { data: { callId, outcome: "completed", output }, scope: eventScope, type: "call.settled" },
  { data: { outcome: "completed", taskId }, type: "task.ended" },
];

const replyCompleted = (
  partId: string,
  value: string,
  phase: "reply" | "narration" = "reply",
  extra?: { readonly interrupted?: true },
): SessionEvent => ({
  data: { ...extra, kind: "text", partId, phase, runId, value },
  scope,
  type: "content.completed",
});

const turnSettled = (
  outcome: "completed" | "cancelled" | "failed" = "completed",
  id = turnId,
): SessionEvent =>
  outcome === "failed"
    ? {
        data: { error: { code: "model_error", message: "boom" }, outcome: "failed", turnId: id },
        type: "turn.settled",
      }
    : { data: { outcome, turnId: id }, type: "turn.settled" };

const customReplyRenderer = (): SlackRenderer =>
  defineSlackRenderer({
    events: {
      async "content.completed"(event, ctx) {
        if (event.data.phase === "reply" && typeof event.data.value === "string") {
          await postCompletedSlackReply(ctx.channel, event.data.value);
        }
      },
    },
  });

const conditionalDeleteRenderer = (shouldDelete: () => boolean): SlackRenderer =>
  defineSlackRenderer({
    taskCard(card, next) {
      return shouldDelete() ? { action: "delete" } : next(card);
    },
  });

const rateLimitResponse = (seconds: number): Response =>
  new Response(JSON.stringify({ error: "ratelimited", ok: false }), {
    headers: { "content-type": "application/json", "retry-after": String(seconds) },
    status: 429,
  });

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
        if (method === "chat.getPermalink") return Response.json({ ok: true });
        if (
          method === "chat.update" &&
          body.markdown_text !== undefined &&
          (body.text !== undefined || body.blocks !== undefined)
        ) {
          return Response.json({ error: "markdown_text_conflict", ok: false });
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

  const buildDispatcher = () =>
    createAdapterEventDispatcher({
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

  let dispatcher = buildDispatcher();

  async function commit(...facts: SessionEvent[]): Promise<void> {
    const linePosition = position;
    position += 1;
    foldLine(
      tables,
      { at: `2026-12-17T00:00:${String(10 + linePosition)}.000Z`, facts },
      linePosition,
      {
        retention: "operational",
      },
    );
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
    await dispatcher.deliver([
      {
        event: {
          data: { delta: text, ...(kind !== undefined && { kind }), partId },
          ...(kind !== undefined && { scope: { runId: eventRunId, turnId } }),
          type: "content.delta",
        },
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

  const streamChunks = () =>
    calls
      .filter((entry) => entry.method.endsWith("Stream"))
      .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? []);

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
    streamChunks,
    uploadedBytes,
  };
}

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
    await h.commit(...taskSettled("c_2", "t_2", "Patched bug."));
    await h.commit({
      data: { interactionId: "ask_1", outcome: "accepted" },
      type: "interaction.settled",
    });
    await h.commit(...taskSettled("c_1", "t_1", "Found 3 docs."));

    const taskUpdatesForC1 = h
      .streamChunks()
      .filter((chunk) => chunk.type === "task_update" && chunk.id === "c_1");
    expect(taskUpdatesForC1.filter((chunk) => chunk.details !== undefined)).toHaveLength(1);

    await h.delta("p_reply", "Here is ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await h.settle();
    await h.delta("p_reply", "the summary.");
    await h.commit(replyCompleted("p_reply", "Here is the summary."));
    await h.commit(turnSettled());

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

  it("handles sequential task batches and interim replies without silencing later cards or the final answer", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: true });

    await h.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await h.commit(replyCompleted("p_interim", "Still working on it..."));
    expect(h.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(h.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("processing");

    await h.commit(...taskSettled("c_1", "t_1", "First done."));
    await h.commit(taskRequested("c_2", "coder"), ...taskStarted("c_2", "t_2", "coder"));
    await h.commit(...taskSettled("c_2", "t_2", "Second done."));
    await h.commit(replyCompleted("p_final", "Final answer."));
    await h.commit(turnSettled());

    const deliveredText = [
      ...h
        .streamChunks()
        .filter((chunk) => chunk.type === "markdown_text")
        .map((chunk) => chunk.text),
      ...h.ofMethod("chat.postMessage").map((entry) => entry.body.markdown_text),
    ].filter(Boolean);
    expect(deliveredText).toEqual(["Still working on it...", "Final answer."]);
    expect(
      h.streamChunks().some((chunk) => chunk.type === "task_update" && chunk.id === "c_2"),
    ).toBe(true);
    h.close();
  });

  it("reconciles failed appends, preserves durable rehydration prefix, guards multi-part delta races, and clears narration prefix for postCompletedSlackReply", async () => {
    vi.useFakeTimers();
    let appendCount = 0;
    const failed = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream" && ++appendCount === 1) {
          return Response.json({ error: "internal_error", ok: false });
        }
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
    await failed.commit(replyCompleted("p_reply", "Alpha Beta Gamma"));
    await failed.commit(turnSettled());
    expect(failed.ofMethod("chat.update")).toHaveLength(1);
    expect(failed.ofMethod("chat.update")[0]?.body).toMatchObject({
      blocks: [{ text: "Alpha Beta Gamma", type: "markdown" }],
      text: "Alpha Beta Gamma",
    });
    failed.close();

    const rehydrated = await createStreamHarness({ streaming: true });
    await rehydrated.delta("p_reply", "Hello", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await rehydrated.rehydrate();
    await rehydrated.commit(replyCompleted("p_reply", "Hello world"));
    await rehydrated.commit(turnSettled());
    expect(rehydrated.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(rehydrated.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: " world", type: "markdown_text" },
    ]);
    rehydrated.close();

    const releaseStart = Promise.withResolvers<void>();
    const racedParts = await createStreamHarness({
      async onApi(method) {
        if (method === "chat.startStream") await releaseStart.promise;
        return undefined;
      },
      streaming: true,
    });
    await racedParts.delta("p_1", "First part", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await racedParts.delta("p_2", "Second part", "text");
    releaseStart.resolve();
    await racedParts.settle();
    await racedParts.commit(replyCompleted("p_2", "Second part"));
    expect(racedParts.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "\n\nSecond part", type: "markdown_text" },
    ]);
    racedParts.close();

    const narrThenCustom = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx, next) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                await postCompletedSlackReply(ctx.channel, event.data.value);
                return;
              }
              await next();
            },
          },
        }),
      ],
      streaming: { text: true },
    });
    await narrThenCustom.delta("p_narr", "Checking logs...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await narrThenCustom.settle();
    await narrThenCustom.commit(replyCompleted("p_narr", "Checking logs...", "narration"));
    await narrThenCustom.commit(replyCompleted("p_reply", "All clear."));
    expect(narrThenCustom.ofMethod("chat.update")).toEqual([]);
    expect(narrThenCustom.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "\n\nAll clear.", type: "markdown_text" },
    ]);
    narrThenCustom.close();
  });

  it("protects reply renderers by default, avoids duplicate prefixes on text: true, and keeps non-task cards out of text-only streams", async () => {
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
    expect(redacted.calls.some((entry) => JSON.stringify(entry.body).includes("private"))).toBe(
      false,
    );
    await redacted.commit(...taskSettled("c_1", "t_1"));
    await redacted.commit(replyCompleted("p_reply", "private secret"));
    expect(redacted.ofMethod("chat.stopStream")[0]?.body.chunks).toContainEqual({
      text: "[redacted]",
      type: "markdown_text",
    });
    redacted.close();

    const optedIn = await createStreamHarness({
      renderers: [customReplyRenderer()],
      streaming: { text: true },
    });
    await optedIn.delta("p_reply", "alpha ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await optedIn.settle();
    await optedIn.commit(replyCompleted("p_reply", "alpha bravo"));
    expect(optedIn.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "bravo", type: "markdown_text" },
    ]);
    optedIn.close();

    let switchToNativeTask = false;
    const customNonTaskCard = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          taskCard(card, next) {
            if (switchToNativeTask) return next(card);
            if (card.calls.length === 0) return null;
            return {
              blocks: [
                { text: { text: `Calls: ${card.calls.length}`, type: "mrkdwn" }, type: "section" },
              ],
              text: `Calls: ${card.calls.length}`,
            };
          },
        }),
      ],
      streaming: true,
    });
    await customNonTaskCard.delta("p_reply", "Streaming text...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await customNonTaskCard.settle();
    await customNonTaskCard.commit({
      data: {
        callId: "c_tool",
        capability: { kind: "tool", name: "lookup" },
        input: {},
        owner: { runId },
      },
      scope,
      type: "call.requested",
    });
    expect(customNonTaskCard.ofMethod("chat.postMessage")).toHaveLength(1);
    const postedCardTs = customNonTaskCard.state().taskCards?.[turnId]?.ts;
    expect(postedCardTs).toBeTruthy();
    switchToNativeTask = true;
    await customNonTaskCard.commit(
      taskRequested("c_1"),
      ...taskStarted("c_1", "t_1"),
      ...taskSettled("c_1", "t_1"),
      {
        data: { callId: "c_tool", outcome: "completed", output: "ok" },
        scope,
        type: "call.settled",
      },
      turnSettled(),
    );
    expect(customNonTaskCard.ofMethod("chat.startStream")).toHaveLength(1);
    expect(customNonTaskCard.ofMethod("chat.update").at(-1)?.body.ts).toBe(postedCardTs);
    customNonTaskCard.close();
  });

  it("handles scoped pause, plain-app unsupported status preservation, bare fallback stop on rejected payloads, and pending/in-flight start cancellation", async () => {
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
    expect(paused.state().activeStream).toEqual({ kind: "fallback", turnId });
    paused.close();

    const plainApp = await createStreamHarness({
      onApi(method) {
        if (method === "agents.sessions.setStatus") {
          return Response.json({ error: "feature_disabled", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await plainApp.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await plainApp.commit(...taskSettled("c_1", "t_1"));
    await plainApp.commit(replyCompleted("p_reply", "Done on plain app."));
    await plainApp.commit(turnSettled());
    expect(plainApp.ofMethod("chat.stopStream")[0]?.body.session_status).toBeUndefined();
    expect(plainApp.ofMethod("assistant.threads.setStatus").at(-1)?.body.status).toBe("");
    plainApp.close();

    let stopAttempts = 0;
    const rejectedStop = await createStreamHarness({
      onApi(method) {
        if (method === "chat.stopStream" && ++stopAttempts === 1) {
          return Response.json({ error: "invalid_blocks", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await rejectedStop.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await rejectedStop.commit(...taskSettled("c_1", "t_1"));
    await rejectedStop.commit(replyCompleted("p_reply", "Fallback reply."));
    expect(rejectedStop.ofMethod("chat.stopStream")).toHaveLength(2);
    expect(rejectedStop.ofMethod("chat.stopStream")[1]?.body.chunks).toBeUndefined();
    expect(rejectedStop.ofMethod("chat.postMessage")).toHaveLength(1);
    rejectedStop.close();

    const pendingTimerFailed = await createStreamHarness({ streaming: true });
    await pendingTimerFailed.delta("p_reply", "Early tokens", "text");
    await pendingTimerFailed.commit(turnSettled("failed"));
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    await pendingTimerFailed.settle();
    expect(pendingTimerFailed.ofMethod("chat.startStream")).toEqual([]);
    pendingTimerFailed.close();

    const releaseStart = Promise.withResolvers<void>();
    const inFlight = await createStreamHarness({
      async onApi(method) {
        if (method === "chat.startStream") await releaseStart.promise;
        return undefined;
      },
      streaming: true,
    });
    await inFlight.delta("p_reply", "In flight", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    const settling = inFlight.commit(turnSettled("cancelled"));
    releaseStart.resolve();
    await settling;
    await inFlight.settle();
    expect(inFlight.ofMethod("chat.startStream")).toHaveLength(1);
    expect(inFlight.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(inFlight.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("active");
    expect(inFlight.state().agentSessionStatus).toBeNull();
    inFlight.close();
  });

  it("proactively closes idle streams at 9 minutes, uploads exact snippet bytes past 12k, and handles fallback/mid-turn withdrawals", async () => {
    vi.useFakeTimers();

    const idleTimeout = await createStreamHarness({ streaming: true });
    await idleTimeout.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await vi.advanceTimersByTimeAsync(STREAM_MAX_LIFETIME_MS);
    await idleTimeout.settle();
    expect(idleTimeout.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(idleTimeout.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("processing");
    await idleTimeout.commit(...taskSettled("c_1", "t_1", "Done."));
    expect(idleTimeout.ofMethod("chat.postMessage")).toHaveLength(1);
    idleTimeout.close();

    const longReply = `${"a".repeat(6_000)}${"b".repeat(6_500)}`;
    const overflow = await createStreamHarness({ streaming: true });
    await overflow.delta("p_reply", longReply.slice(0, 200), "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await overflow.settle();
    await overflow.commit(replyCompleted("p_reply", longReply));
    expect(overflow.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(overflow.ofMethod("files.completeUploadExternal")).toHaveLength(1);
    expect(overflow.uploadedBytes).toEqual([longReply]);
    overflow.close();

    let deleteFallback = false;
    const unsupportedDelete = await createStreamHarness({
      onApi(method) {
        return method === "chat.startStream"
          ? Response.json({ error: "channel_type_not_supported", ok: false })
          : undefined;
      },
      renderers: [conditionalDeleteRenderer(() => deleteFallback)],
      streaming: true,
    });
    await unsupportedDelete.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(unsupportedDelete.ofMethod("chat.postMessage")).toHaveLength(1);
    deleteFallback = true;
    await unsupportedDelete.commit(...taskSettled("c_1", "t_1"), turnSettled());
    expect(unsupportedDelete.ofMethod("chat.delete")).toHaveLength(1);
    unsupportedDelete.close();

    let withdrawMidTurn = false;
    const textPlusTaskKeep = await createStreamHarness({
      renderers: [conditionalDeleteRenderer(() => withdrawMidTurn)],
      streaming: true,
    });
    await textPlusTaskKeep.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await textPlusTaskKeep.delta("p_reply", "Streaming ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await textPlusTaskKeep.settle();
    withdrawMidTurn = true;
    await textPlusTaskKeep.commit(...taskSettled("c_1", "t_1"));
    expect(textPlusTaskKeep.ofMethod("chat.stopStream")).toEqual([]);
    expect(textPlusTaskKeep.ofMethod("chat.delete")).toEqual([]);
    await textPlusTaskKeep.commit(replyCompleted("p_reply", "Streaming answer."));
    expect(textPlusTaskKeep.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(textPlusTaskKeep.ofMethod("chat.stopStream")[0]?.body.chunks).toEqual([
      { text: "answer.", type: "markdown_text" },
    ]);
    textPlusTaskKeep.close();
  });

  it("supports timeline mode, DMs, code channels, cross-turn isolation, fallback pause, absorbing Stop, rehydrated timer, and shared delete cooldown", async () => {
    vi.useFakeTimers();

    const timeline = await createStreamHarness({ streaming: { taskDisplayMode: "timeline" } });
    await timeline.delta("p_narr", "Checking logs...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await timeline.settle();
    await timeline.commit(replyCompleted("p_narr", "Checking logs...", "narration"));
    await timeline.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await timeline.commit(...taskSettled("c_1", "t_1", "Clean."));
    await timeline.delta("p_reply", "All clear.", "text");
    await timeline.commit(replyCompleted("p_reply", "All clear."));
    expect(timeline.ofMethod("chat.startStream")[0]?.body.task_display_mode).toBe("timeline");
    expect(timeline.streamChunks().some((chunk) => chunk.type === "plan_update")).toBe(false);
    expect(timeline.streamChunks().filter((chunk) => chunk.type === "markdown_text")).toEqual([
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

    const crossTurn = await createStreamHarness({ streaming: true });
    await crossTurn.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await crossTurn.commit(turnSettled());
    expect(crossTurn.ofMethod("assistant.threads.setStatus")).toEqual([]);
    await crossTurn.rehydrate();
    const scope2 = { runId: "r2", turnId: "t2" };
    await crossTurn.commit(
      { data: { deliveryId: "d_2" }, type: "delivery.admitted" },
      { data: { cause: { deliveryId: "d_2" }, follows: null, turnId: "t2" }, type: "turn.started" },
      { data: { owner: { turnId: "t2" }, runId: "r2" }, scope: scope2, type: "model.requested" },
      taskRequested("c_2", "coder", scope2),
      ...taskStarted("c_2", "t_2", "coder", scope2),
    );
    const turn2Stream = crossTurn.state().activeStream;
    await crossTurn.commit(...taskSettled("c_1", "t_1", "Late done."));
    expect(crossTurn.state().activeStream).toEqual(turn2Stream);
    expect(crossTurn.ofMethod("chat.postMessage")).toHaveLength(1);
    crossTurn.close();

    const pausedFallback = await createStreamHarness({
      onApi(method) {
        return method === "chat.startStream"
          ? Response.json({ error: "channel_type_not_supported", ok: false })
          : undefined;
      },
      streaming: true,
    });
    await pausedFallback.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    const ordinaryTs = pausedFallback.state().taskCards?.[turnId]?.ts;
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
      ...taskSettled("c_1", "t_1"),
      turnSettled(),
    );
    expect(pausedFallback.ofMethod("chat.postMessage")).toHaveLength(2);
    expect(
      pausedFallback
        .ofMethod("chat.update")
        .filter((entry) => entry.body.ts === ordinaryTs)
        .at(-1)?.body.text,
    ).toContain("Finished");
    pausedFallback.close();

    const stopAfterAppendError = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream")
          return Response.json({ error: "internal_error", ok: false });
        if (method === "chat.stopStream")
          return Response.json({ error: "stopped_by_user", ok: false });
        return undefined;
      },
      renderers: [customReplyRenderer()],
      streaming: { text: true },
    });
    await stopAfterAppendError.delta("p_reply", "First ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopAfterAppendError.settle();
    await stopAfterAppendError.delta("p_reply", "Second");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await stopAfterAppendError.settle();
    await stopAfterAppendError.commit(replyCompleted("p_reply", "First Second"));
    expect(stopAfterAppendError.ofMethod("chat.update")).toEqual([]);
    expect(stopAfterAppendError.ofMethod("chat.postMessage")).toEqual([]);
    stopAfterAppendError.close();

    const failedUpdateOnce = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream")
          return Response.json({ error: "internal_error", ok: false });
        if (method === "chat.update")
          return Response.json({ error: "cant_update_message", ok: false });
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
    await failedUpdateOnce.commit(replyCompleted("p_reply", "Part 1 Part 2"));
    expect(failedUpdateOnce.ofMethod("chat.update")).toHaveLength(1);
    expect(failedUpdateOnce.ofMethod("chat.postMessage")).toHaveLength(1);
    failedUpdateOnce.close();

    const customEarly = await createStreamHarness({
      renderers: [customReplyRenderer()],
      streaming: { text: true },
    });
    await customEarly.delta("p_reply", "alpha ", "text");
    await customEarly.commit(replyCompleted("p_reply", "alpha bravo"));
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    await customEarly.settle();
    expect(customEarly.ofMethod("chat.startStream")).toEqual([]);
    expect(customEarly.ofMethod("chat.postMessage")).toHaveLength(1);
    customEarly.close();

    const customAfterTasks = await createStreamHarness({
      renderers: [customReplyRenderer()],
      streaming: true,
    });
    await customAfterTasks.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await customAfterTasks.commit(...taskSettled("c_1", "t_1"));
    await customAfterTasks.commit(replyCompleted("p_reply", "Canonical reply"));
    await customAfterTasks.commit(turnSettled());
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

    const closedEarly = await createStreamHarness({ streaming: true });
    await closedEarly.delta("p_reply", "Buffered delta", "text");
    closedEarly.close();
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 3);
    expect(closedEarly.ofMethod("chat.startStream")).toEqual([]);

    vi.useRealTimers();
    let withdrawNow = false;
    let streamDeleteCalls = 0;
    const failedStreamDelete = await createStreamHarness({
      onApi(method) {
        if (method === "chat.delete") {
          streamDeleteCalls += 1;
          return rateLimitResponse(60);
        }
        return undefined;
      },
      renderers: [conditionalDeleteRenderer(() => withdrawNow)],
      streaming: true,
    });
    await failedStreamDelete.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    const activeBeforeDelete = failedStreamDelete.state().activeStream;
    const streamTs = activeBeforeDelete?.kind === "open" ? activeBeforeDelete.ts : undefined;
    withdrawNow = true;
    await failedStreamDelete.commit(...taskSettled("c_1", "t_1"), turnSettled());
    expect(streamDeleteCalls).toBe(1);
    expect(failedStreamDelete.state().taskCards?.[turnId]?.ts).toBe(streamTs);
    failedStreamDelete.close();

    const stoppedWithOpenTask = await createStreamHarness({
      onApi(method) {
        return method === "chat.appendStream"
          ? Response.json({ error: "stopped_by_user", ok: false })
          : undefined;
      },
      streaming: true,
    });
    await stoppedWithOpenTask.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await stoppedWithOpenTask.commit(
      taskRequested("c_2", "coder"),
      ...taskStarted("c_2", "t_2", "coder"),
    );
    await stoppedWithOpenTask.commit(turnSettled());
    expect(stoppedWithOpenTask.ofMethod("chat.postMessage")).toEqual([]);
    await stoppedWithOpenTask.rehydrate();
    await stoppedWithOpenTask.commit(...taskSettled("c_1", "t_1", "late"));
    expect(stoppedWithOpenTask.ofMethod("chat.postMessage")).toEqual([]);
    stoppedWithOpenTask.close();
  });
});

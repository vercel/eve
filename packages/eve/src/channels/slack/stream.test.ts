import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";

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
    readonly onApi?: (method: string, body: Record<string, unknown>) => Response | undefined;
    readonly renderers?: readonly SlackRenderer[];
    readonly state?: Partial<SlackChannelState>;
    readonly streaming?: SlackStreamingOption;
  } = {},
) {
  const calls: RecordedSlackCall[] = [];
  const background: Promise<unknown>[] = [];
  const channelDef = slackChannel({
    api: {
      async fetch(url, init) {
        const method = String(url).split("/").at(-1)!;
        const body = decodeSlackApiBody(
          init?.body,
          new Headers(init?.headers).get("content-type"),
        ) as Record<string, unknown>;
        if (method === "chat.getPermalink") {
          return Response.json({ ok: true });
        }
        calls.push({ body, method });
        const custom = options.onApi?.(method, body);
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

  const harness = slackRenderingHarness(
    channelDef,
    {
      audience: "private",
      channelId: "C01",
      teamId: "T01",
      threadTs: "1700000000.000001",
      triggeringUserId: "U_ALICE",
      ...options.state,
    },
    { waitUntil: (task) => void background.push(task) },
  );

  const tables = emptySessionView();
  let position = 0;
  const adapter = isCompiledChannel(channelDef) ? channelDef.adapter : undefined;
  const store = new ContextContainer();
  store.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "s1",
    turn: { id: turnId, sequence: 0 },
  });

  async function commit(...facts: SessionEvent[]): Promise<void> {
    foldLine(tables, { at: `2026-12-17T00:00:${String(10 + position)}.000Z`, facts }, position, {
      retention: "operational",
    });
    Object.assign(harness.channel, { view: tables });
    await contextStorage.run(store, async () => {
      for (const fact of facts) {
        const handler = adapter?.[fact.type as keyof typeof adapter] as
          | ((event: SessionEvent, ctx: unknown) => Promise<void>)
          | undefined;
        if (handler !== undefined) await handler(fact, harness.channel);
      }
      await adapter?.committed?.({ facts, position }, harness.channel as never);
    });
    position += 1;
  }

  async function delta(partId: string, text: string, kind?: "text" | "reasoning"): Promise<void> {
    const fact: SessionEvent = {
      data: { delta: text, ...(kind !== undefined && { kind }), partId },
      ...(kind !== undefined && { scope }),
      type: "content.delta",
    };
    const handler = adapter?.["content.delta"] as
      | ((event: SessionEvent, ctx: unknown) => Promise<void>)
      | undefined;
    await contextStorage.run(store, async () => {
      await handler?.(fact, harness.channel);
    });
  }

  await commit(
    { data: {}, type: "session.started" },
    { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
  );
  await commit(
    { data: { cause: { deliveryId: "d_0" }, follows: null, turnId }, type: "turn.started" },
    { data: { owner: { turnId }, runId }, scope, type: "model.requested" },
  );
  await Promise.all(background.splice(0));

  return {
    background,
    calls,
    channel: harness.channel,
    close: () => adapter?.close?.(harness.channel.state),
    commit,
    delta,
    methods: () => calls.map((entry) => entry.method),
    ofMethod: (method: string) => calls.filter((entry) => entry.method === method),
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
    await Promise.all(h.background.splice(0));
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
    const stopBody = h.ofMethod("chat.stopStream")[0]!.body;
    expect(stopBody.session_status).toBe("active");
    expect(stopBody.chunks).toEqual([
      { title: "Finished 2 tasks in 5s", type: "plan_update" },
      { text: "the summary.", type: "markdown_text" },
    ]);
    expect(h.ofMethod("agents.sessions.setStatus").map((c) => c.body.status)).toEqual([
      "processing",
    ]);
    h.close();
  });

  it("supports timeline taskDisplayMode and streams multi-step narration + reply cleanly", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: { taskDisplayMode: "timeline" } });

    await h.delta("p_narr", "Checking logs...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await Promise.all(h.background.splice(0));
    await h.commit({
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

    await h.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await h.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Clean." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );

    await h.delta("p_reply", "All clear.", "text");
    await h.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "All clear." },
      scope,
      type: "content.completed",
    });
    await h.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(h.ofMethod("chat.startStream")[0]?.body.task_display_mode).toBe("timeline");
    const allChunks = h.calls
      .filter((entry) => entry.method.endsWith("Stream"))
      .flatMap((entry) => (entry.body.chunks as Array<Record<string, unknown>>) ?? []);
    expect(allChunks.some((chunk) => chunk.type === "plan_update")).toBe(false);
    expect(allChunks.filter((chunk) => chunk.type === "markdown_text")).toEqual([
      { text: "Checking logs...", type: "markdown_text" },
      { text: "\n\nAll clear.", type: "markdown_text" },
    ]);
    h.close();
  });

  it("proactively falls back to chat.postMessage + chat.update when approaching Slack's 10-minute stream limit", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: true });

    await h.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(h.ofMethod("chat.startStream")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(STREAM_MAX_LIFETIME_MS + 1_000);

    await h.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Finished late." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
    );
    await h.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: "Final answer." },
      scope,
      type: "content.completed",
    });
    await h.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(h.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(h.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("processing");
    expect(h.ofMethod("chat.postMessage").length).toBeGreaterThanOrEqual(1);
    expect(
      h.ofMethod("chat.postMessage").some((entry) => entry.body.markdown_text === "Final answer."),
    ).toBe(true);
    h.close();
  });

  it("falls back to postCompletedSlackReply snippet when reply exceeds Slack's 12,000-character limit", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ streaming: true });
    const longReply = "x".repeat(12_500);

    await h.delta("p_reply", longReply.slice(0, 200), "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await Promise.all(h.background.splice(0));

    await h.commit({
      data: { kind: "text", partId: "p_reply", phase: "reply", runId, value: longReply },
      scope,
      type: "content.completed",
    });
    await h.commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });

    expect(h.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(h.ofMethod("files.completeUploadExternal")).toHaveLength(1);
    h.close();
  });

  it("falls back cleanly when channel recipient is missing or chat.startStream is unsupported, and allows DMs + code channels", async () => {
    const missingRecipient = await createStreamHarness({
      state: { channelId: "C01", teamId: null, triggeringUserId: null },
      streaming: true,
    });
    await missingRecipient.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(missingRecipient.ofMethod("chat.startStream")).toEqual([]);
    expect(missingRecipient.ofMethod("chat.postMessage")).toHaveLength(1);
    missingRecipient.close();

    const unsupported = await createStreamHarness({
      onApi(method) {
        if (method === "chat.startStream") {
          return Response.json({ error: "channel_type_not_supported", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await unsupported.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    expect(unsupported.ofMethod("chat.startStream")).toHaveLength(1);
    expect(unsupported.ofMethod("chat.postMessage")).toHaveLength(1);
    unsupported.close();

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
  });

  it("stops the stream with suspended on turn.paused, respects stopped_by_user, and deletes task-only streams on { action: 'delete' }", async () => {
    vi.useFakeTimers();

    const paused = await createStreamHarness({ streaming: true });
    await paused.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await paused.commit({
      data: { awaiting: [{ interactionId: "ask_1" }], turnId },
      type: "turn.paused",
    });
    expect(paused.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(paused.ofMethod("chat.stopStream")[0]?.body.session_status).toBe("suspended");
    expect(paused.ofMethod("agents.sessions.setStatus").map((c) => c.body.status)).toEqual([
      "processing",
    ]);
    paused.close();

    const stopped = await createStreamHarness({
      onApi(method) {
        if (method === "chat.appendStream") {
          return Response.json({ error: "stopped_by_user", ok: false });
        }
        return undefined;
      },
      streaming: true,
    });
    await stopped.delta("p_reply", "Partial ", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await Promise.all(stopped.background.splice(0));
    await stopped.delta("p_reply", "more text.");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS);
    await Promise.all(stopped.background.splice(0));
    await stopped.commit({
      data: {
        interrupted: true,
        kind: "text",
        partId: "p_reply",
        phase: "reply",
        runId,
        value: "Partial more text.",
      },
      scope,
      type: "content.completed",
    });
    await stopped.commit({ data: { outcome: "cancelled", turnId }, type: "turn.settled" });
    expect(stopped.ofMethod("chat.postMessage")).toEqual([]);
    expect(stopped.ofMethod("chat.stopStream")).toEqual([]);
    stopped.close();

    const withdrawn = await createStreamHarness({
      renderers: [
        defineSlackRenderer({
          taskCard(card, next) {
            if (card.state === "finished") return { action: "delete" };
            return next(card);
          },
        }),
      ],
      streaming: true,
    });
    await withdrawn.commit(taskRequested("c_1"), ...taskStarted("c_1", "t_1"));
    await withdrawn.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(withdrawn.ofMethod("chat.startStream")).toHaveLength(1);
    expect(withdrawn.ofMethod("chat.stopStream")).toHaveLength(1);
    expect(withdrawn.ofMethod("chat.delete")).toHaveLength(1);
    withdrawn.close();
  });

  it("defers stream opening during quietStatus turns and clears flush timers on close", async () => {
    vi.useFakeTimers();
    const h = await createStreamHarness({ state: { pendingQuietTurn: true }, streaming: true });

    await h.delta("p_quiet", "Thinking quietly...", "text");
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_INTERVAL_MS * 2);
    await Promise.all(h.background.splice(0));
    expect(h.ofMethod("chat.startStream")).toEqual([]);

    await h.commit({
      data: { kind: "text", partId: "p_quiet", phase: "reply", runId, value: "Actual reply." },
      scope,
      type: "content.completed",
    });
    expect(h.ofMethod("chat.postMessage")).toHaveLength(1);
    expect(h.ofMethod("chat.postMessage")[0]?.body.markdown_text).toBe("Actual reply.");

    h.close();
  });
});

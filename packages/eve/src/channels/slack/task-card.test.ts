import { afterEach, describe, expect, it, vi } from "vitest";

import type { TaskCard } from "#channel/task-card.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { reply } from "#protocol/session-projection/public-view.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";

import { postCompletedSlackReply } from "./reply-delivery.js";
import {
  composeSlackRenderers,
  defineSlackRenderer,
  type SlackRenderer,
  type SlackTaskCardResult,
} from "./renderers.js";
import { slackChannel } from "./slackChannel.js";
import {
  CARD_UPDATE_INTERVAL_MS,
  markDeferredTurn,
  renderDefaultSlackTaskCard,
  stopTaskCardWrites,
  withTaskCards,
} from "./task-card.js";

const turnId = "turn_0";
const scope = { runId: "run_0", turnId };

async function harness(
  options: {
    readonly audience?: "private" | "public";
    readonly deferred?: boolean;
    readonly onApi?: (
      method: string,
      body: Record<string, unknown>,
      attemptIndex: number,
    ) => Response | undefined | Promise<Response | undefined>;
    readonly renderers?: readonly SlackRenderer[];
    readonly scheduled?: boolean;
    readonly taskCard?: (card: TaskCard) => SlackTaskCardResult;
  } = {},
) {
  const audience = options.audience ?? "private";
  const scheduled = options.scheduled ?? false;
  const requests: { method: string; body: Record<string, unknown> }[] = [];
  const lookups: unknown[] = [];
  const waitUntilTasks: Promise<unknown>[] = [];
  let lookupError: string | undefined;
  let apiCalls = 0;
  const { channel } = slackRenderingHarness(
    slackChannel({
      credentials: { botToken: "xoxb-test" },
      api: {
        async fetch(url, init) {
          const method = String(url).split("/").at(-1)!;
          const body = decodeSlackApiBody(
            init?.body,
            new Headers(init?.headers).get("content-type"),
          ) as Record<string, unknown>;
          if (method === "chat.getPermalink") {
            lookups.push(body);
            return Response.json(lookupError ? { ok: false, error: lookupError } : { ok: true });
          }
          apiCalls += 1;
          requests.push({ body, method });
          const custom = await options.onApi?.(method, body, apiCalls);
          if (custom !== undefined) return custom;
          const ts = body.ts ?? `ts_${requests.length}`;
          return Response.json({
            ok: true,
            ts,
            message: { ts, thread_ts: lookupError ? undefined : body.thread_ts },
          });
        },
      },
    }),
    { audience, channelId: "C1", taskCards: {}, threadTs: "1.0" },
  );
  if (options.deferred) markDeferredTurn(channel.state, turnId);
  const session = { schedule: scheduled ? { definition: "tasks" } : undefined };
  const view = emptySessionView();
  let position = 0;
  const resolvedTaskCard =
    options.renderers !== undefined
      ? composeSlackRenderers(options.renderers, {
          events: {},
          received: async () => undefined,
          taskCard: renderDefaultSlackTaskCard,
        }).taskCard
      : (options.taskCard ?? renderDefaultSlackTaskCard);
  const events = withTaskCards({}, resolvedTaskCard);
  async function commit(...facts: SessionEvent[]): Promise<SessionView> {
    const linePosition = position;
    position += 1;
    foldLine(
      view,
      { at: `2026-10-13T00:00:${String(10 + linePosition)}.000Z`, facts },
      linePosition,
      {
        retention: "operational",
      },
    );
    const snapshot = snapshotOf(view);
    const ctx = {
      channel,
      session,
      view: snapshot,
      waitUntil: (task: Promise<unknown>) => void waitUntilTasks.push(task),
    };
    for (const fact of facts) {
      if (fact.type === "turn.settled") {
        await events["turn.settled"]?.(fact as never, ctx as never);
      }
    }
    await events.committed?.({ facts, position: linePosition }, ctx as never);
    return view;
  }
  await commit(
    { data: {}, type: "session.started" },
    { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
  );
  await commit(
    { data: { cause: { deliveryId: "d_0" }, follows: null, turnId }, type: "turn.started" },
    { data: { owner: { turnId }, runId: "run_0" }, scope, type: "model.requested" },
  );
  return {
    channel,
    commit,
    deleteRoot(error = "message_not_found") {
      lookupError = error;
    },
    lookups,
    requests,
    waitUntilTasks,
  };
}

const requested = (
  callId: string,
  name = "researcher",
  kind: "agent" | "tool" = "agent",
): SessionEvent => ({
  data: {
    callId,
    capability: { kind, name },
    input: {},
    owner: { runId: "run_0" },
  },
  scope,
  type: "call.requested",
});

const started = (callId: string, taskId: string): SessionEvent[] => [
  {
    data: { kind: "agent", name: "researcher", startedBy: { callId }, taskId },
    type: "task.started",
  },
  { data: { callId, taskId }, scope, type: "call.started" },
];

describe("Slack task cards", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts a turn's card, updates it as tasks settle, and forgets it once finished", async () => {
    const { channel, commit, requests } = await harness();
    await commit(requested("c_1"));
    expect(requests).toEqual([]);
    await commit(...started("c_1", "t_1"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    await commit({ data: { outcome: "completed", runId: "run_0" }, scope, type: "model.settled" });
    await commit({ data: { outcome: "completed", turnId }, type: "turn.settled" });
    await commit({
      data: { callId: "c_1", outcome: "completed", output: "Done. More detail." },
      scope,
      type: "call.settled",
    });
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(JSON.stringify(requests.at(-1)?.body.blocks)).toContain("Done.");
    expect(channel.state.taskCards).toEqual({});
  });

  it.each([
    { firstLookup: "message_not_found", writes: [] },
    { firstLookup: "ratelimited", writes: ["chat.postMessage"] },
  ])(
    "stops cards, edits and the final reply once Slack confirms deletion (first lookup: $firstLookup)",
    async ({ firstLookup, writes }) => {
      const { channel, commit, deleteRoot, lookups, requests } = await harness({
        audience: "public",
      });
      deleteRoot(firstLookup);
      await commit(requested("c_1"), ...started("c_1", "t_1"));
      deleteRoot();
      await commit({
        data: { callId: "c_1", outcome: "completed", output: "One." },
        scope,
        type: "call.settled",
      });
      await commit(requested("c_2"), ...started("c_2", "t_2"));
      await postCompletedSlackReply(channel, "Done.");

      expect(requests.map(({ method }) => method)).toEqual(writes);
      expect(lookups).toHaveLength(firstLookup === "ratelimited" ? 2 : 1);
      stopTaskCardWrites(channel.state);
    },
  );

  it("coalesces intermediate working updates and flushes immediately on card rotation, blocked, and finished", async () => {
    vi.useFakeTimers();
    const { channel, commit, deleteRoot, lookups, requests, waitUntilTasks } = await harness();

    await commit(requested("c_1"), ...started("c_1", "t_1"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    await commit(requested("c_2"), ...started("c_2", "t_2"));
    await commit(requested("c_3"), ...started("c_3", "t_3"));
    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CARD_UPDATE_INTERVAL_MS);
    await Promise.all(waitUntilTasks);
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage", "chat.update"]);
    expect(JSON.stringify(requests[1]?.body.blocks)).toContain("c_3");

    await commit({
      data: { callId: "c_1", outcome: "completed", output: "One." },
      scope,
      type: "call.settled",
    });
    expect(requests).toHaveLength(2);

    await commit({
      data: {
        interactionId: "ask_1",
        request: { kind: "question", prompt: "Which region?" },
        subject: { taskId: "t_2" },
      },
      type: "interaction.opened",
    });
    expect(requests.map((request) => request.method)).toEqual([
      "chat.postMessage",
      "chat.update",
      "chat.update",
    ]);
    expect(JSON.stringify(requests[2]?.body.blocks)).toContain("Waiting for a response");

    deleteRoot();
    await commit(
      {
        data: { callId: "c_2", outcome: "completed", output: "Two." },
        scope,
        type: "call.settled",
      },
      {
        data: { callId: "c_3", outcome: "completed", output: "Three." },
        scope,
        type: "call.settled",
      },
    );
    await commit(requested("c_4"), ...started("c_4", "t_4"));
    const posts = requests.filter((request) => request.method === "chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts.map((post) => post.body.thread_ts)).toEqual(["1.0", "1.0"]);
    expect(lookups).toEqual([{ channel: "C1", message_ts: "1.0" }]);
    expect(JSON.stringify(posts[1]?.body.blocks)).not.toContain("c_1");
    expect(JSON.stringify(posts[1]?.body.blocks)).toContain("c_4");
    stopTaskCardWrites(channel.state);
  });

  it("relies on transport for single 429 retry and enforces server Retry-After cooldown across urgent events", async () => {
    vi.useFakeTimers();
    let persistentUpdateCalls = 0;
    const persistent = await harness({
      onApi(method) {
        if (method !== "chat.update") return undefined;
        persistentUpdateCalls += 1;
        return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
          headers: { "content-type": "application/json", "retry-after": "2" },
          status: 429,
        });
      },
    });
    await persistent.commit(requested("c_1"), ...started("c_1", "t_1"));
    const updatePromise = persistent.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await updatePromise;
    expect(persistentUpdateCalls).toBe(2);
    stopTaskCardWrites(persistent.channel.state);

    let postCalls = 0;
    const cooled = await harness({
      onApi(method) {
        if (method !== "chat.postMessage") return undefined;
        postCalls += 1;
        return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
          headers: { "content-type": "application/json", "retry-after": "60" },
          status: 429,
        });
      },
    });
    await cooled.commit(requested("c_1"), ...started("c_1", "t_1"));
    expect(postCalls).toBe(1);
    await cooled.commit(
      {
        data: { callId: "c_1", outcome: "completed", output: "Done." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(postCalls).toBe(1);
    stopTaskCardWrites(cooled.channel.state);
  });

  it("cancels pending coalesced updates on terminal null or throw and fences late in-flight edits", async () => {
    vi.useFakeTimers();

    for (const terminalMode of ["null", "throw"] as const) {
      let mode: "show" | "null" | "throw" = "show";
      const { channel, commit, requests, waitUntilTasks } = await harness({
        taskCard(card) {
          if (card.calls.length === 0) return null;
          if (mode === "null") return null;
          if (mode === "throw") throw new Error("boom");
          return {
            blocks: [
              { type: "section", text: { type: "mrkdwn", text: `Calls: ${card.calls.length}` } },
            ],
            text: `Calls: ${card.calls.length}`,
          };
        },
      });

      await commit(requested("c_1", "search", "tool"));
      expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

      await commit(requested("c_2", "search", "tool"));
      expect(requests).toHaveLength(1);

      mode = terminalMode;
      await commit(
        {
          data: { callId: "c_1", outcome: "completed", output: "ok" },
          scope,
          type: "call.settled",
        },
        {
          data: { callId: "c_2", outcome: "completed", output: "ok" },
          scope,
          type: "call.settled",
        },
        { data: { outcome: "completed", turnId }, type: "turn.settled" },
      );
      await vi.advanceTimersByTimeAsync(CARD_UPDATE_INTERVAL_MS * 2);
      await Promise.all(waitUntilTasks);
      expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);
      expect(channel.state.taskCards).toEqual({});
      stopTaskCardWrites(channel.state);
    }

    const updateStarted = Promise.withResolvers<void>();
    const releaseUpdate = Promise.withResolvers<void>();
    let allowRender = true;
    const inflight = await harness({
      async onApi(method) {
        if (method === "chat.update") {
          updateStarted.resolve();
          await releaseUpdate.promise;
        }
        return undefined;
      },
      taskCard(card) {
        if (!allowRender || card.calls.length === 0) return null;
        return {
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: `Calls: ${card.calls.length}` } },
          ],
          text: `Calls: ${card.calls.length}`,
        };
      },
    });
    await inflight.commit(requested("c_1", "search", "tool"));
    await vi.advanceTimersByTimeAsync(CARD_UPDATE_INTERVAL_MS + 10);
    const editPromise = inflight.commit(requested("c_2", "search", "tool"));
    await updateStarted.promise;
    allowRender = false;
    await inflight.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { callId: "c_2", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    releaseUpdate.resolve();
    await editPromise;
    expect(inflight.channel.state.taskCards).toEqual({});
    stopTaskCardWrites(inflight.channel.state);
  });

  it("delivers a terminal card after a short 429 cooldown and honors long cooldowns on chat.delete", async () => {
    vi.useFakeTimers();

    let updateAttempts = 0;
    const shortCooldown = await harness({
      onApi(method) {
        if (method === "chat.update" && updateAttempts < 2) {
          updateAttempts += 1;
          return new Response(JSON.stringify({ error: "ratelimited", ok: false }), {
            headers: { "content-type": "application/json", "retry-after": "2" },
            status: 429,
          });
        }
        return undefined;
      },
    });
    await shortCooldown.commit(requested("c_1"), ...started("c_1", "t_1"));
    const blockedPromise = shortCooldown.commit({
      data: {
        interactionId: "ask_1",
        request: { kind: "question", prompt: "Proceed?" },
        subject: { taskId: "t_1" },
      },
      type: "interaction.opened",
    });
    await vi.advanceTimersByTimeAsync(2_100);
    await blockedPromise;
    await shortCooldown.commit(
      { data: { interactionId: "ask_1", outcome: "accepted" }, type: "interaction.settled" },
      {
        data: { callId: "c_1", outcome: "completed", output: "done" },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(shortCooldown.waitUntilTasks);
    const updates = shortCooldown.requests.filter((r) => r.method === "chat.update");
    expect(updates.at(-1)?.body.text).toContain("Finished");
    expect(shortCooldown.channel.state.taskCards).toEqual({});
    stopTaskCardWrites(shortCooldown.channel.state);

    let deleteNow = false;
    let deleteCalls = 0;
    const rateLimitedDelete = await harness({
      onApi(method) {
        if (method === "chat.delete") {
          deleteCalls += 1;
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
            return deleteNow ? { action: "delete" } : next(card);
          },
        }),
      ],
    });
    await rateLimitedDelete.commit(requested("c_1"), ...started("c_1", "t_1"));
    deleteNow = true;
    await rateLimitedDelete.commit(requested("c_2"), ...started("c_2", "t_2"));
    await rateLimitedDelete.commit(
      { data: { callId: "c_1", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_1" }, type: "task.ended" },
      { data: { callId: "c_2", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", taskId: "t_2" }, type: "task.ended" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(deleteCalls).toBe(1);
    expect(rateLimitedDelete.channel.state.taskCards?.[turnId]?.ts).toBe("ts_1");
    stopTaskCardWrites(rateLimitedDelete.channel.state);
  });

  it("withdraws posted cards on { action: 'delete' }, respects renderer composition precedence, and keeps ts when delete fails", async () => {
    vi.useFakeTimers();
    let innerMode: "show" | "null" | "throw" | "delete" = "delete";
    let outerMode: "passthrough" | "override" | "suppress" = "passthrough";
    let failDelete = false;
    const { channel, commit, requests } = await harness({
      onApi(method) {
        if (method === "chat.delete" && failDelete) {
          return Response.json({ error: "ratelimited", ok: false });
        }
        return undefined;
      },
      renderers: [
        defineSlackRenderer({
          taskCard(card, next) {
            if (outerMode === "suppress") return null;
            const inner = next(card);
            if (outerMode === "override") {
              return {
                blocks: [{ type: "section", text: { type: "mrkdwn", text: "Outer override" } }],
                text: "Outer override",
              };
            }
            return inner;
          },
        }),
        defineSlackRenderer({
          taskCard(card) {
            if (innerMode === "null") return null;
            if (innerMode === "throw") throw new Error("renderer exploded");
            if (innerMode === "delete") return { action: "delete" };
            return {
              blocks: [
                { type: "section", text: { type: "mrkdwn", text: `Calls: ${card.calls.length}` } },
              ],
              text: `Calls: ${card.calls.length}`,
            };
          },
        }),
      ],
    });

    await commit(requested("c_0", "search", "tool"));
    expect(requests).toEqual([]);

    innerMode = "show";
    await commit(requested("c_1", "search", "tool"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    innerMode = "null";
    await commit({
      data: { callId: "c_1", outcome: "completed", output: "ok" },
      scope,
      type: "call.settled",
    });
    innerMode = "throw";
    await commit(requested("c_2", "search", "tool"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    innerMode = "delete";
    outerMode = "suppress";
    await commit(requested("c_3", "search", "tool"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    outerMode = "override";
    await commit(requested("c_4", "search", "tool"));
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage"]);

    outerMode = "passthrough";
    failDelete = true;
    await commit({
      data: { callId: "c_2", outcome: "completed", output: "ok" },
      scope,
      type: "call.settled",
    });
    expect(channel.state.taskCards?.[turnId]?.ts).toBe("ts_1");

    failDelete = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await commit(
      { data: { callId: "c_3", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { callId: "c_4", outcome: "completed", output: "ok" }, scope, type: "call.settled" },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );
    expect(requests.filter((r) => r.method === "chat.delete")).toHaveLength(2);
    expect(requests.at(-1)?.body).toEqual({ channel: "C1", ts: "ts_1" });
    expect(channel.state.taskCards).toEqual({});
  });

  it("exposes monotonic deferred origin on TaskCard and supports deleting orphaned cards on no_reply", async () => {
    const seenDeferred: Array<{
      readonly deferred: boolean | undefined;
      readonly state: TaskCard["state"];
    }> = [];
    const { commit, requests } = await harness({
      deferred: true,
      taskCard(card) {
        seenDeferred.push({ deferred: card.deferred, state: card.state });
        if (card.state === "finished" && reply(card.view, card.turnId).length === 0) {
          return { action: "delete" };
        }
        return {
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "Working..." } }],
          text: "Working...",
        };
      },
    });

    await commit(requested("c_1", "inspect", "tool"));
    await commit({
      data: { callId: "c_1", outcome: "completed", output: "nothing" },
      scope,
      type: "call.settled",
    });
    await commit(requested("c_2", "no_reply", "tool"));
    await commit(
      {
        data: { callId: "c_2", outcome: "completed", output: "No reply was sent." },
        scope,
        type: "call.settled",
      },
      { data: { outcome: "completed", turnId }, type: "turn.settled" },
    );

    expect(seenDeferred.every((entry) => entry.deferred === true)).toBe(true);
    expect(seenDeferred.at(-1)?.state).toBe("finished");
    expect(requests.map((request) => request.method)).toEqual(["chat.postMessage", "chat.delete"]);
  });

  it("names what a blocked task asks only in a private conversation", async () => {
    const asked = async (audience: "private" | "public") => {
      const { commit, requests } = await harness({ audience });
      await commit(
        requested("c_1"),
        ...started("c_1", "t_1"),
        requested("c_2"),
        ...started("c_2", "t_2"),
      );
      await commit({
        data: {
          interactionId: "ask_1",
          request: { kind: "question", prompt: "Which region?" },
          subject: { taskId: "t_1" },
        },
        type: "interaction.opened",
      });
      return JSON.stringify(requests.at(-1)?.body.blocks);
    };
    expect(await asked("private")).toContain("Waiting for a response: Which region?");
    const shared = await asked("public");
    expect(shared).toContain("Waiting for a response");
    expect(shared).not.toContain("Which region?");
  });

  it("writes no card for a scheduled turn", async () => {
    const { channel, commit, requests } = await harness({ audience: "private", scheduled: true });
    await commit(requested("c_1"), ...started("c_1", "t_1"));
    expect(requests).toEqual([]);
    expect(channel.state.taskCards).toEqual({});
  });

  it("renders a superseded subagent task cancellation reason", async () => {
    const { commit, requests } = await harness({ audience: "private" });
    await commit(requested("c_1"), ...started("c_1", "t_1"));
    await commit(
      {
        data: { callId: "c_1", outcome: "interrupted", reason: "superseded-by-message" },
        scope,
        type: "call.settled",
      },
      {
        data: { outcome: "cancelled", reason: "superseded-by-message", taskId: "t_1" },
        type: "task.ended",
      },
      { data: { outcome: "cancelled", turnId }, type: "turn.settled" },
    );
    expect(JSON.stringify(requests.at(-1)?.body.blocks)).toContain(
      "Stopped when a new message arrived",
    );
  });
});

import { describe, expect, it } from "vitest";

import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { decodeSlackApiBody } from "#testing/channel-fixtures/slack-api-body.js";
import { slackRenderingHarness } from "#testing/channel-fixtures/slack-rendering-harness.js";

import { postCompletedSlackReply } from "./reply-delivery.js";
import { slackChannel } from "./slackChannel.js";
import { renderDefaultSlackTaskCard, withTaskCards } from "./task-card.js";

const turnId = "turn_0";
const scope = { runId: "run_0", turnId };

async function harness(audience: "private" | "public" = "private", scheduled = false) {
  const requests: { method: string; body: Record<string, unknown> }[] = [];
  const lookups: unknown[] = [];
  let lookupError: string | undefined;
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
          requests.push({ body, method });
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
  const session = { schedule: scheduled ? { definition: "tasks" } : undefined };
  const view = emptySessionView();
  let position = 0;
  const events = withTaskCards({}, renderDefaultSlackTaskCard);
  async function commit(...facts: SessionEvent[]): Promise<SessionView> {
    foldLine(view, { at: `2026-10-13T00:00:${String(10 + position)}.000Z`, facts }, position, {
      retention: "operational",
    });
    await events.committed?.({ facts, position }, {
      channel,
      session,
      view: snapshotOf(view),
    } as never);
    position += 1;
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
  };
}

const requested = (callId: string): SessionEvent => ({
  data: {
    callId,
    capability: { kind: "agent", name: "researcher" },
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
      const { channel, commit, deleteRoot, lookups, requests } = await harness("public");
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
    },
  );

  it("ends a settled card and posts a new one when the turn starts another task", async () => {
    const { commit, deleteRoot, lookups, requests } = await harness();
    await commit(requested("c_1"), ...started("c_1", "t_1"));
    deleteRoot();
    await commit({
      data: { callId: "c_1", outcome: "completed", output: "One." },
      scope,
      type: "call.settled",
    });
    await commit(requested("c_2"), ...started("c_2", "t_2"));
    const ids = (body: Record<string, unknown>) => JSON.stringify(body.blocks).match(/c_\d/g);
    expect(requests.map((request) => [request.method, ids(request.body)])).toEqual([
      ["chat.postMessage", ["c_1"]],
      ["chat.update", ["c_1"]],
      ["chat.update", ["c_1"]],
      ["chat.postMessage", ["c_2"]],
    ]);
    const posts = requests.filter((request) => request.method === "chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts.map((post) => post.body.thread_ts)).toEqual(["1.0", "1.0"]);
    expect(lookups).toEqual([{ channel: "C1", message_ts: "1.0" }]);
    expect(JSON.stringify(posts[1]?.body.blocks)).not.toContain("c_1");
    expect(JSON.stringify(posts[1]?.body.blocks)).toContain("c_2");
  });

  it("names what a blocked task asks only in a private conversation", async () => {
    const asked = async (audience: "private" | "public") => {
      const { commit, requests } = await harness(audience);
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
    const { channel, commit, requests } = await harness("private", true);
    await commit(requested("c_1"), ...started("c_1", "t_1"));
    expect(requests).toEqual([]);
    expect(channel.state.taskCards).toEqual({});
  });

  it("renders a superseded subagent task cancellation reason", async () => {
    const { commit, requests } = await harness("private");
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
    );
    expect(JSON.stringify(requests.at(-1)?.body.blocks)).toContain(
      "Stopped when a new message arrived",
    );
  });
});

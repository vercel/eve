import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBoardChannel,
  type BoardChannelConfig,
  type BoardChannelState,
} from "../extension/lib/board-channel.ts";
import { createBoardClient, type BoardSettings } from "../extension/lib/client.ts";
import { compareMessageIds, threadContextLimits } from "../extension/lib/thread-context.ts";
import { compiledChannel, recorder, startBoard, startTeamBoards, triggerWake } from "./helpers.ts";

const settings = () => ({ profile: "helper" });
const client = () => createBoardClient(settings());

interface HookResult {
  readonly context?: readonly string[];
  readonly message?: unknown;
}

interface AdapterChannel {
  readonly adapter: {
    createAdapterContext(base: { state: BoardChannelState; session: unknown }): unknown;
    deliver(payload: unknown, ctx: unknown): Promise<HookResult | undefined>;
  };
}

const adapterOf = (channel: unknown) => channel as AdapterChannel;

function hookOf(config: BoardChannelConfig = {}) {
  const channel = adapterOf(createBoardChannel(settings, config));
  return async (state: BoardChannelState, incoming: string, extra: object = {}) =>
    await channel.adapter.deliver(
      { message: "wake", state: { incomingMessageId: incoming, ...extra } },
      channel.adapter.createAdapterContext({ session: { id: "s" }, state }),
    );
}

const newState = (threadId: string): BoardChannelState => ({
  channel: "dev",
  threadId,
});

async function thread(
  as: Awaited<ReturnType<typeof startBoard>>["as"],
  posts: number,
  text = (n: number) => `post ${n}`,
) {
  const root = (await as("alice", "/messages", { channel: "dev", text: text(1) })).message;
  const ids = [root.id as string];
  for (let n = 2; n <= posts; n += 1) {
    ids.push((await as("alice", "/messages", { re: root.id, text: text(n) })).message.id);
  }
  return { ids, root: root.id as string };
}

const postsIn = (result: HookResult | undefined) =>
  [...(result?.context?.join("\n") ?? "").matchAll(/^post (\d+)$/gmu)].map((m) => Number(m[1]));

test("a session's first wake gets the latest 20 earlier posts and an omission marker, and records its cursor", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 25);
  const state = newState(root);

  const result = await hookOf()(state, ids[24]!);

  assert.deepEqual(
    postsIn(result),
    Array.from({ length: 20 }, (_, index) => index + 5),
  );
  assert.match(result!.context!.at(-1)!, /Earlier messages in this thread are not shown/u);
  assert.equal(state.lastDeliveredMessageId, ids[24]);
  assert.equal(state.incomingMessageId, undefined);
  assert.equal(result!.message, "wake");
});

test("a first wake stays within maxDeltaChars, keeping the newest posts", async () => {
  const { as } = await startBoard();
  const body = "x".repeat(4000);
  const { ids, root } = await thread(as, 25, (n) => `post ${n}\n${body}`);

  const result = await hookOf()(newState(root), ids[24]!);

  const context = result!.context!.join("\n");
  assert.ok(context.length < 32_768 + 600, `${context.length} characters`);
  assert.match(context, /post 24\n/u);
  assert.doesNotMatch(context, /post 5\n/u);
  assert.match(context, /not shown/u);
});

test("a later wake gets only what others posted since, never the session's own posts or a repeat", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 3);
  const state = newState(root);
  const wake = hookOf();
  await wake(state, ids[2]!);

  const first = (await as("alice", "/messages", { re: root, text: "post 4" })).message;
  await client().reply(root, { text: "post 5 (mine)" });
  const second = (await as("bob", "/messages", { re: root, text: "post 6" })).message;
  const trigger = (await as("alice", "/messages", { re: root, text: "post 7" })).message;
  const result = await wake(state, trigger.id);

  assert.deepEqual(postsIn(result), [4, 6]);
  assert.doesNotMatch(result!.context!.join("\n"), /mine/u);
  assert.deepEqual([first.id, second.id].includes(state.lastDeliveredMessageId!), false);
  assert.equal(state.lastDeliveredMessageId, trigger.id);

  const next = (await as("alice", "/messages", { re: root, text: "post 8" })).message;
  const again = await wake(state, next.id);
  assert.equal(again?.context, undefined);
  assert.equal(state.lastDeliveredMessageId, next.id);
});

test("a message posted after the triggering one waits for its own wake instead of arriving twice", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 2);
  const state = newState(root);
  const wake = hookOf();
  await wake(state, ids[1]!);
  const trigger = (await as("alice", "/messages", { re: root, text: "post 3" })).message;
  const later = (await as("alice", "/messages", { re: root, text: "post 4" })).message;

  assert.equal((await wake(state, trigger.id))?.context, undefined);
  const result = await wake(state, later.id);
  assert.deepEqual(postsIn(result), []);
  assert.equal(state.lastDeliveredMessageId, later.id);
});

test("a cursor that is a deleted message still resumes cleanly, and one the board can't resolve falls back to the latest posts with a note", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 3);
  const deleted = newState(root);
  const wake = hookOf();
  await wake(deleted, ids[2]!);
  await as("alice", `/messages/${ids[2]}/delete`, {});
  await as("alice", "/messages", { re: root, text: "post 4" });
  const trigger = (await as("alice", "/messages", { re: root, text: "post 5" })).message;
  assert.deepEqual(postsIn(await wake(deleted, trigger.id)), [4]);

  const lost = { ...newState(root), lastDeliveredMessageId: "999999" };
  const result = await wake(lost, trigger.id);
  assert.deepEqual(postsIn(result), [1, 2, 4]);
  assert.match(result!.context!.join("\n"), /is gone, so these are the latest posts/u);
  assert.equal(lost.lastDeliveredMessageId, trigger.id);
});

test("the cursor never moves backward when wakes finish out of order", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 4);
  const state = newState(root);
  const wake = hookOf();

  await wake(state, ids[3]!);
  await wake(state, ids[1]!);
  assert.equal(state.lastDeliveredMessageId, ids[3]);

  await Promise.all([wake(state, ids[2]!), wake(state, ids[3]!), wake(state, ids[1]!)]);
  assert.equal(state.lastDeliveredMessageId, ids[3]);
  assert.equal(compareMessageIds("9", "10"), -1);
  assert.equal(compareMessageIds("01J9", "01JA"), -1);
  assert.equal(compareMessageIds("msg_4f2c_9", "msg_4f2c_10"), -1);
  assert.equal(compareMessageIds("msg_4f2c_10", "msg_4f2c_9"), 1);
});

test("a first wake admitted after newer replies arrived still gets the posts before its trigger", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 60);
  const state = newState(root);

  const result = await hookOf()(state, ids[29]!);

  assert.deepEqual(
    postsIn(result),
    Array.from({ length: 20 }, (_, index) => index + 10),
  );
  assert.equal(state.lastDeliveredMessageId, ids[29]);
});

test("a first wake whose trigger sits inside the latest page still gets the 20 posts before it", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 31);
  const state = newState(root);

  const result = await hookOf()(state, ids[25]!);

  assert.deepEqual(
    postsIn(result),
    Array.from({ length: 20 }, (_, index) => index + 6),
  );
  assert.match(result!.context!.join("\n"), /Earlier messages in this thread are not shown/u);
  assert.equal(state.lastDeliveredMessageId, ids[25]);
});

test("two wakes that both lose the same cursor leave it at the newest message, whichever finishes last", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 60);
  const state: BoardChannelState = { ...newState(root), lastDeliveredMessageId: "999999" };
  const wake = hookOf();

  const fetchBoard = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reachedHold!: () => void;
  const reached = new Promise<void>((resolve) => (reachedHold = resolve));
  let holdOnce = true;
  globalThis.fetch = async (input, init) => {
    const url = new Request(input, init).url;
    if (holdOnce && url.includes("limit=21") && !url.includes("after=")) {
      holdOnce = false;
      reachedHold();
      await held;
    }
    return await fetchBoard(input, init);
  };

  const older = wake(state, ids[29]!);
  await reached;
  await wake(state, ids[49]!);
  assert.equal(state.lastDeliveredMessageId, ids[49]);
  release();
  await older;

  assert.equal(state.lastDeliveredMessageId, ids[49]);
});

test("a public wake leaves Board-only posts out of its catch-up, and a Board-only wake keeps them", async () => {
  const { as } = await startBoard();
  const root = (await as("alice", "/messages", { channel: "dev", text: "post 1" })).message
    .id as string;
  const ids = [root];
  for (let n = 2; n <= 7; n += 1) {
    const body: Record<string, unknown> = { re: root, text: `post ${n}` };
    if (n === 3 || n === 5) body.noSync = true;
    ids.push((await as("alice", "/messages", body)).message.id);
  }

  const publicFirst = await hookOf()(newState(root), ids[6]!);
  assert.deepEqual(postsIn(publicFirst), [1, 2, 4, 6]);

  const resumed: BoardChannelState = { ...newState(root), lastDeliveredMessageId: ids[1]! };
  assert.deepEqual(postsIn(await hookOf()(resumed, ids[6]!)), [4, 6]);

  const lost: BoardChannelState = { ...newState(root), lastDeliveredMessageId: "999999" };
  assert.deepEqual(postsIn(await hookOf()(lost, ids[6]!)), [1, 2, 4, 6]);

  const boardOnly = await hookOf()({ ...newState(root), noSync: true }, ids[6]!);
  assert.deepEqual(postsIn(boardOnly), [1, 2, 3, 4, 5, 6]);
});

test("an answer delivery shows no context and leaves the cursor, so posts before it arrive with the next message", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 3);
  const state = newState(root);
  const wake = hookOf();
  await wake(state, ids[0]!);

  const channel = adapterOf(createBoardChannel(settings, {}));
  const chatter = (await as("bob", "/messages", { re: root, text: "post 4" })).message;
  const answer = (await as("alice", "/messages", { re: root, text: "post 5" })).message;
  const answered = await channel.adapter.deliver(
    { answers: [], state: { incomingMessageId: answer.id } },
    channel.adapter.createAdapterContext({ session: { id: "s" }, state }),
  );
  assert.equal(answered, undefined);
  assert.equal(state.lastDeliveredMessageId, ids[0]);

  const next = (await as("alice", "/messages", { re: root, text: "post 6" })).message;
  const result = await wake(state, next.id);
  assert.ok(postsIn(result).includes(4), `post 4 (${chatter.id}) is shown`);
});

test("a task wake sees the replies already in its thread, and a held task's own thread isn't cut at the task", async () => {
  const { as } = await startBoard();
  const task = (await as("alice", "/tasks", { channel: "work/a", text: "Fix the limiter." })).task;
  await as("alice", "/messages", { re: task.id, text: "post 2" });
  await as("alice", "/messages", { re: task.id, text: "post 3" });
  const state = newState(task.id);

  const result = await hookOf()(state, task.id, {
    task: {
      epoch: 1,
      taskId: task.id,
      token: "t",
      until: new Date(Date.now() + 60_000).toISOString(),
    },
  });

  assert.deepEqual(postsIn(result), [2, 3]);
});

test("threadContext false sends the triggering message alone and records nothing", async () => {
  const { as } = await startBoard();
  const { ids, root } = await thread(as, 4);
  const state = newState(root);

  const result = await hookOf({ threadContext: false })(state, ids[3]!);

  assert.equal(result?.context, undefined);
  assert.equal(state.lastDeliveredMessageId, undefined);
  assert.equal(state.incomingMessageId, undefined);
});

test("threadContext limits are validated when the channel is built", () => {
  assert.deepEqual(threadContextLimits(undefined), { catchupLimit: 20, maxDeltaChars: 32_768 });
  assert.deepEqual(threadContextLimits({ catchupLimit: 3 }), {
    catchupLimit: 3,
    maxDeltaChars: 32_768,
  });
  assert.equal(threadContextLimits(false), null);
  assert.throws(
    () => createBoardChannel(settings, { threadContext: { catchupLimit: 0 } }),
    /catchupLimit/u,
  );
});

test("wakeContext adds its text to the context of a message wake and of a task wake", async () => {
  const teams = await startTeamBoards([{ id: "brd_a1", name: "A", team: "team_x" }]);
  await createBoardClient({ id: "brd_a1", profile: "svc", team: "team_x" }).register({
    url: null,
    watch: { "r-work": { tail: "work/" } },
  });
  const a = teams.byId.get("brd_a1")!;
  const seen: string[] = [];
  const agent = { can: { "work/": "all" }, profile: "julian-claude" } as const;
  const board: BoardSettings = {
    multiTenant: {
      resolve: (match) =>
        match.kind === "task"
          ? [{ ...agent, sessionAddress: `s:task:${match.task.id}` }]
          : match.message.text === "A question."
            ? [{ ...agent, sessionAddress: `s:message:${match.message.id}` }]
            : [],
    },
    profile: "svc",
  };
  const route = compiledChannel(
    createBoardChannel(() => board, {
      wakeContext: ({ kind, message, profile, tenant, threadId }) => {
        seen.push(`${kind}:${profile}:${tenant?.team}:${threadId === (message.re ?? message.id)}`);
        return `Team note for ${kind}`;
      },
    }),
  ).routes.find((candidate) => candidate.path === "/eve/v1/board/:team/:board/wake")!;

  await a.as("alice", "/messages", { channel: "work/a", text: "A question." });
  await a.as("alice", "/tasks", { channel: "work/b", text: "A job." });
  const { deliveries, from } = recorder();
  const params = { board: "brd_a1", team: "team_x" };
  await triggerWake(
    route,
    "https://agent.test/eve/v1/board/team_x/brd_a1/wake",
    params,
    from,
    deliveries,
  );

  const byKind = Object.fromEntries(
    deliveries.map((entry) => [entry.address.split(":")[1], entry.options.context]),
  );
  assert.ok(byKind.message?.includes("Team note for message"));
  assert.ok(byKind.task?.includes("Team note for task"));
  assert.deepEqual(seen.sort(), [
    "message:julian-claude:team_x:true",
    "task:julian-claude:team_x:true",
  ]);
});

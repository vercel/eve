import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ChannelFrom } from "eve/channels";
import { ForbiddenError, localDev } from "eve/channels/auth";
import { emptySessionView, foldEvents } from "eve/events";

import {
  createBoardChannel,
  drainMatches,
  endRenewal,
  keepBoardClaim,
  renewDuringCall,
  settleAfterCall,
  type BoardChannelState,
} from "../extension/lib/board-channel.ts";
import {
  createBoardClaimsHook,
  readSessionClaim,
  tagBoardSettlement,
} from "../extension/lib/claims.ts";
import { createBoardClient } from "../extension/lib/client.ts";
import {
  defineBoardClaimTaskTool,
  defineBoardCompleteTaskTool,
  defineBoardReplyTool,
} from "../extension/lib/tools.ts";
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import { recorder, runTool, startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });
const client = () => createBoardClient(settings());

interface CompiledBoardChannel {
  readonly routes: readonly {
    readonly method: string;
    readonly path: string;
    handler(
      request: Request,
      args: {
        from: ChannelFrom<BoardChannelState>;
        params?: Readonly<Record<string, string>>;
        waitUntil(promise: Promise<unknown>): void;
      },
    ): Promise<Response>;
  }[];
  receive(
    input: { message: string; target: { channel: string; text: string } },
    ctx: { from: ChannelFrom<BoardChannelState> },
  ): Promise<unknown>;
  readonly adapter: {
    createAdapterContext(base: { state: BoardChannelState; session: unknown }): unknown;
    deliver(payload: unknown, ctx: unknown): Promise<void>;
    readonly instrumentation: { metadata(state: BoardChannelState): Record<string, unknown> };
  };
}

const compiledOf = (channel: unknown) => channel as CompiledBoardChannel;
const compiled = () => compiledOf(createBoardChannel(settings));

const emptyState = (): BoardChannelState => ({
  channel: null,
  task: null,
  threadId: null,
});

function viewWithCall(callId: string, name: string) {
  return foldEvents(emptySessionView(), [
    {
      data: { callId, capability: { kind: "tool", name }, owner: { kind: "turn", turnId: "t-1" } },
      meta: { at: new Date().toISOString(), position: { index: 0, line: 1 } },
      type: "call.requested",
    },
  ] as never);
}

async function claimedTask(
  as: (person: string, path: string, body?: unknown) => Promise<any>,
  lease = 300,
) {
  const task = (await as("alice", "/tasks", { channel: "work/a", text: "Fix the limiter." })).task;
  const claim = await client().claimReady({
    channel: "work/",
    from: ["vercel:user:alice"],
    lease,
  });
  assert.ok(claim !== null);
  const { task: _root, ...held } = claim;
  const state: BoardChannelState = { channel: "work/a", task: held, threadId: task.id };
  return { state, task };
}

function noteRecorder() {
  const notes: string[] = [];
  const board = {
    async reply(input: { readonly text: string }) {
      notes.push(input.text);
      return {};
    },
  };
  return { board: board as never, notes };
}

test("the wake route answers at once and drains matches in the background, one drain at a time", async () => {
  const { as } = await startBoard();
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-wake01",
    instructions: "Summarize it.",
    tail: "incidents",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const posted = (await as("alice", "/messages", { channel: "incidents", text: "Down." })).message;
  const { deliveries, from } = recorder();
  const wake = compiled().routes.find((route) => route.path === "/eve/v1/board/wake")!;
  const request = () => new Request("https://agent.test/eve/v1/board/wake", { method: "POST" });

  const pending: Promise<unknown>[] = [];
  const args = { from, waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };
  const first = await wake.handler(request(), args);
  const second = await wake.handler(request(), args);
  assert.deepEqual(
    [wake.method, first.status, second.status, pending.length],
    ["POST", 202, 202, 1],
  );
  await Promise.all(pending);
  for (let attempt = 0; attempt < 10 && deliveries.length === 0; attempt += 1) {
    pending.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 25));
    await wake.handler(request(), args);
    await Promise.all(pending);
  }

  assert.deepEqual(
    deliveries.map((entry) => [entry.address, entry.message, entry.options.state?.watch]),
    [[`w-wake01:thread:${posted.thread}`, "Down.", "w-wake01"]],
  );
});

test("the default channel also serves legacy POST /board/wake, and a custom route replaces both", async () => {
  const { as } = await startBoard();
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-legacy",
    instructions: "Summarize it.",
    tail: "incidents",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const posted = (await as("alice", "/messages", { channel: "incidents", text: "Legacy wake." }))
    .message;
  const { deliveries, from } = recorder();
  const defaultRoutes = compiled().routes;
  assert.deepEqual(
    defaultRoutes.map((route) => `${route.method} ${route.path}`),
    ["POST /eve/v1/board/wake", "POST /eve/v1/board/:board/wake", "POST /board/wake"],
  );
  const legacy = defaultRoutes.find((route) => route.path === "/board/wake")!;
  const pending: Promise<unknown>[] = [];
  const args = { from, waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };
  for (let attempt = 0; attempt < 10 && deliveries.length === 0; attempt += 1) {
    pending.length = 0;
    const response = await legacy.handler(
      new Request("https://agent.test/board/wake", { method: "POST" }),
      args,
    );
    assert.equal(response.status, 202);
    await Promise.all(pending);
    if (deliveries.length === 0) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(
    deliveries.map((entry) => entry.address),
    [`w-legacy:thread:${posted.thread}`],
  );

  const customFromSettings = compiledOf(
    createBoardChannel(() => ({ ...settings(), route: "/eve/v1/team-board/" })),
  );
  assert.deepEqual(
    customFromSettings.routes.map((route) => `${route.method} ${route.path}`),
    ["POST /eve/v1/team-board/wake", "POST /eve/v1/team-board/:board/wake"],
  );
});

test("deliver records the turn's message and claim, and metadata never carries the claim token", async () => {
  await startBoard();
  const channel = compiled();
  const state = emptyState();
  const ctx = channel.adapter.createAdapterContext({ session: { id: "s-1" }, state });
  const until = new Date(Date.now() + 300_000).toISOString();
  await channel.adapter.deliver(
    {
      state: {
        noSync: true,
        task: { epoch: 1, taskId: "t-1", token: "claim-token-123", until },
      },
    },
    ctx,
  );

  assert.deepEqual([state.noSync, state.task?.taskId], [true, "t-1"]);
  const metadata = channel.adapter.instrumentation.metadata(state);
  assert.deepEqual(metadata.boardTask, { channel: null, id: "t-1", until });
  assert.doesNotMatch(JSON.stringify(metadata), /claim-token-123/u);
});

test("receive starts a board thread and sends the message to its session", async () => {
  await startBoard();
  const { deliveries, from } = recorder();
  await compiled().receive(
    { message: "Check the deploy.", target: { channel: "dev", text: "Deploy check" } },
    { from },
  );

  const [summary] = await client().threads({ channel: "dev", limit: 1 });
  assert.equal(summary?.message.text, "Deploy check");
  assert.deepEqual(
    deliveries.map((entry) => [entry.address, entry.message]),
    [[`helper:thread:${summary?.message.thread}`, "Check the deploy."]],
  );
});

test("only a settle tool's tagged call settles the held task and arbitrary tools cannot spoof it", async () => {
  const { as } = await startBoard();
  const { state, task } = await claimedTask(as);
  const { board, notes } = noteRecorder();
  const untaggedOutput = { result: "Fixed in #12.", settled: "completed", task: task.id };

  await settleAfterCall(client(), { board, state }, viewWithCall("c-1", "board__post"), {
    callId: "c-1",
    outcome: "completed",
    output: untaggedOutput,
  });
  assert.notEqual(state.task, null);
  assert.equal((await client().thread(task.id)).message.task?.state, "claimed");

  await settleAfterCall(client(), { board, state }, viewWithCall("c-1b", "board__complete_task"), {
    callId: "c-1b",
    outcome: "completed",
    output: untaggedOutput,
  });
  assert.notEqual(state.task, null);
  assert.equal((await client().thread(task.id)).message.task?.state, "claimed");

  await settleAfterCall(
    client(),
    { board, state },
    viewWithCall("c-1c", "custom__untrusted_json"),
    {
      callId: "c-1c",
      outcome: "completed",
      output: tagBoardSettlement({ result: "Spoofed.", settled: "completed", task: task.id }),
    },
  );
  assert.notEqual(state.task, null);
  assert.equal((await client().thread(task.id)).message.task?.state, "claimed");

  const toolOutput = await runTool(
    defineBoardCompleteTaskTool(settings),
    { result: "Fixed in #12." },
    {
      callId: "c-2",
      metadata: { boardTask: { id: task.id, until: state.task!.until } },
    },
  );
  await settleAfterCall(client(), { board, state }, viewWithCall("c-2", "board__complete_task"), {
    callId: "c-2",
    outcome: "completed",
    output: toolOutput,
  });
  assert.equal(state.task, null);
  assert.equal((await client().thread(task.id)).message.task?.state, "completed");
  assert.deepEqual(notes, []);
});

test("a settlement the board refuses drops the claim and says so in the thread", async () => {
  const { as } = await startBoard();
  const { state, task } = await claimedTask(as);
  const { board, notes } = noteRecorder();

  await settleAfterCall(client(), { board, state }, viewWithCall("c-1", "board__complete_task"), {
    callId: "c-1",
    outcome: "completed",
    output: tagBoardSettlement({ result: "x".repeat(1_500), settled: "completed", task: task.id }),
  });

  assert.equal(state.task, null);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /couldn't mark task #\d+ completed on the board/u);
});

function unavailable(path: string, times: number) {
  const boardFetch = globalThis.fetch;
  let failed = 0;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (failed < times && new URL(request.url).pathname.endsWith(path)) {
      failed += 1;
      return Response.json(
        { error: { code: "unavailable", message: "Try again." } },
        { status: 503 },
      );
    }
    return await boardFetch(request);
  };
  return { failures: () => failed };
}

const completed = (task: string) => ({
  callId: "c-1",
  outcome: "completed",
  output: tagBoardSettlement({ result: "Done.", settled: "completed", task }),
});

test("a settlement retries while the board is briefly unavailable", async () => {
  const { as } = await startBoard();
  const { state, task } = await claimedTask(as);
  const { board, notes } = noteRecorder();
  const outage = unavailable(`/tasks/${task.id}/complete`, 1);

  await settleAfterCall(
    client(),
    { board, state },
    viewWithCall("c-1", "board__complete_task"),
    completed(task.id),
  );

  assert.equal(outage.failures(), 1);
  assert.equal((await client().thread(task.id)).message.task?.state, "completed");
  assert.deepEqual(notes, []);
});

test("a settlement gives up after a few tries and says so in the thread", async () => {
  const { as } = await startBoard();
  const { state, task } = await claimedTask(as);
  const { board, notes } = noteRecorder();
  const outage = unavailable(`/tasks/${task.id}/complete`, Number.POSITIVE_INFINITY);

  await settleAfterCall(
    client(),
    { board, state },
    viewWithCall("c-1", "board__complete_task"),
    completed(task.id),
  );

  assert.equal(outage.failures(), 3);
  assert.equal(state.task, null);
  assert.match(notes[0] ?? "", /Its claim runs out within five minutes/u);
  assert.equal((await client().thread(task.id)).message.task?.state, "claimed");
});

test("turn and call events renew a claim in full unless it was renewed in the last minute", async () => {
  const { as, calls } = await startBoard();
  const { state, task } = await claimedTask(as);
  const leftFor = (ms: number) => new Date(Date.now() + ms).toISOString();

  state.task = { ...state.task!, until: leftFor(101_000) };
  for (let call = 0; call < 10; call += 1) await keepBoardClaim(client(), state);
  assert.equal(renewalsOf(calls, task.id), 1, "101 seconds left is renewed, then it is fresh");
  assert.ok(Date.parse(state.task!.until) - Date.now() > 240_000);

  state.task = { ...state.task!, until: leftFor(300_000 - 59_000) };
  await keepBoardClaim(client(), state);
  assert.equal(renewalsOf(calls, task.id), 1);

  state.task = { ...state.task!, until: leftFor(300_000 - 61_000) };
  await keepBoardClaim(client(), state);
  assert.equal(renewalsOf(calls, task.id), 2);
});

test("a claim near the end of its lease is renewed", async () => {
  const { as } = await startBoard();
  const { state } = await claimedTask(as);
  const soon = new Date(Date.now() + 10_000).toISOString();
  state.task = { ...state.task!, until: soon };

  await keepBoardClaim(client(), state);

  assert.ok(state.task !== null && Date.parse(state.task.until) > Date.parse(soon));
});

function fakeIntervals(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const schedule = globalThis.setInterval;
  const callbacks: Promise<unknown>[] = [];
  const interval = t.mock.method(
    globalThis,
    "setInterval",
    (callback: (...args: unknown[]) => unknown, delay?: number, ...args: unknown[]) =>
      schedule(() => {
        callbacks.push(Promise.resolve(callback(...args)));
      }, delay),
  );
  t.after(() => interval.mock.restore());
  return async (times = 1) => {
    for (let step = 0; step < times; step += 1) {
      t.mock.timers.tick(30_000);
      await Promise.all(callbacks.splice(0));
    }
  };
}

const renewalsOf = (calls: readonly string[], task: string) =>
  calls.filter((call) => call === `POST /tasks/${task}/renew`).length;

test("on a board that caps leases at five minutes, a running call renews a claim in its last third once, with one timer for parallel calls", async (t) => {
  const { as, calls } = await startBoard({ leaseCap: 300 });
  const { state, task } = await claimedTask(as, 100);
  const tick = fakeIntervals(t);
  const leased = state.task!.until;

  renewDuringCall(client, state, "c-1");
  renewDuringCall(client, state, "c-2");
  await tick();
  assert.equal(renewalsOf(calls, task.id), 1);
  endRenewal(state, "c-1");
  assert.ok(Date.parse(state.task!.until) > Date.parse(leased));
  assert.ok(Date.parse(state.task!.until) - Date.now() > 240_000);
  await tick(6);
  assert.equal(renewalsOf(calls, task.id), 1, "a fresh five minute lease is not renewed again");
  await tick();
  assert.equal(renewalsOf(calls, task.id), 2, "it renews once under 100 seconds are left");
  endRenewal(state, "c-2");
  await tick();
  assert.equal(renewalsOf(calls, task.id), 2);
});

test("a running call leaves a claim with most of its lease left alone", async (t) => {
  const { as, calls } = await startBoard();
  const { state, task } = await claimedTask(as);
  const tick = fakeIntervals(t);

  renewDuringCall(client, state, "c-1");
  await tick();
  await tick();
  endRenewal(state, "c-1");

  assert.equal(renewalsOf(calls, task.id), 0);
});

test("a lost claim stops renewing and clears the session's claim when the call settles", async (t) => {
  const { as, calls } = await startBoard({ leaseCap: 300 });
  const { state, task } = await claimedTask(as, 100);
  const tick = fakeIntervals(t);
  const claim = state.task!;
  await client().held(claim).release();

  renewDuringCall(client, state, "c-1");
  await tick();
  await tick();
  assert.equal(renewalsOf(calls, task.id), 1);
  endRenewal(state, "c-1");
  assert.equal(state.task, null);
});

test("settling the task while another call runs stops renewing its claim", async (t) => {
  const { as, calls } = await startBoard({ leaseCap: 300 });
  const { state, task } = await claimedTask(as);
  const tick = fakeIntervals(t);
  const { board } = noteRecorder();

  renewDuringCall(client, state, "c-long");
  renewDuringCall(client, state, "c-done");
  endRenewal(state, "c-done");
  await settleAfterCall(
    client(),
    { board, state },
    viewWithCall("c-done", "board__complete_task"),
    {
      callId: "c-done",
      outcome: "completed",
      output: tagBoardSettlement({ result: "Done.", settled: "completed", task: task.id }),
    },
  );
  await tick();
  endRenewal(state, "c-long");

  assert.equal(state.task, null);
  assert.equal(renewalsOf(calls, task.id), 0);
});

test("the end of a turn stops renewing even with a call still open", async (t) => {
  const { as, calls } = await startBoard();
  const { state, task } = await claimedTask(as);
  const tick = fakeIntervals(t);

  renewDuringCall(client, state, "c-1");
  endRenewal(state);
  await tick();
  assert.equal(renewalsOf(calls, task.id), 0);
  assert.notEqual(state.task, null);
});

test("release_task is never settled by the board channel for watch-claimed tasks", async () => {
  const { as } = await startBoard();
  const { state, task } = await claimedTask(as);
  const { board, notes } = noteRecorder();

  await settleAfterCall(client(), { board, state }, viewWithCall("c-1", "board__release_task"), {
    callId: "c-1",
    outcome: "completed",
    output: { settled: "released", task: task.id },
  });

  assert.notEqual(state.task, null);
  assert.equal((await client().thread(task.id)).message.task?.state, "claimed");
  assert.deepEqual(notes, []);
});

test("drainMatches sets schedule_id and self_schedule on self-scheduled wakes, only schedule_id on other actors' schedules, and never self_schedule on claim dispatches", async () => {
  const { as } = await startBoard();
  const board = client();
  await createWatch({
    action: { type: "converse" },
    client: board,
    id: "w-sched1",
    instructions: "Handle check-ins.",
    tail: "incidents",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  await createWatch({
    action: { queue: { channel: "work/", from: ["vercel:user:alice"] }, type: "claim" },
    client: board,
    id: "w-claim1",
    instructions: "Work the claimed task.",
    tail: "work/",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });

  const root = await board.post("incidents", { text: "Watching CI." });
  const soon = new Date(Date.now() + 30).toISOString();
  const selfSched = await board.schedule(
    { re: root.id },
    { at: soon, noSync: true, text: "Self check-in." },
  );
  const aliceSched = (
    await as("alice", "/schedules", {
      at: soon,
      noSync: true,
      re: root.id,
      text: "Alice check-in.",
    })
  ).schedule;
  await as("alice", "/tasks", { channel: "work/a", text: "Claimed task." });

  const { deliveries, from } = recorder();
  for (let pull = 0; pull < 40 && deliveries.length < 3; pull += 1) {
    await drainMatches({ from, settings: settings(), wait: 25 });
    if (deliveries.length < 3) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const byText = new Map(deliveries.map((entry) => [entry.message, entry]));
  const selfDelivery = byText.get("Self check-in.");
  const aliceDelivery = byText.get("Alice check-in.");
  const claimDelivery = byText.get("Claimed task.");

  assert.ok(selfDelivery, "self-scheduled wake should be delivered");
  assert.equal(selfDelivery.options.auth?.attributes.schedule_id, selfSched.id);
  assert.equal(selfDelivery.options.auth?.attributes.self_schedule, "true");

  assert.ok(aliceDelivery, "other actor's scheduled wake should be delivered");
  assert.equal(aliceDelivery.options.auth?.attributes.schedule_id, aliceSched.id);
  assert.equal("self_schedule" in (aliceDelivery.options.auth?.attributes ?? {}), false);

  assert.ok(claimDelivery, "claim dispatch should be delivered");
  assert.equal("self_schedule" in (claimDelivery.options.auth?.attributes ?? {}), false);
});

test("the claims hook renews a tool-claimed task across parallel calls, clears it when lost, and recovers if its board disappears", async (t) => {
  const { as, calls } = await startBoard({ leaseCap: 300 });
  const { task } = await as("alice", "/tasks", { channel: "work/a", text: "Fix the cache." });
  const tick = fakeIntervals(t);

  await runTool(
    defineBoardClaimTaskTool(settings),
    { id: String(task.id) },
    { callId: "cl1", channelKind: "channel:slack" },
  );
  const initialUntil = readSessionClaim()!.claim.until;
  let currentSettings: Record<string, unknown> = settings();
  const hook = createBoardClaimsHook(() => currentSettings as ReturnType<typeof settings>);
  const events = hook.events as Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void> | void
  >;

  await events["call.started"]!({ data: { callId: "c-1" } }, {});
  await events["call.started"]!({ data: { callId: "c-2" } }, {});
  await tick(7);
  assert.equal(renewalsOf(calls, String(task.id)), 1);
  await events["call.settled"]!({ data: { callId: "c-1" } }, {});
  assert.ok(Date.parse(readSessionClaim()!.claim.until) > Date.parse(initialUntil));
  await events["call.settled"]!({ data: { callId: "c-2" } }, {});

  const heldClaim = readSessionClaim()!.claim;
  await client().held(heldClaim).release();
  await tick(3);
  await events["call.started"]!({ data: { callId: "c-3", taskId: "sub-1" } }, {});
  assert.equal(readSessionClaim(), null);
  await events["turn.settled"]!({}, {});

  await runTool(
    defineBoardClaimTaskTool(settings),
    { id: String(task.id) },
    { callId: "cl2", channelKind: "channel:slack" },
  );
  assert.notEqual(readSessionClaim(), null);
  currentSettings = {
    boards: { renamed: { name: "other" } },
    profile: "helper",
  };
  await events["turn.started"]!({}, {});
  assert.equal(readSessionClaim(), null);
});

test("omitReply updates the inbound context guidance", async () => {
  const { formatBoardContext, formatTaskContext } = await import("../extension/lib/inbound.ts");
  const sample = {
    id: "msg_1",
    re: null,
    thread: "msg_1",
    channel: "general",
    text: "hello",
    author: { kind: "person", handle: "ada" },
    by: { actor: "user:1", principal: "user:1", profile: null },
    attachments: [],
    labels: {},
  } as never;

  const defaultBoard = formatBoardContext(sample);
  assert.match(defaultBoard, /Your final message is posted as your reply/);

  const explicitBoard = formatBoardContext(sample, undefined, { omitReply: true });
  assert.doesNotMatch(explicitBoard, /Your final message is posted/);
  assert.match(explicitBoard, /not posted automatically; use a board tool to reply/);

  const explicitTask = formatTaskContext({ task: sample } as never, undefined, { omitReply: true });
  assert.doesNotMatch(explicitTask, /Your final message is posted/);
  assert.match(explicitTask, /not posted automatically; use a board tool to reply/);
  assert.match(explicitTask, /release_task/);

  const fixedWatchTask = formatTaskContext({ task: sample } as never, undefined, {
    allowRelease: false,
    omitReply: true,
  });
  assert.doesNotMatch(fixedWatchTask, /release_task/);
  assert.match(fixedWatchTask, /complete_task.*block_task.*fail_task/u);
});

type EventHandler = (event: unknown, ctx: unknown) => Promise<void>;

interface EventCompiledChannel {
  readonly adapter: Record<string, unknown> & {
    createAdapterContext(base: { state: BoardChannelState; session: unknown }): object;
  };
}

function inEveContext<T>(run: () => Promise<T>): Promise<T> {
  const storage = (globalThis as { __eve_globals__?: Map<string, any> }).__eve_globals__?.get(
    "eve.context-storage",
  );
  const context = {
    get: () => undefined,
    require: () => ({
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "t-1", sequence: 1 },
    }),
  };
  return storage.run({ context }, run);
}

async function startReplyThread(omitReply: boolean) {
  const { calls } = await startBoard();
  const root = await client().post("general", { text: "Hello agent." });
  const channel = createBoardChannel(() => ({
    omitReply,
    profile: "helper",
  })) as never as EventCompiledChannel;
  const state: BoardChannelState = { channel: "general", task: null, threadId: root.id };
  const adapterCtx = channel.adapter.createAdapterContext({ session: {}, state });
  const emit = (type: string, data: unknown) =>
    inEveContext(
      async () =>
        await (channel.adapter[type] as EventHandler)(
          { data, type },
          { ...adapterCtx, view: emptySessionView() },
        ),
    );
  const texts = async () =>
    (await client().thread(root.id)).replies.map((message: { text: string }) => message.text);
  return { calls, emit, root, texts };
}

const finalReply = { kind: "text", phase: "reply", value: "Final answer." };
const typingCalls = (calls: readonly string[]) => calls.filter((call) => /typing/u.test(call));

test("by default the final reply is posted to the thread", async () => {
  const { emit, texts } = await startReplyThread(false);
  await emit("content.completed", finalReply);
  assert.deepEqual(await texts(), ["Final answer."]);
});

test("with omitReply the final reply is not posted, typing still shows, and failure notices post", async () => {
  const { calls, emit, texts } = await startReplyThread(true);
  await emit("call.requested", {
    callId: "c-1",
    capability: { kind: "tool", label: "Reading the cache", name: "read" },
    owner: { kind: "turn", turnId: "t-1" },
  });
  await emit("content.completed", finalReply);
  assert.equal(typingCalls(calls).length > 0, true);
  assert.deepEqual(await texts(), []);
  await emit("turn.settled", { error: { code: "x", message: "boom" }, outcome: "failed" });
  assert.equal((await texts()).length, 1);
});

test("with omitReply an explicit reply posts once and the final message adds no duplicate", async () => {
  const { emit, root, texts } = await startReplyThread(true);
  await runTool(
    defineBoardReplyTool(() => ({ profile: "helper" })),
    { id: root.id, text: "Explicit answer." },
    { callId: "r1" },
  );
  await emit("content.completed", { kind: "text", phase: "reply", value: "Explicit answer." });
  assert.deepEqual(await texts(), ["Explicit answer."]);
});

test("wake routes allow unauthenticated requests by default for Vercel Board deliveries", async () => {
  await startBoard();
  const channel = compiledOf(createBoardChannel(settings));
  const wake = channel.routes.find((route) => route.path === "/eve/v1/board/wake")!;
  const pending: Promise<unknown>[] = [];
  const response = await wake.handler(
    new Request("https://agent.test/eve/v1/board/wake", { method: "POST" }),
    { from: recorder().from, waitUntil: (promise) => void pending.push(promise) },
  );
  assert.equal(response.status, 202);
  await Promise.all(pending);
});

test("explicit wakeAuth rejects unauthenticated external requests with 401 without waking or enumerating boards", async () => {
  const { calls } = await startBoard();
  let acceptCalls = 0;
  const channel = compiledOf(
    createBoardChannel(
      () => ({
        boards: { "*": false, alpha: { name: "alpha", url: process.env.BOARD_URL! } },
        multiTenant: {
          accept: () => {
            acceptCalls += 1;
            return true;
          },
        },
        profile: "helper",
      }),
      { wakeAuth: localDev() },
    ),
  );
  const { from } = recorder();
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
  const { routes } = channel;

  const cases: readonly {
    readonly path: string;
    readonly url: string;
    readonly params?: Readonly<Record<string, string>>;
  }[] = [
    { path: "/eve/v1/board/wake", url: "https://agent.test/eve/v1/board/wake" },
    {
      path: "/eve/v1/board/:board/wake",
      url: "https://agent.test/eve/v1/board/alpha/wake",
      params: { board: "alpha" },
    },
    {
      path: "/eve/v1/board/:board/wake",
      url: "https://agent.test/eve/v1/board/missing/wake",
      params: { board: "missing" },
    },
    { path: "/board/wake", url: "https://agent.test/board/wake" },
    {
      path: "/eve/v1/board/:team/:board/wake",
      url: "https://agent.test/eve/v1/board/team_x/brd_a1/wake",
      params: { board: "brd_a1", team: "team_x" },
    },
  ];

  const callsBefore = calls.length;
  for (const entry of cases) {
    const route = routes.find((candidate) => candidate.path === entry.path)!;
    const response = await route.handler(new Request(entry.url, { method: "POST" }), {
      from,
      params: entry.params,
      waitUntil,
    });
    assert.equal(response.status, 401, entry.url);
  }
  assert.equal(pending.length, 0);
  assert.equal(acceptCalls, 0);
  assert.equal(calls.length, callsBefore);
});

test("explicit wakeAuth allows matching callers and returns 403 on ForbiddenError", async () => {
  await startBoard();
  const previousEveDev = process.env.EVE_DEV;
  process.env.EVE_DEV = "1";
  try {
    const channel = compiledOf(
      createBoardChannel(() => ({
        ...settings(),
        wakeAuth: [localDev()],
      })),
    );
    const wake = channel.routes.find((route) => route.path === "/eve/v1/board/wake")!;
    const { from } = recorder();
    const pending: Promise<unknown>[] = [];
    const args = { from, waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };

    const localResponse = await wake.handler(
      new Request("http://127.0.0.1:3000/eve/v1/board/wake", { method: "POST" }),
      args,
    );
    assert.equal(localResponse.status, 202);
    await Promise.all(pending);

    const crossSite = await wake.handler(
      new Request("http://127.0.0.1:3000/eve/v1/board/wake", {
        headers: { origin: "https://other.example" },
        method: "POST",
      }),
      args,
    );
    assert.equal(crossSite.status, 401);

    const externalHost = await wake.handler(
      new Request("https://agent.test/eve/v1/board/wake", { method: "POST" }),
      args,
    );
    assert.equal(externalHost.status, 401);
  } finally {
    if (previousEveDev === undefined) delete process.env.EVE_DEV;
    else process.env.EVE_DEV = previousEveDev;
  }

  const forbiddenChannel = compiledOf(
    createBoardChannel(() => ({
      ...settings(),
      wakeAuth: () => {
        throw new ForbiddenError({ message: "Forbidden wake caller." });
      },
    })),
  );
  const forbiddenWake = forbiddenChannel.routes.find(
    (route) => route.path === "/eve/v1/board/wake",
  )!;
  const forbidden = await forbiddenWake.handler(
    new Request("https://agent.test/eve/v1/board/wake", { method: "POST" }),
    { from: recorder().from, waitUntil: () => undefined },
  );
  assert.equal(forbidden.status, 403);
});

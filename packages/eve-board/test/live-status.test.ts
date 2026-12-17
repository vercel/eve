import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { emptySessionView, foldEvents } from "eve/events";
import {
  createBoardChannel,
  drainMatches,
  liveTyping,
  type BoardChannelState,
  type BoardEventContext,
} from "../extension/lib/board-channel.ts";
import { createBoardClient } from "../extension/lib/client.ts";
import { defineBoardWatchTool } from "../extension/lib/tools.ts";
import { compiledChannel, fakeFrom, runTool, startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });
const TURN_OWNER = { kind: "turn", turnId: "t-1" };

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

const contextStorage = (globalThis as Record<symbol, unknown>)[
  Symbol.for("eve.context-storage")
] as { run<T>(store: { context: unknown }, fn: () => T): T };

const viewRegistry = (globalThis as Record<symbol, unknown>)[
  Symbol.for("eve.session-view-registry.v1")
] as WeakMap<object, { tables: unknown }>;

const tablesOf = (view: object) => viewRegistry.get(view)!.tables;

const runInSession = <T>(sessionId: string, fn: () => T): T => {
  const session = {
    auth: { current: null, initiator: null },
    sessionId,
    turn: { id: "t-1", sequence: 1 },
  };
  const read = (key: { name: string }) => (key.name === "eve.session" ? session : undefined);
  return contextStorage.run({ context: { get: read, require: read } }, fn);
};

function eventContextFor(sessionId: string, state: BoardChannelState) {
  const { session: _session, ...channel } = compiledChannel(
    createBoardChannel(settings),
  ).adapter.createAdapterContext({ session: { id: sessionId }, state }) as BoardEventContext & {
    session?: unknown;
  };
  assert.equal("session" in channel, false);
  return { channel, session: { id: sessionId } };
}

async function liveThread(t: TestContext, options: { typingStatus?: number } = {}) {
  let failing = options.typingStatus;
  const { as } = await startBoard();
  const sent: { lease?: number; status?: string }[] = [];
  const inner = globalThis.fetch;
  let gate: Promise<void> | undefined;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("typing")) {
      const body = await request.clone().json();
      if (gate !== undefined) await gate;
      sent.push(body);
      if (failing !== undefined) {
        return new Response(JSON.stringify({ error: { code: "boom" } }), {
          headers: { "content-type": "application/json" },
          status: failing,
        });
      }
    }
    return await inner(request);
  };
  const root = (await as("alice", "/messages", { channel: "work", text: "hi" })).message;
  const state: BoardChannelState = { channel: "work", threadId: root.id };
  const channel = eventContextFor("s-1", state);
  const compiled = compiledChannel(createBoardChannel(settings)).adapter;
  const dispatch = (type: string, data: unknown, calls: readonly unknown[] = []) =>
    runInSession("s-1", () =>
      (Reflect.get(compiled, type) as Handler)(
        {
          data,
          meta: { at: new Date().toISOString(), position: { index: 0, line: 1 } },
          type,
        },
        {
          ...compiled.createAdapterContext({ session: { id: "s-1" }, state }),
          view: tablesOf(foldEvents(emptySessionView(), calls as never)),
        },
      ),
    );
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.after(async () => await liveTyping.clear(channel));
  const part = (partId: string, kind: string | undefined, delta: string) => ({
    delta,
    partId,
    ...(kind !== undefined && { kind }),
  });
  const requested = (callId: string, owner: unknown) => ({
    data: { callId, capability: { kind: "tool", name: "slow" }, owner },
    meta: { at: new Date().toISOString(), position: { index: 0, line: 1 } },
    type: "call.requested",
  });
  return {
    advance: (ms: number) => void (now += ms),
    failTyping: (status: number | undefined) => void (failing = status),
    progress: async (callId: string, label: string | undefined, calls: readonly unknown[]) =>
      await dispatch("call.progress", { callId, ...(label !== undefined && { label }) }, calls),
    hold: (callId: string) => liveTyping.callStarted(channel, callId),
    release: (callId: string) => liveTyping.callSettled(channel, callId),
    pause: () => {
      let open!: () => void;
      gate = new Promise<void>((resolve) => void (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
    refresh: () => liveTyping.refresh(channel),
    requested,
    sent,
    started: (replyTurn = false) => liveTyping.turnStarted(channel, replyTurn),
    delta: (partId: string, kind: string | undefined, delta: string) =>
      liveTyping.delta(channel, part(partId, kind, delta), "r-1"),
    reasoningDone: (value: string) =>
      liveTyping.completed(channel, { kind: "reasoning", runId: "r-1", value }),
    tool: (capability: { hidden?: boolean; label?: string }, owner: unknown = TURN_OWNER) =>
      dispatch("call.requested", {
        callId: "c-tool",
        capability: { kind: "tool", name: "slow", ...capability },
        owner,
      }),
    settled: () => liveTyping.clear(channel),
    settledInFreshModule: async () => {
      const fresh = await import(`../extension/lib/board-channel.ts?fresh=${Math.random()}`);
      assert.notEqual(fresh.liveTyping, liveTyping, "a second copy of the module");
      await fresh.liveTyping.clear(channel);
    },
    reply: async () => void (await channel.channel.board.reply({ text: "done" })),
    startThread: async () =>
      void (await createBoardClient(settings()).post("work", { text: "elsewhere" })),
    resumed: () => {
      const slice = eventContextFor("s-1", JSON.parse(JSON.stringify(state)) as BoardChannelState);
      return {
        release: (callId: string) => liveTyping.callSettled(slice, callId),
        settled: () => liveTyping.clear(slice),
        tool: (label: string) => liveTyping.show(slice, { text: label }),
      };
    },
    other: () => {
      const slice = eventContextFor("s-2", JSON.parse(JSON.stringify(state)) as BoardChannelState);
      t.after(async () => await liveTyping.clear(slice));
      return {
        hold: (callId: string) => liveTyping.callStarted(slice, callId),
        release: (callId: string) => liveTyping.callSettled(slice, callId),
        settled: () => liveTyping.clear(slice),
        started: () => liveTyping.turnStarted(slice, false),
        tool: (label: string) => liveTyping.show(slice, { text: label }),
      };
    },
  };
}

test("a turn shows Thinking..., the reasoning heading, a tool label, and Writing a reply...", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.delta("p-1", "reasoning", "**Plan**\n\nCheck the cache.");
  await thread.tool({ label: "Reading the cache" });
  await thread.delta("p-2", "text", "x".repeat(100));
  assert.equal(thread.sent.length, 3, "text under 280 characters changes nothing");
  await thread.delta("p-2", undefined, "x".repeat(200));

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Plan" },
    { lease: 60, status: "Reading the cache" },
    { lease: 60, status: "Writing a reply..." },
  ]);
});

test("a hidden capability shows no label", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.tool({ hidden: true, label: "Secret step" });

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }, { lease: 60 }]);
});

test("settling a turn clears the indicator within a second and the next turn starts fresh", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.settled();
  await thread.started();

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 1 },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a reply the agent posts clears the status on the board, so settling sends no second clear", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.tool({ label: "Reading the cache" });
  await thread.reply();
  await thread.settled();

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Reading the cache" },
  ]);
});

test("a status written after the agent's reply is still cleared when the turn settles", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.reply();
  await thread.tool({ label: "Reading the cache" });
  await thread.settled();

  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

test("a post that starts another thread leaves the clear in place", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.startThread();
  await thread.settled();

  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

test("a turn that answers a reply shows no Thinking... but still shows its reasoning", async (t) => {
  const thread = await liveThread(t);

  await thread.started(true);
  assert.deepEqual(thread.sent, []);
  await thread.delta("p-1", "reasoning", "**Checking**\n\nLooking.");

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Checking" }]);
});

test("an event 30 seconds after the last update renews the indicator with the current status", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  thread.advance(29_000);
  await thread.delta("p-1", "text", "hello");
  assert.equal(thread.sent.length, 1);
  thread.advance(1_000);
  await thread.delta("p-1", undefined, " there");

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a failing typing call is logged and never stops the handler", async (t) => {
  const thread = await liveThread(t, { typingStatus: 500 });
  const errors: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void errors.push(String(line)));

  await thread.started();
  await thread.tool({ label: "Reading" });
  await thread.settled();

  assert.equal(thread.sent.length, 3);
  assert.equal(errors.filter((line) => line.includes("board.typing.error")).length, 3);
});

test("a failed typing write does not stop the next event from retrying it", async (t) => {
  const thread = await liveThread(t, { typingStatus: 500 });
  t.mock.method(console, "error", () => undefined);
  await thread.started();
  thread.failTyping(undefined);

  thread.advance(1_000);
  await thread.refresh();

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a call made inside another call shows no label of its own", async (t) => {
  const thread = await liveThread(t);
  await thread.started();

  await thread.tool({ label: "Reading a file" }, { callId: "outer" });

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }]);
});

test("a progress label that arrives within 3 seconds of the last status is held back", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  const calls = [thread.requested("outer", { kind: "turn", turnId: "t-1" })];

  thread.advance(2_999);
  await thread.progress("outer", "Cloning the repo", calls);
  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }]);
  thread.advance(1);
  await thread.progress("outer", "Cloning the repo", calls);

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Cloning the repo" },
  ]);
});

test("after the agent posts a reply the board has cleared the status, so the next event shows it again", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });

  await thread.reply();
  thread.advance(1_000);
  await thread.tool({ label: "Reading the cache" });

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Reading the cache" },
    { lease: 60, status: "Reading the cache" },
  ]);
});

test("a refresh after the agent posts a reply shows the current status again", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });

  await thread.reply();
  thread.advance(1_000);
  await thread.refresh();

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Reading the cache" },
    { lease: 60, status: "Reading the cache" },
  ]);
});

function intervals(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test("a tool's progress label replaces the status, but a nested call's progress does not", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  const calls = [
    thread.requested("outer", { kind: "turn", turnId: "t-1" }),
    thread.requested("inner", { callId: "outer" }),
  ];

  thread.advance(3_000);
  await thread.progress("outer", "Cloning the repo", calls);
  await thread.progress("inner", "Reading a file", calls);
  thread.advance(30_000);
  await thread.progress("outer", undefined, calls);

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Cloning the repo" },
    { lease: 60, status: "Cloning the repo" },
  ]);
});

test("a call that emits nothing keeps the status alive until it settles, and the timer stops with it", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");

  thread.advance(30_000);
  await tick(30_000);
  thread.advance(30_000);
  await tick(30_000);
  assert.deepEqual(
    thread.sent.map((entry) => entry.status),
    ["Thinking...", "Thinking...", "Thinking..."],
    "each 30 quiet seconds renews the 60 second lease",
  );

  thread.release("c-1");
  thread.advance(30_000);
  await tick(30_000);
  assert.equal(thread.sent.length, 3, "no renewal after the call settled");
});

test("a turn that ends while calls are running, by error or abort, stops every timer and clears the status", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");
  thread.hold("c-2");

  await thread.settled();
  thread.advance(30_000);
  await tick(30_000);

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }, { lease: 1 }]);
});

test("a turn cleared by another copy of the module stops the timer the first copy started", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");

  await thread.settledInFreshModule();
  thread.advance(30_000);
  await tick(30_000);

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }, { lease: 1 }]);
});

async function wakeEvents(
  can?: Record<string, readonly ("read" | "post")[]>,
  busy?: (posted: { readonly id: string }) => Promise<void>,
) {
  const { as } = await startBoard();
  const events: unknown[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("typing")) {
      events.push({ typing: await request.clone().json(), url: new URL(request.url).pathname });
    }
    return await inner(request);
  };
  await runTool(
    defineBoardWatchTool(settings),
    { instructions: "Summarize it.", channel: "work" },
    { callId: "c1" },
  );
  const posted = (await as("alice", "/messages", { channel: "work", text: "Checkout is down." }))
    .message;
  const from = fakeFrom((address) => void events.push({ send: address }));
  await busy?.(posted);
  await drainMatches({ from, settings: { ...settings(), ...(can && { can }) }, wait: 25 });
  return { events, posted };
}

test("a wake shows Thinking... for 8 seconds before the turn is dispatched", async () => {
  const { events, posted } = await wakeEvents();

  assert.equal(events.length, 2);
  assert.deepEqual((events[0] as { typing: unknown }).typing, {
    lease: 8,
    status: "Thinking...",
  });
  assert.match((events[0] as { url: string }).url, new RegExp(posted.id, "u"));
  assert.ok("send" in (events[1] as object));
});

test("a message queued behind a running turn leaves that turn's status alone", async (t) => {
  let channel: ReturnType<typeof eventContextFor> | undefined;
  t.after(async () => channel && (await liveTyping.clear(channel)));
  const { events } = await wakeEvents(undefined, async (posted) => {
    channel = eventContextFor("s-busy", { channel: "work", threadId: posted.id });
    await liveTyping.turnStarted(channel, false);
    liveTyping.callStarted(channel, "c-1");
  });

  assert.deepEqual(
    events.map((event) => ("typing" in (event as object) ? "typing" : "send")),
    ["typing", "send"],
    "only the running turn's own status, then the dispatch",
  );
  assert.equal((events[0] as { typing: { lease: number } }).typing.lease, 60);
});

test("a wake that cannot learn who the agent is leases no matches", async () => {
  await startBoard();
  const requested: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    requested.push(pathname);
    if (pathname.endsWith("/me")) return new Response("{}", { status: 500 });
    return await inner(request);
  };

  await assert.rejects(
    drainMatches({ from: fakeFrom(() => undefined), settings: { profile: "wake-me-down" } }),
  );

  assert.equal(
    requested.some((path) => path.endsWith("/watchers/matches")),
    false,
  );
});

test("a wake asks who the agent is before it pulls its matches", async () => {
  await startBoard();
  const order: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const step = pathname.endsWith("/me")
      ? "me"
      : pathname.endsWith("/watchers/matches")
        ? "matches"
        : undefined;
    if (step === undefined) return await inner(request);
    order.push(`${step} started`);
    if (step === "me") await new Promise((resolve) => setImmediate(resolve));
    const response = await inner(request);
    if (step === "me") order.push("me answered");
    return response;
  };

  await drainMatches({
    from: fakeFrom(() => undefined),
    settings: { profile: "wake-order" },
  });

  assert.deepEqual(order, ["me started", "me answered", "matches started"]);
});

test("a match that delivers nothing shows no status", async () => {
  const { events } = await wakeEvents({ "public/": ["read", "post"] });

  assert.deepEqual(events, []);
});

test("a call that pauses across runtime slices stops its timer when the next slice settles it", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");
  const next = thread.resumed();

  next.release("c-1");
  thread.advance(30_000);
  await tick(30_000);

  assert.equal(thread.sent.length, 1, "no renewal after the resumed slice settled the call");
});

test("a turn that ends in a different runtime slice than the one that started a call stops the timer", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");
  const next = thread.resumed();

  await next.settled();
  const afterClear = thread.sent.length;
  thread.advance(30_000);
  await tick(30_000);

  assert.equal(
    thread.sent.length,
    afterClear,
    "the clear stopped the timer started by the first slice",
  );
});

test("a renewal timer stops by itself after ten minutes", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");

  for (let seconds = 0; seconds < 600; seconds += 30) {
    thread.advance(30_000);
    await tick(30_000);
  }
  const atCap = thread.sent.length;
  thread.advance(30_000);
  await tick(30_000);

  assert.equal(thread.sent.length, atCap, "no renewal past the ten minute cap");
});

test("a renewal after another slice showed new progress keeps the newest label", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });
  thread.hold("c-1");
  const next = thread.resumed();

  thread.advance(5_000);
  await next.tool("Writing the report");
  thread.advance(25_000);
  await tick(30_000);

  assert.deepEqual(thread.sent.at(-1), { lease: 60, status: "Writing the report" });
});

test("two sessions on one thread keep their own labels and timers", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });
  thread.hold("c-1");
  const other = thread.other();
  await other.started();
  await other.tool("Checking the logs");
  other.hold("c-9");

  thread.advance(30_000);
  await tick(30_000);
  const renewed = thread.sent
    .slice(-2)
    .map((body) => body.status)
    .sort();
  assert.deepEqual(renewed, ["Checking the logs", "Reading the cache"]);

  other.release("c-9");
  const before = thread.sent.length;
  thread.advance(30_000);
  await tick(30_000);
  assert.deepEqual(thread.sent.slice(before), [{ lease: 60, status: "Reading the cache" }]);
});

test("a renewal that is still in flight when the turn settles is delivered before the clear", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });
  thread.hold("c-1");
  const resume = thread.pause();

  thread.advance(30_000);
  await tick(30_000);
  const cleared = thread.settled();
  thread.release("c-1");
  resume();
  await cleared;

  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

test("a call that settles after the turn cleared sends nothing", async (t) => {
  const thread = await liveThread(t);
  const tick = intervals(t);
  await thread.started();
  thread.hold("c-1");
  await thread.settled();
  const afterClear = thread.sent.length;

  thread.release("c-1");
  await thread.refresh();
  thread.advance(30_000);
  await tick(30_000);

  assert.equal(thread.sent.length, afterClear);
  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

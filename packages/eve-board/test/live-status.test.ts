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

const eveGlobals = (globalThis as { __eve_globals__?: Map<string, unknown> }).__eve_globals__;

const contextStorage = eveGlobals?.get("eve.context-storage") as {
  run<T>(store: { context: unknown }, fn: () => T): T;
};

const viewRegistry = eveGlobals?.get("eve.session-view-registry.v1") as WeakMap<
  object,
  { tables: unknown }
>;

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
    callStarted: (callId: string) => dispatch("call.started", { callId }),
    callSettled: (callId: string) => dispatch("call.settled", { callId }),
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
    reply: async () => void (await channel.channel.board.reply({ text: "done" })),
    startThread: async () =>
      void (await createBoardClient(settings()).post("work", { text: "elsewhere" })),
    other: () => {
      const slice = eventContextFor("s-2", JSON.parse(JSON.stringify(state)) as BoardChannelState);
      t.after(async () => await liveTyping.clear(slice));
      return {
        refresh: () => liveTyping.refresh(slice),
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

test("a status written after the agent's reply is still cleared when the turn settles", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.reply();
  await thread.tool({ label: "Reading the cache" });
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

async function wakeEvents(can?: Record<string, readonly ("read" | "post")[]>) {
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
  await drainMatches({ from, settings: { ...settings(), ...(can && { can }) }, wait: 25 });
  return { events, posted };
}

test("a wake shows Thinking... for 8 seconds alongside dispatching the turn", async () => {
  const { events, posted } = await wakeEvents();

  assert.equal(events.length, 2);
  const typing = events.find((event) => "typing" in (event as object)) as
    | { typing: unknown; url: string }
    | undefined;
  const sent = events.find((event) => "send" in (event as object));
  assert.deepEqual(typing?.typing, {
    lease: 8,
    status: "Thinking...",
  });
  assert.match(typing?.url ?? "", new RegExp(posted.id, "u"));
  assert.ok(sent !== undefined);
});

test("a wake that cannot learn who the agent is releases any leased matches with an error", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { instructions: "Summarize it.", channel: "work" },
    { callId: "c1" },
  );
  await as("alice", "/messages", { channel: "work", text: "Checkout is down." });
  const acks: Record<string, unknown>[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/me")) return new Response("{}", { status: 500 });
    if (pathname.endsWith("/ack")) {
      acks.push((await request.clone().json()) as Record<string, unknown>);
    }
    return await inner(request);
  };

  await assert.rejects(
    drainMatches({
      from: fakeFrom(() => undefined),
      settings: { profile: "wake-me-down" },
      wait: 25,
    }),
  );

  assert.equal(acks.length, 1);
  assert.equal(typeof acks[0]!.error, "string");
});

test("a wake overlaps learning who the agent is with pulling its matches", async () => {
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

  assert.deepEqual(order, ["me started", "matches started", "me answered"]);
});

test("a match that delivers nothing shows no status", async () => {
  const { events } = await wakeEvents({ "public/": ["read", "post"] });

  assert.deepEqual(events, []);
});

test("a call that emits nothing sends nothing by itself, and the next event renews the status", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  await thread.callStarted("c-1");
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  thread.advance(60_000);
  t.mock.timers.tick(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(thread.sent.length, 1, "nothing is scheduled while the call is silent");
  t.mock.timers.reset();
  await thread.callSettled("c-1");

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a call that settles after the turn cleared sends nothing", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  await thread.callStarted("c-1");
  await thread.settled();
  const afterClear = thread.sent.length;

  thread.advance(30_000);
  await thread.callSettled("c-1");

  assert.equal(thread.sent.length, afterClear);
  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

test("a status write in flight when the turn settles is delivered before the clear", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  const resume = thread.pause();

  thread.advance(30_000);
  const renewing = thread.refresh();
  const cleared = thread.settled();
  resume();
  await Promise.all([renewing, cleared]);

  assert.deepEqual(thread.sent.at(-1), { lease: 1 });
});

test("two sessions on one thread keep their own status", async (t) => {
  const thread = await liveThread(t);
  await thread.started();
  await thread.tool({ label: "Reading the cache" });
  const other = thread.other();
  await other.started();
  await other.tool("Checking the logs");

  thread.advance(30_000);
  await thread.refresh();
  await other.refresh();
  await other.settled();
  thread.advance(30_000);
  await thread.refresh();

  assert.deepEqual(thread.sent.slice(2), [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Checking the logs" },
    { lease: 60, status: "Reading the cache" },
    { lease: 60, status: "Checking the logs" },
    { lease: 1 },
    { lease: 60, status: "Reading the cache" },
  ]);
});

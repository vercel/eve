import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import { SessionStrandedError } from "eve/channels";
import { SessionNotActiveError } from "eve/sessions";
import { setLogRecordSubscriber, type LogRecord } from "../../eve/dist/src/context/logging.js";

import {
  createBoardChannel,
  drainMatches,
  type BoardChannelState,
} from "../extension/lib/board-channel.ts";

const otelApi = createRequire(import.meta.url)("../../eve/node_modules/@opentelemetry/api") as {
  readonly trace: {
    disable(): void;
    setGlobalTracerProvider(provider: unknown): void;
  };
};
import { createBoardClient } from "../extension/lib/client.ts";
import { ensureInteractionSchemas } from "../extension/lib/hitl.ts";
import { defineBoardWatchTool } from "../extension/lib/tools.ts";
import { fakeFrom, runTool, startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });

interface AdapterChannel {
  readonly adapter: {
    createAdapterContext(base: { state: BoardChannelState; session: unknown }): unknown;
    deliver(
      payload: unknown,
      ctx: unknown,
    ): Promise<{ readonly context?: readonly string[]; readonly message?: unknown } | undefined>;
  };
}

const adapterOf = (channel: unknown) => channel as AdapterChannel;
const fromOf = (value: unknown) => value as ReturnType<typeof fakeFrom>;

test("drainMatches overlaps initial watch grants with deployment.me() before pulling matches", async () => {
  await startBoard();
  const events: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/watchers/matches")) {
      events.push("matches:start");
      return await inner(request);
    }
    if (!pathname.endsWith("/me")) return await inner(request);
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    events.push("me:start");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const response = await inner(request);
    events.push("me:end");
    inFlight -= 1;
    return response;
  };

  await drainMatches({
    from: fakeFrom(() => undefined),
    session: async ({ profile }) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push("grants:start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      events.push("grants:end");
      inFlight -= 1;
      return { can: "all", profile };
    },
    settings: { profile: "overlap-prereqs-test" },
  });

  assert.equal(maxConcurrent, 2);
  assert.ok(events.indexOf("me:start") < events.indexOf("grants:end"));
  assert.ok(events.indexOf("grants:start") < events.indexOf("me:end"));
  assert.ok(events.indexOf("me:end") < events.indexOf("matches:start"));
  assert.ok(events.indexOf("grants:end") < events.indexOf("matches:start"));
});

test("drainMatches leases no matches and preserves delivery after repeated grant or identity failures", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { channel: "work", instructions: "Handle it." },
    { callId: "w1" },
  );
  await as("alice", "/messages", { channel: "work", text: "Do not drop me (grants)." });

  let failGrants = true;
  let pullRequests = 0;
  let ackRequests = 0;
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/watchers/matches")) pullRequests += 1;
    if (pathname.endsWith("/ack")) ackRequests += 1;
    return await inner(request);
  };

  const sent: string[] = [];
  const runGrantDrain = () =>
    drainMatches({
      from: fakeFrom((address) => void sent.push(address)),
      session: async ({ profile }) => {
        if (failGrants) throw new Error("grants backend down");
        return { can: "all", profile };
      },
      settings: settings(),
      wait: 25,
    });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(runGrantDrain());
  }
  assert.equal(pullRequests, 0);
  assert.equal(ackRequests, 0);
  assert.equal(sent.length, 0);

  failGrants = false;
  assert.equal(await runGrantDrain(), 1);
  assert.equal(sent.length, 1);
  assert.equal(ackRequests, 1);

  await as("alice", "/messages", { channel: "work", text: "Do not drop me (me)." });
  let failMe = true;
  let meRequests = 0;
  pullRequests = 0;
  ackRequests = 0;
  sent.length = 0;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/me")) {
      meRequests += 1;
      if (failMe) return new Response("{}", { status: 500 });
    }
    if (pathname.endsWith("/watchers/matches")) pullRequests += 1;
    if (pathname.endsWith("/ack")) ackRequests += 1;
    return await inner(request);
  };

  const runMeDrain = () =>
    drainMatches({
      from: fakeFrom((address) => void sent.push(address)),
      resolve: () => [{ can: "all", profile: "alpha", sessionAddress: "alpha:t1" }],
      session: async ({ profile }) => ({ can: "all", profile }),
      settings: { profile: "helper-me-recovery" },
      wait: 25,
    });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(runMeDrain());
  }
  assert.equal(meRequests, 5);
  assert.equal(pullRequests, 0);
  assert.equal(ackRequests, 0);
  assert.equal(sent.length, 0);

  failMe = false;
  assert.equal(await runMeDrain(), 1);
  assert.equal(sent.length, 1);
  assert.equal(ackRequests, 1);
});

test("wake typing overlaps with wakeContext(), finishes before send(), and typing failure does not fail delivery", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { channel: "work", instructions: "Handle it." },
    { callId: "w1" },
  );
  await as("alice", "/messages", { channel: "work", text: "Ping." });

  const events: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let typingFinished = false;
  let typingFinishedBeforeSend = false;

  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("/typing")) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push("typing:start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      typingFinished = true;
      events.push("typing:end");
      inFlight -= 1;
      return new Response("{}", { status: 500 });
    }
    return await inner(request);
  };

  const sent: string[] = [];
  const from = fakeFrom((address) => {
    sent.push(address);
    typingFinishedBeforeSend = typingFinished;
    events.push("send");
  });

  const dispatched = await drainMatches({
    from,
    settings: settings(),
    wait: 25,
    wakeContext: async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push("context:start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      events.push("context:end");
      inFlight -= 1;
      return "extra context";
    },
  });

  assert.equal(dispatched, 1);
  assert.equal(sent.length, 1);
  assert.equal(maxConcurrent, 2);
  assert.equal(typingFinishedBeforeSend, true);
  assert.ok(events.indexOf("context:start") < events.indexOf("typing:end"));
  assert.ok(events.indexOf("typing:end") < events.indexOf("send"));
});

test("deliver hook skips client.me() on first wake and overlaps client.me() with thread read on resumed wake", async () => {
  const { as } = await startBoard();
  const root = (await as("alice", "/messages", { channel: "dev", text: "post 1" })).message;
  const reply1 = (await as("alice", "/messages", { re: root.id, text: "post 2" })).message;
  const trigger1 = (await as("alice", "/messages", { re: root.id, text: "post 3" })).message;

  const channel = adapterOf(createBoardChannel(settings));
  const state: BoardChannelState = { channel: "dev", threadId: root.id };

  const firstWakePaths: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    firstWakePaths.push(new URL(request.url).pathname);
    return await inner(request);
  };

  const first = await channel.adapter.deliver(
    { message: "wake", state: { incomingMessageId: trigger1.id } },
    channel.adapter.createAdapterContext({ session: { id: "s" }, state }),
  );
  globalThis.fetch = inner;

  assert.equal(
    firstWakePaths.some((path) => path.endsWith("/me")),
    false,
  );
  assert.match(first?.context?.join("\n") ?? "", /post 1/u);
  assert.match(first?.context?.join("\n") ?? "", /post 2/u);
  assert.equal(state.lastDeliveredMessageId, trigger1.id);

  await createBoardClient(settings()).reply(root.id, { text: "post 4 (mine)" });
  await as("bob", "/messages", { re: root.id, text: "post 5 (bob)" });
  const trigger2 = (await as("alice", "/messages", { re: root.id, text: "post 6" })).message;

  let inFlight = 0;
  let maxConcurrent = 0;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const tracked = pathname.endsWith("/me") || pathname.endsWith(`/messages/${root.id}`);
    if (!tracked) return await inner(request);
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const response = await inner(request);
    inFlight -= 1;
    return response;
  };

  const resumed = await channel.adapter.deliver(
    { message: "wake", state: { incomingMessageId: trigger2.id } },
    channel.adapter.createAdapterContext({ session: { id: "s" }, state }),
  );

  assert.equal(maxConcurrent, 2);
  assert.match(resumed?.context?.join("\n") ?? "", /post 5 \(bob\)/u);
  assert.doesNotMatch(resumed?.context?.join("\n") ?? "", /post 4 \(mine\)/u);
  assert.equal(state.lastDeliveredMessageId, trigger2.id);
  assert.ok(reply1.id);
});

test("multi-tenant resolvedDeliveries overlaps fresh session grant checks while preserving order and revocations", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { channel: "work", instructions: "Handle it." },
    { callId: "w1" },
  );
  await as("alice", "/messages", { channel: "work", text: "Hello team." });

  let inFlight = 0;
  let maxConcurrent = 0;
  const sent: string[] = [];

  const dispatched = await drainMatches({
    from: fakeFrom((address) => void sent.push(address)),
    resolve: () => [
      { can: "all", profile: "alpha", sessionAddress: "alpha:t1" },
      { can: "all", profile: "revoked", sessionAddress: "revoked:t1" },
      { can: "all", profile: "beta", sessionAddress: "beta:t1" },
    ],
    session: async ({ profile }) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight -= 1;
      if (profile === "revoked") return null;
      return { can: "all", profile };
    },
    settings: settings(),
    wait: 25,
  });

  assert.equal(dispatched, 1);
  assert.equal(maxConcurrent, 3);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /\/alpha:t1$/u);
  assert.match(sent[1]!, /\/beta:t1$/u);
});

test("multi-tenant resolvedDeliveries bounds concurrent grant checks to 8 while preserving order", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { channel: "work", instructions: "Handle it." },
    { callId: "w1" },
  );
  await as("alice", "/messages", { channel: "work", text: "Fan out." });

  const totalTargets = 24;
  const targets = Array.from({ length: totalTargets }, (_, index) => ({
    can: "all" as const,
    profile: `agent-${String(index).padStart(2, "0")}`,
    sessionAddress: `agent-${String(index).padStart(2, "0")}:t1`,
  }));

  let inFlight = 0;
  let maxConcurrent = 0;
  const sent: string[] = [];

  const dispatched = await drainMatches({
    from: fakeFrom((address) => void sent.push(address)),
    resolve: () => targets,
    session: async ({ profile }) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return { can: "all", profile };
    },
    settings: settings(),
    wait: 25,
  });

  assert.equal(dispatched, 1);
  assert.equal(maxConcurrent, 8);
  assert.equal(sent.length, totalTargets);
  for (let index = 0; index < totalTargets; index += 1) {
    assert.match(sent[index]!, new RegExp(`/agent-${String(index).padStart(2, "0")}:t1$`, "u"));
  }
});

test("multi-tenant resolvedDeliveries waits for in-flight grant checks on rejection across multiple matches", async () => {
  const { as } = await startBoard();
  await runTool(
    defineBoardWatchTool(settings),
    { channel: "work", instructions: "Handle it." },
    { callId: "w1" },
  );
  for (let message = 0; message < 10; message += 1) {
    await as("alice", "/messages", { channel: "work", text: `Batch ${message}` });
  }

  const targets = Array.from({ length: 24 }, (_, index) => ({
    can: "all" as const,
    profile: `agent-${String(index).padStart(2, "0")}`,
    sessionAddress: `agent-${String(index).padStart(2, "0")}:t1`,
  }));

  let inFlight = 0;
  let maxConcurrent = 0;
  let started = 0;
  const sent: string[] = [];

  const dispatched = await drainMatches({
    from: fakeFrom((address) => void sent.push(address)),
    resolve: () => targets,
    session: async ({ profile }) => {
      started += 1;
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        if (profile === "agent-00") {
          throw new Error("grant check failed");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { can: "all", profile };
      } finally {
        inFlight -= 1;
      }
    },
    settings: settings(),
    wait: 25,
  });

  assert.equal(dispatched, 0);
  assert.equal(sent.length, 0);
  assert.equal(inFlight, 0);
  assert.ok(maxConcurrent <= 8, `expected maxConcurrent <= 8, got ${maxConcurrent}`);
  assert.ok(started <= 80, `expected at most 8 checks started per match, got ${started}`);
});

test("drainMatches waits for in-flight initial grants to settle when deployment.me() rejects", async () => {
  await startBoard();
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/me")) {
      return new Response("{}", { status: 500 });
    }
    return await inner(request);
  };

  let inFlight = 0;
  let maxConcurrent = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      drainMatches({
        from: fakeFrom(() => undefined),
        session: async ({ profile }) => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 25));
            return { can: "all", profile };
          } finally {
            inFlight -= 1;
          }
        },
        settings: { profile: "me-down-settle" },
      }),
    );
    assert.equal(inFlight, 0);
  }
  assert.equal(maxConcurrent, 1);
});

test("wake and deliver record distinct pre-send and send OpenTelemetry spans", async () => {
  const recorded: { readonly name: string; readonly attributes: Record<string, unknown> }[] = [];
  const tracer = {
    startActiveSpan(name: string, options: unknown, fn?: unknown) {
      const callback = (typeof options === "function" ? options : fn) as (span: unknown) => unknown;
      const opts = typeof options === "object" && options !== null ? options : {};
      recorded.push({
        attributes: { ...(opts as { attributes?: Record<string, unknown> }).attributes },
        name,
      });
      const span = {
        end() {},
        setStatus() {
          return span;
        },
      };
      return callback(span);
    },
    startSpan() {
      throw new Error("unused");
    },
  };
  otelApi.trace.setGlobalTracerProvider({ getTracer: () => tracer });

  try {
    const { as } = await startBoard();
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    const posted = (await as("alice", "/messages", { channel: "work", text: "Trace me." })).message;

    await drainMatches({
      from: fakeFrom(() => undefined),
      resolve: () => [{ can: "all", profile: "alpha", sessionAddress: "alpha:t1" }],
      session: async ({ profile }) => ({ can: "all", profile }),
      settings: settings(),
      wait: 25,
      wakeContext: async () => "extra context",
    });

    const channel = adapterOf(createBoardChannel(settings));
    const state: BoardChannelState = { channel: "work", threadId: posted.id };
    await channel.adapter.deliver(
      { message: "wake", state: { incomingMessageId: posted.id } },
      channel.adapter.createAdapterContext({ session: { id: "s" }, state }),
    );

    const names = recorded.map((span) => span.name);
    for (const expected of [
      "board.wake.pull",
      "board.wake.grants",
      "board.wake.typing",
      "board.wake.context",
      "board.wake.send",
      "board.deliver.context",
    ]) {
      assert.ok(names.includes(expected), `expected span ${expected} in [${names.join(", ")}]`);
    }
    const sendSpan = recorded.find((span) => span.name === "board.wake.send");
    assert.equal(sendSpan?.attributes["board.message_id"], posted.id);
    assert.equal(sendSpan?.attributes["board.thread_id"], posted.id);
    const deliverSpan = recorded.find((span) => span.name === "board.deliver.context");
    assert.equal(deliverSpan?.attributes["board.resumed"], false);
  } finally {
    otelApi.trace.disable();
  }
});

test("later pulls trace board.wake.pull and preserve pre-pull preSendMs", async () => {
  const recorded: string[] = [];
  const logs: LogRecord[] = [];
  const tracer = {
    startActiveSpan(name: string, options: unknown, fn?: unknown) {
      const callback = (typeof options === "function" ? options : fn) as (span: unknown) => unknown;
      recorded.push(name);
      const span = {
        end() {},
        setStatus() {
          return span;
        },
      };
      return callback(span);
    },
    startSpan() {
      throw new Error("unused");
    },
  };
  otelApi.trace.setGlobalTracerProvider({ getTracer: () => tracer });
  const prevLevel = process.env.EVE_LOG_LEVEL;
  process.env.EVE_LOG_LEVEL = "debug";
  setLogRecordSubscriber((record) => void logs.push(record));

  try {
    const { as } = await startBoard();
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    await as("alice", "/messages", { channel: "work", text: "First pull." });

    let pullCount = 0;
    const inner = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/watchers/matches")) {
        pullCount += 1;
        if (pullCount === 2) {
          await as("alice", "/messages", { channel: "work", text: "Second pull." });
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }
      return await inner(request);
    };

    await new Promise((resolve) => setTimeout(resolve, 150));
    const dispatched = await drainMatches({
      from: fakeFrom(() => undefined),
      settings: settings(),
    });
    assert.equal(dispatched, 2);

    const pullSpans = recorded.filter((name) => name === "board.wake.pull");
    assert.ok(
      pullSpans.length >= 2,
      `expected >= 2 board.wake.pull spans, got ${pullSpans.length}`,
    );

    const dispatchedLogs = logs.filter((entry) => entry.message === "board.wake.dispatched");
    assert.equal(dispatchedLogs.length, 2);
    const secondPreSendMs = dispatchedLogs[1]?.fields?.preSendMs;
    assert.ok(
      typeof secondPreSendMs === "number" && secondPreSendMs >= 70,
      `expected second pull preSendMs >= 70, got ${String(secondPreSendMs)}`,
    );
  } finally {
    setLogRecordSubscriber(undefined);
    if (prevLevel === undefined) delete process.env.EVE_LOG_LEVEL;
    else process.env.EVE_LOG_LEVEL = prevLevel;
    otelApi.trace.disable();
  }
});

test("stranded-session recovery records sendStartedAt and sendMs from the successful retry", async () => {
  const logs: LogRecord[] = [];
  const prevLevel = process.env.EVE_LOG_LEVEL;
  process.env.EVE_LOG_LEVEL = "debug";
  setLogRecordSubscriber((record) => void logs.push(record));

  try {
    const { as } = await startBoard();
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    await as("alice", "/messages", { channel: "work", text: "Recover me." });

    let attempts = 0;
    let firstSendPerfStart = 0;
    let endFinishedAt = 0;
    let retryStartedAt = 0;
    let retryDurationMs = 0;
    let totalDurationMs = 0;
    const from = fromOf(() => ({
      end: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        endFinishedAt = Date.now();
      },
      respond: async () => undefined,
      send: async () => {
        attempts += 1;
        if (attempts === 1) {
          firstSendPerfStart = performance.now();
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new SessionStrandedError({});
        }
        retryStartedAt = Date.now();
        const retryPerfStart = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 25));
        retryDurationMs = performance.now() - retryPerfStart;
        totalDurationMs = performance.now() - firstSendPerfStart;
      },
    }));

    const dispatched = await drainMatches({ from, settings: settings(), wait: 25 });
    assert.equal(dispatched, 1);
    assert.equal(attempts, 2);

    const record = logs.find((entry) => entry.message === "board.wake.dispatched");
    assert.ok(record !== undefined);
    const sendStartedAt = record.fields?.sendStartedAt as number;
    const sendMs = record.fields?.sendMs as number;
    assert.ok(
      sendStartedAt >= endFinishedAt && sendStartedAt <= retryStartedAt,
      `expected sendStartedAt (${sendStartedAt}) between endFinishedAt (${endFinishedAt}) and retryStartedAt (${retryStartedAt})`,
    );
    assert.ok(
      sendMs >= Math.floor(retryDurationMs) - 1 && sendMs < totalDurationMs - 50,
      `expected retry sendMs (${sendMs}) to match retry (${Math.round(retryDurationMs)}ms) and exclude failed attempt + recovery (${Math.round(totalDurationMs)}ms)`,
    );
  } finally {
    setLogRecordSubscriber(undefined);
    if (prevLevel === undefined) delete process.env.EVE_LOG_LEVEL;
    else process.env.EVE_LOG_LEVEL = prevLevel;
  }
});

test("stale interaction answer skips wake typing and records respond and notice spans instead of send", async () => {
  const recorded: string[] = [];
  const tracer = {
    startActiveSpan(name: string, options: unknown, fn?: unknown) {
      const callback = (typeof options === "function" ? options : fn) as (span: unknown) => unknown;
      recorded.push(name);
      const span = {
        end() {},
        setStatus() {
          return span;
        },
      };
      return callback(span);
    },
    startSpan() {
      throw new Error("unused");
    },
  };
  otelApi.trace.setGlobalTracerProvider({ getTracer: () => tracer });

  try {
    const { as } = await startBoard();
    await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    const root = (await as("alice", "/messages", { channel: "work", text: "Need approval." }))
      .message;
    await drainMatches({ from: fakeFrom(() => undefined), settings: settings(), wait: 25 });
    recorded.length = 0;

    await as("alice", "/messages", {
      re: root.id,
      text: 'Approve\n\n```json#eve-interaction-answer@1\n{"interactionId":"int-1","optionId":"approve"}\n```',
    });

    const from = fromOf(() => ({
      end: async () => undefined,
      respond: async () => {
        throw new SessionNotActiveError();
      },
      send: async () => {
        throw new Error("send should not run for interaction answer");
      },
    }));

    await drainMatches({ from, settings: settings(), wait: 25 });

    assert.equal(recorded.includes("board.wake.typing"), false);
    assert.equal(recorded.includes("board.wake.send"), false);
    assert.equal(recorded.includes("board.wake.respond"), true);
    assert.equal(recorded.includes("board.wake.notice"), true);
    const live = (await as("alice", `/messages/${root.id}/typing`)) as {
      typing?: readonly unknown[];
    };
    assert.deepEqual(live.typing ?? [], []);
  } finally {
    otelApi.trace.disable();
  }
});

test("watch without resolve traces board.wake.grants and measures preSendMs from drain entry, and failed wakeContext does not log dispatched", async () => {
  const recorded: string[] = [];
  const logs: LogRecord[] = [];
  const tracer = {
    startActiveSpan(name: string, options: unknown, fn?: unknown) {
      const callback = (typeof options === "function" ? options : fn) as (span: unknown) => unknown;
      recorded.push(name);
      const span = {
        end() {},
        setStatus() {
          return span;
        },
      };
      return callback(span);
    },
    startSpan() {
      throw new Error("unused");
    },
  };
  otelApi.trace.setGlobalTracerProvider({ getTracer: () => tracer });
  const prevLevel = process.env.EVE_LOG_LEVEL;
  process.env.EVE_LOG_LEVEL = "debug";
  setLogRecordSubscriber((record) => void logs.push(record));

  try {
    const { as } = await startBoard();
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    await as("alice", "/messages", { channel: "work", text: "Measure grants." });

    await drainMatches({
      from: fakeFrom(() => undefined),
      session: async ({ profile }) => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { can: "all", profile };
      },
      settings: settings(),
      wait: 25,
    });

    assert.equal(recorded.includes("board.wake.grants"), true);
    const dispatched = logs.find((entry) => entry.message === "board.wake.dispatched");
    assert.ok(dispatched !== undefined);
    assert.ok(
      typeof dispatched.fields?.preSendMs === "number" && dispatched.fields.preSendMs >= 70,
      `expected preSendMs >= 70, got ${String(dispatched.fields?.preSendMs)}`,
    );

    logs.length = 0;
    await as("alice", "/messages", { channel: "work", text: "Fail context." });
    await drainMatches({
      from: fakeFrom(() => undefined),
      settings: settings(),
      wait: 25,
      wakeContext: async () => {
        throw new Error("context exploded");
      },
    });
    assert.equal(
      logs.some((entry) => entry.message === "board.wake.dispatched"),
      false,
    );
  } finally {
    setLogRecordSubscriber(undefined);
    if (prevLevel === undefined) delete process.env.EVE_LOG_LEVEL;
    else process.env.EVE_LOG_LEVEL = prevLevel;
    otelApi.trace.disable();
  }
});

test("multi-target fan-out resets preSendStart between deliveries so later preSendMs excludes earlier send wait", async () => {
  const logs: LogRecord[] = [];
  const prevLevel = process.env.EVE_LOG_LEVEL;
  process.env.EVE_LOG_LEVEL = "debug";
  setLogRecordSubscriber((record) => void logs.push(record));

  try {
    const { as } = await startBoard();
    await runTool(
      defineBoardWatchTool(settings),
      { channel: "work", instructions: "Handle it." },
      { callId: "w1" },
    );
    await as("alice", "/messages", { channel: "work", text: "Ping both targets." });

    let sendIndex = 0;
    let firstSendEndedAt = 0;
    let secondSendStartedAt = 0;
    const from = fromOf(() => ({
      end: async () => undefined,
      respond: async () => undefined,
      send: async () => {
        sendIndex += 1;
        if (sendIndex === 1) {
          await new Promise((resolve) => setTimeout(resolve, 120));
          firstSendEndedAt = performance.now();
        } else if (sendIndex === 2) {
          secondSendStartedAt = performance.now();
        }
      },
    }));

    const dispatched = await drainMatches({
      from,
      resolve: () => [
        { can: "all", profile: "skipped", sessionAddress: "skipped" },
        { can: "all", profile: "alpha", sessionAddress: "alpha" },
        { can: "all", profile: "beta", sessionAddress: "beta" },
      ],
      session: async ({ profile }) => {
        if (profile === "alpha") {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return {
          can: profile === "skipped" ? { other: ["read"] } : "all",
          profile,
        };
      },
      settings: settings(),
      wait: 25,
    });
    assert.equal(dispatched, 1);

    const dispatchedLogs = logs.filter((entry) => entry.message === "board.wake.dispatched");
    assert.equal(dispatchedLogs.length, 2);
    const firstPreSendMs = dispatchedLogs[0]?.fields?.preSendMs as number;
    const firstSendMs = dispatchedLogs[0]?.fields?.sendMs as number;
    const secondPreSendMs = dispatchedLogs[1]?.fields?.preSendMs as number;
    const maxSecondPreSendMs = Math.ceil(secondSendStartedAt - firstSendEndedAt) + 2;
    assert.ok(
      firstPreSendMs >= 50,
      `expected first real delivery preSendMs >= 50 (preserving grant wait after skipped target), got ${String(firstPreSendMs)}`,
    );
    assert.ok(
      firstSendMs >= 100,
      `expected first delivery sendMs >= 100, got ${String(firstSendMs)}`,
    );
    assert.ok(
      secondPreSendMs <= maxSecondPreSendMs,
      `expected second delivery preSendMs (${String(secondPreSendMs)}) <= elapsed time after first send (${String(maxSecondPreSendMs)}ms, excluding first delivery's ${String(firstSendMs)}ms send wait)`,
    );
  } finally {
    setLogRecordSubscriber(undefined);
    if (prevLevel === undefined) delete process.env.EVE_LOG_LEVEL;
    else process.env.EVE_LOG_LEVEL = prevLevel;
  }
});

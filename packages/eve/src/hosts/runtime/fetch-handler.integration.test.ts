import { DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { Client, SessionStore } from "#client/index.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { memory, storage } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { EVE_STREAM_TAIL_INDEX_HEADER } from "#protocol/session-http.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

describe("createFetchHandler auth, controls, queue handler, and Next wrappers", () => {
  it("fails closed without authorize/public, returns 401/403, and blocks cross-session descendant IDOR", async () => {
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    expect(() => createFetchHandler(runtime, {} as never)).toThrow(/fail-closed/);
    expect(() =>
      createFetchHandler(runtime, { authorize: () => ({ id: "alice" }) } as never),
    ).toThrow(/canAccessSession/);

    const anyHandler = createFetchHandler(runtime, {
      authorize: () => ({ id: "alice" }),
      canAccessSession: "any",
    });
    expect((await anyHandler(new Request("https://eve.local/eve/v1/health"))).status).toBe(200);

    const handle = createFetchHandler(runtime, {
      authorize: (req) => {
        const token = req.headers.get("authorization");
        return token === "Bearer alice" ? { id: "alice" } : null;
      },
      canAccessSession: (sessionId, caller) => sessionId.startsWith(`${caller.id}:`),
    });

    const unauth = await handle(new Request("https://eve.local/eve/v1/health"));
    expect(unauth.status).toBe(401);

    const okHealth = await handle(
      new Request("https://eve.local/eve/v1/health", {
        headers: { authorization: "Bearer alice" },
      }),
    );
    expect(okHealth.status).toBe(200);

    const forbidden = await handle(
      new Request("https://eve.local/eve/v1/session/bob:s1", {
        body: JSON.stringify({ message: "hi" }),
        headers: { authorization: "Bearer alice", "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(forbidden.status).toBe(403);

    const idorDescendant = await handle(
      new Request(
        `https://eve.local/eve/v1/session/alice:s1/descendants/stream?children=${encodeURIComponent(
          JSON.stringify([{ position: 0, sessionId: "bob:s1::sub::leak" }]),
        )}`,
        { headers: { authorization: "Bearer alice" } },
      ),
    );
    expect(idorDescendant.status).toBe(403);

    const allowed = await handle(
      new Request("https://eve.local/eve/v1/session/alice:s1", {
        body: JSON.stringify({ message: "hi" }),
        headers: { authorization: "Bearer alice", "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(allowed.status).toBe(202);

    const queueRes = await createQueueHandler(runtime)(
      new Request("https://eve.local/.well-known/workflow/v1/flow", { method: "POST" }),
    );
    expect(queueRes.status).toBe(404);
    await runtime.close();
  });

  it("rejects unauthenticated OAuth callbacks for nonexistent sessions without calling resolveAgent", async () => {
    let resolveCalls = 0;
    const runtime = createAgent(
      async () => {
        resolveCalls += 1;
        return {
          instructions: "Never built for invalid OAuth callbacks.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        };
      },
      { storage: memory() },
    );
    const handle = createFetchHandler(runtime, {
      authorize: () => ({ id: "alice" }),
      canAccessSession: "any",
    });

    const token = encodeURIComponent("eve:session:ghost-session-123:inbox");
    const res = await handle(
      new Request(
        `https://eve.local/eve/v1/connections/crm/callback/attempt-fake/${token}?code=x`,
        {
          method: "GET",
        },
      ),
    );
    expect(res.status).toBe(404);
    expect(resolveCalls).toBe(0);
    await runtime.close();
  });

  it("wires createFetchHandler and createQueueHandler cleanly", async () => {
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Next ok."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ dataDir: mktemp("eve-next-world-") }) },
    );

    const handle = createFetchHandler(runtime, { public: true });
    const queuePost = createQueueHandler(runtime);

    const healthRes = await handle(new Request("https://eve.local/api/agent/eve/v1/health"));
    expect(healthRes.status).toBe(200);

    const sendRes = await handle(
      new Request("https://eve.local/api/agent/eve/v1/session/next-1", {
        body: JSON.stringify({ message: "Hello Next" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(sendRes.status).toBe(202);
    const receipt = (await sendRes.json()) as {
      readonly deliveryId: string;
      readonly sessionId: string;
    };
    expect(receipt.sessionId).toBe("next-1");

    const cancelRes = await handle(
      new Request("https://eve.local/api/agent/eve/v1/session/next-1/cancel", {
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(cancelRes.status).toBe(202);

    const deleteRes = await handle(
      new Request("https://eve.local/api/agent/eve/v1/session/next-1", { method: "DELETE" }),
    );
    expect(deleteRes.status).toBe(202);
    expect(typeof queuePost).toBe("function");
    await runtime.close();
  });

  it("does not widen a stale or malformed HTTP cancellation to the active turn", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const agent = createAgent({
      model: createScriptedModel([
        () => {
          started.resolve();
          return finish.promise;
        },
      ]).model,
      modelContextWindowTokens: 128_000,
    });
    const handle = createFetchHandler(agent, { public: true });
    const pending: Promise<unknown>[] = [];
    const cancel = (turnId: unknown) =>
      handle(
        new Request("https://eve.local/eve/v1/session/current/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ turnId }),
        }),
        { waitUntil: (work) => pending.push(work) },
      );
    try {
      const delivery = await agent.session("current").send("Continue");
      await started.promise;
      expect((await cancel("stale")).status).toBe(202);
      await Promise.all(pending);
      finish.resolve("Still running");
      expect((await delivery.result()).reply).toBe("Still running");
      expect((await cancel(123)).status).toBe(400);
      expect((await cancel("")).status).toBe(400);
    } finally {
      finish.resolve("cleanup");
      await agent.close();
    }
  });

  it("streams fenced progress without advancing durable cursor across turn 2, hydration, and reconnect", async () => {
    const runtime = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(["Reply 1", "Reply 2", "Reply 3"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handle = createFetchHandler(runtime, { public: true });
    let dropNextProgressStream = false;
    const reconnectStarts: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init as RequestInit);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/stream")) {
        const start = url.searchParams.get("startIndex");
        if (start !== null) reconnectStarts.push(Number(start));
      }
      const response = await handle(request);
      if (!dropNextProgressStream || response.body === null) return response;
      dropNextProgressStream = false;
      const upstream = response.body.getReader();
      const decoder = new TextDecoder();
      let errorNext = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (errorNext) {
            await upstream.cancel().catch(() => undefined);
            controller.error(new Error("terminated"));
            return;
          }
          const { done, value } = await upstream.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
          if (decoder.decode(value, { stream: true }).includes('"content.delta"')) {
            errorNext = true;
          }
        },
        async cancel() {
          await upstream.cancel().catch(() => undefined);
        },
      });
      return new Response(body, { headers: response.headers, status: response.status });
    });
    try {
      const client = new Client({ baseUrl: "https://eve.local" });
      const { delivery, session } = await client.sessions.create({ message: "First" });
      const initialEvents = [];
      for await (const event of delivery.stream()) initialEvents.push(event);
      expect(initialEvents.some((event) => event.type === "content.delta")).toBe(true);
      const turn1DurableIndex = (await session.snapshot()).session.streamIndex;
      expect(session.state.streamIndex).toBe(turn1DurableIndex);

      const restored = new SessionStore({ client, initialEvents, initialSession: session.state });
      expect(restored.snapshot.events.some((event) => event.type === "content.delta")).toBe(true);
      expect(restored.snapshot.session?.streamIndex).toBe(turn1DurableIndex);

      const second = await session.send("Second", { reconnect: false });
      expect((await second.result()).reply).toBe("Reply 2");
      const turn2DurableIndex = (await session.snapshot()).session.streamIndex;
      expect(session.state.streamIndex).toBe(turn2DurableIndex);

      reconnectStarts.length = 0;
      dropNextProgressStream = true;
      const third = await session.send("Third", {
        reconnect: { baseDelayMs: 1, maxDelayMs: 5 },
      });
      const thirdEvents = [];
      for await (const event of third.stream()) thirdEvents.push(event);
      const thirdDelta = thirdEvents.find((event) => event.type === "content.delta");
      expect(thirdDelta).toBeDefined();
      expect(reconnectStarts).toEqual([thirdDelta!.meta.position.line + 1]);
      expect((await third.result()).reply).toBe("Reply 3");
      expect(session.state.streamIndex).toBe((await session.snapshot()).session.streamIndex);
    } finally {
      await runtime.close();
    }
  });

  it("streams POST /session and POST /session/:id inline with Accept: application/x-ndjson, scans snapshot tails once, and keeps waitUntil work alive on client abort", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now(), queueHold: true });
    const baseWorld: WorldPort = world;
    let streamGetCalls = 0;
    let getChunksCalls = 0;
    const spiedWorld: WorldPort = {
      ...baseWorld,
      streams: {
        ...baseWorld.streams,
        async get(runId, name, startIndex) {
          streamGetCalls += 1;
          return await baseWorld.streams.get(runId, name, startIndex);
        },
        async getChunks(runId, name, opts) {
          getChunksCalls += 1;
          return await baseWorld.streams.getChunks(runId, name, opts);
        },
      },
    };

    const gate = Promise.withResolvers<void>();
    const toolStarted = Promise.withResolvers<void>();
    let turnCount = 0;
    const runtime = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(() => {
          turnCount += 1;
          if (turnCount === 1) return "Reply 1";
          if (turnCount === 2) return "Reply 2";
          if (turnCount === 3) {
            return { toolCall: { id: "slow-1", input: {}, name: "slow" } };
          }
          return "Reply 3 after disconnect";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          slow: defineTool({
            description: "Slow work.",
            execute: async () => {
              toolStarted.resolve();
              await gate.promise;
              return "done";
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: vercel({ world: spiedWorld }) },
    );

    const pendingWork: Promise<unknown>[] = [];
    const handle = createFetchHandler(runtime, { public: true });
    const httpCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init as RequestInit);
      const url = new URL(request.url);
      httpCalls.push(`${request.method} ${url.pathname}`);
      return await handle(request, {
        waitUntil: (promise) => {
          pendingWork.push(promise);
        },
      });
    });

    try {
      const client = new Client({ baseUrl: "https://eve.local" });
      const created = await client.sessions.create({ message: "First" });
      expect((await created.delivery.result()).reply).toBe("Reply 1");

      const second = await created.session.send("Second");
      expect((await second.result()).reply).toBe("Reply 2");

      expect(httpCalls).toEqual([
        "POST /eve/v1/session",
        `POST /eve/v1/session/${created.session.id}`,
      ]);
      expect(streamGetCalls).toBe(0);

      getChunksCalls = 0;
      const snap = await created.session.snapshot();
      expect(snap.events.some((event) => event.type === "turn.settled")).toBe(true);
      expect(getChunksCalls).toBe(1);

      getChunksCalls = 0;
      const tailRes = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${created.session.id}/stream?follow=false&startIndex=-2`,
        ),
      );
      expect(tailRes.status).toBe(200);
      expect(getChunksCalls).toBe(1);
      const tailText = await tailRes.text();
      expect(tailText).toContain("turn_1");
      expect(tailText).toContain("delivery.settled");
      expect(tailText).not.toContain("turn_0");
      expect(tailText).not.toContain("Reply 1");

      const abortController = new AbortController();
      const responsePromise = handle(
        new Request(
          `https://eve.local/eve/v1/session/${created.session.id}?startIndex=${String(created.session.state.streamIndex)}`,
          {
            body: JSON.stringify({ message: "Third" }),
            headers: {
              accept: "application/x-ndjson, application/json",
              "content-type": "application/json",
            },
            method: "POST",
            signal: abortController.signal,
          },
        ),
        {
          waitUntil: (promise) => {
            pendingWork.push(promise);
          },
        },
      );
      const res3 = await responsePromise;
      expect(res3.status).toBe(200);
      await toolStarted.promise;
      abortController.abort();
      await res3.body?.cancel().catch(() => undefined);
      gate.resolve();
      await Promise.allSettled(pendingWork);

      const finalSnap = await created.session.snapshot();
      const replies = finalSnap.events
        .filter((event) => event.type === "content.completed" && event.data.kind === "text")
        .map((event) => (event.type === "content.completed" ? event.data.value : undefined));
      expect(replies).toContain("Reply 3 after disconnect");
    } finally {
      await runtime.close();
    }
  });

  it("returns a 202 receipt, not an inline stream, when a send-only authorize rejects GET /stream", async () => {
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handle = createFetchHandler(runtime, {
      authorize: (req) => (req.method === "POST" ? { id: "alice" } : null),
      canAccessSession: "any",
    });

    const created = await handle(
      new Request("https://eve.local/eve/v1/session", {
        body: JSON.stringify({ message: "hello" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(created.status).toBe(202);
    const { sessionId } = (await created.json()) as { sessionId: string };

    const response = await handle(
      new Request(`https://eve.local/eve/v1/session/${sessionId}`, {
        body: JSON.stringify({ message: "next" }),
        headers: { accept: "application/x-ndjson", "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(response.status).toBe(202);
    expect(response.headers.get("content-type") ?? "").not.toContain("application/x-ndjson");
    await runtime.close();
  });

  it("falls back to 202 when a POST negotiates ndjson without an explicit startIndex", async () => {
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handle = createFetchHandler(runtime, { public: true });

    const response = await handle(
      new Request("https://eve.local/eve/v1/session", {
        body: JSON.stringify({ message: "hello" }),
        headers: { accept: "application/x-ndjson", "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(response.status).toBe(202);
    expect(response.headers.get("content-type") ?? "").not.toContain("application/x-ndjson");
    await runtime.close();
  });

  it("exposes x-eve-delivery-id via access-control-expose-headers on stream responses", async () => {
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handle = createFetchHandler(runtime, { public: true });

    const created = await handle(
      new Request("https://eve.local/eve/v1/session", {
        body: JSON.stringify({ message: "hello" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const { sessionId } = (await created.json()) as { sessionId: string };

    const stream = await handle(
      new Request(`https://eve.local/eve/v1/session/${sessionId}/stream`),
    );
    expect(stream.status).toBe(200);
    const exposed = (stream.headers.get("access-control-expose-headers") ?? "")
      .split(",")
      .map((header) => header.trim());
    expect(exposed).toContain("x-eve-delivery-id");
    await stream.body?.cancel().catch(() => undefined);
    await runtime.close();
  });

  it("routes vercel() sessions via app-owned resolveAgent across cold queue wakes and wakeDueSessions without taking over agentKey-pinned World sessions", async () => {
    let clock = 50_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const { queued, world } = createSimulatedWorld({ now: () => clock });
    const baseWorld: WorldPort = world;
    const queueCapableWorld: WorldPort = {
      ...baseWorld,
      createQueueHandler(_prefix, handler) {
        return async (request) => {
          const payload = await request.json();
          await handler(payload, { deliveryCount: 1, invocationStartedAt: clock });
          return new Response(null, { status: 204 });
        };
      },
    };
    const sessionAgents = new Map<string, string>([
      ["s-alpha", "alpha"],
      ["s-gamma", "gamma"],
    ]);
    const makeRuntime = (
      responses: readonly (
        | string
        | {
            readonly toolCall: {
              readonly id: string;
              readonly input: Record<string, unknown>;
              readonly name: string;
            };
          }
      )[],
    ) =>
      createAgent(
        (sessionId) => {
          const agent = sessionAgents.get(sessionId) ?? "default";
          return {
            instructions: `Agent ${agent}.`,
            model: createScriptedModel(
              responses.map((entry) => (typeof entry === "string" ? `${entry} ${agent}` : entry)),
            ).model,
            modelContextWindowTokens: 128_000,
            tools: { sleep: DEFAULT_SLEEP },
          };
        },
        { storage: vercel({ world: queueCapableWorld }) },
      );

    const pinnedWorldRuntime = createWorldAgentRuntime(
      {
        model: createScriptedModel([
          { toolCall: { id: "nap-pinned", input: { seconds: 10 }, name: "sleep" } },
          "Pinned-resumed",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "pinned-other",
        tools: { sleep: DEFAULT_SLEEP },
      },
      { agentKey: "pinned-other", now: () => clock, world: queueCapableWorld },
    );
    const runtime = makeRuntime([
      { toolCall: { id: "nap-1", input: { seconds: 10 }, name: "sleep" } },
      "Resumed",
    ]);
    const coldQueueRuntime = makeRuntime(["Queue-resumed"]);
    const wakerRuntime = makeRuntime(["Sweep-resumed"]);

    try {
      await pinnedWorldRuntime.deliver("s-pinned", { message: "sleep" });

      const running = runtime.run("sleep", { sessionId: "s-alpha" });
      await expect
        .poll(async () => {
          const snap = await runtime.session("s-alpha").snapshot();
          return Object.values(sessionTables(snap.view).calls).some(
            (c) => c.capability.name === "sleep",
          );
        })
        .toBe(true);

      await expect(runtime.run("wrong", { sessionId: "s-pinned" })).rejects.toThrow(
        /different agentKey/,
      );
      await expect(runtime.session("s-pinned").snapshot()).rejects.toThrow(/different agentKey/);

      const coldProbeRuntime = makeRuntime(["Cold-ok"]);
      try {
        await expect(coldProbeRuntime.run("wrong", { sessionId: "s-pinned" })).rejects.toThrow(
          /different agentKey/,
        );
        const coldAlphaSnap = await coldProbeRuntime.session("s-alpha").snapshot();
        expect(coldAlphaSnap.events.length).toBeGreaterThan(0);
      } finally {
        await coldProbeRuntime.close();
      }

      const wakeMessageFor = (sessionId: string) =>
        queued.find(
          (entry) =>
            entry.key?.startsWith("wake:") &&
            (entry.message as { readonly input?: { readonly sessionId?: string } } | undefined)
              ?.input?.sessionId === sessionId,
        );
      const pinnedAlarmMsg = wakeMessageFor("s-pinned");
      expect(pinnedAlarmMsg).toBeDefined();
      const alarmMsg = wakeMessageFor("s-alpha");
      expect(alarmMsg).toBeDefined();

      clock += 15_000;
      const pinnedQueueRes = await createQueueHandler(coldQueueRuntime)(
        new Request("https://eve.local/.well-known/workflow/v1/flow", {
          body: JSON.stringify(pinnedAlarmMsg!.message),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(pinnedQueueRes.status).toBe(204);
      expect((await pinnedWorldRuntime.getRecord("s-pinned"))?.wakeAt).toBeDefined();

      const queueRes = await createQueueHandler(coldQueueRuntime)(
        new Request("https://eve.local/.well-known/workflow/v1/flow", {
          body: JSON.stringify(alarmMsg!.message),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(queueRes.status).toBe(204);
      expect((await running).reply).toBe("Queue-resumed alpha");

      const running2 = runtime.run("sleep-2", { sessionId: "s-gamma" });
      await expect
        .poll(async () => {
          const snap = await runtime.session("s-gamma").snapshot();
          return Object.values(sessionTables(snap.view).calls).some(
            (c) => c.capability.name === "sleep",
          );
        })
        .toBe(true);
      clock += 15_000;
      const woken = await wakerRuntime.wakeDueSessions();
      expect(woken).toContain("s-gamma");
      expect(woken).not.toContain("s-pinned");
      expect((await running2).reply).toBe("Sweep-resumed gamma");
    } finally {
      nowSpy.mockRestore();
      await Promise.all([runtime.close(), coldQueueRuntime.close(), wakerRuntime.close()]);
    }
  });

  it("seeks O(1) to the stream tail for negative startIndex and includeTailIndex without scanning from seq 0", async () => {
    const inner = createMemoryStorage();
    const readLineSeqs: number[] = [];
    const tracked = {
      ...inner,
      async get(key: string) {
        const match = /\/c\/(\d+)$/.exec(key);
        if (match !== null) readLineSeqs.push(Number(match[1]));
        return await inner.get(key);
      },
    };
    const writer = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(["Reply 1", "Reply 2", "Reply 3"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: storage(inner) },
    );
    const reader = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel([]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: storage(tracked) },
    );
    const handle = createFetchHandler(reader, { public: true });
    try {
      const sessionId = "sess-tail-o1";
      await writer.run("First", { sessionId });
      await writer.run("Second", { sessionId });
      await writer.run("Third", { sessionId });

      const record = await getRuntimeBackend(reader).readRecord(sessionId);
      const total = record?.nextLineSeq ?? 0;
      expect(total).toBeGreaterThan(6);

      readLineSeqs.length = 0;
      const tailRes = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${sessionId}/stream?follow=false&startIndex=-2`,
        ),
      );
      expect(tailRes.status).toBe(200);
      expect(tailRes.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe(String(total - 1));
      const tailBody = await tailRes.text();
      expect(tailBody).toContain("turn_2");
      expect(tailBody).not.toContain("Reply 1");
      expect(readLineSeqs).toEqual([total - 2, total - 1]);

      readLineSeqs.length = 0;
      const atTailSnapshot = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${sessionId}/stream?follow=false&startIndex=${String(total)}`,
        ),
      );
      expect(atTailSnapshot.status).toBe(200);
      expect(atTailSnapshot.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe(String(total - 1));
      expect(await atTailSnapshot.text()).toContain("stream.ended");
      expect(readLineSeqs).toEqual([]);

      readLineSeqs.length = 0;
      const abort = new AbortController();
      const followAtTail = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${sessionId}/stream?follow=true&includeTailIndex=1&startIndex=${String(total)}`,
          { signal: abort.signal },
        ),
      );
      expect(followAtTail.status).toBe(200);
      expect(followAtTail.headers.get(EVE_STREAM_TAIL_INDEX_HEADER)).toBe(String(total - 1));
      abort.abort();
      await followAtTail.body?.cancel().catch(() => undefined);
      expect(readLineSeqs).toEqual([]);
    } finally {
      await Promise.all([writer.close(), reader.close()]);
    }
  });

  it("defaults vercel() queueConsumerGroup to default without queueRoute and wires openEventsChannel", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now(), queueHold: true });
    const baseWorld: WorldPort = world;
    const seenHolds: unknown[] = [];
    const spyingWorld: WorldPort = {
      ...baseWorld,
      async queue(queueName, message, opts) {
        seenHolds.push(opts?.experimental_hold);
        return await baseWorld.queue(queueName, message, opts);
      },
    };
    const channelEvents: string[] = [];
    const runtime = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(["Default group ok."]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: vercel({
          openEventsChannel: (runId) => {
            channelEvents.push(`open:${runId}`);
            return () => {
              channelEvents.push(`close:${runId}`);
            };
          },
          world: spyingWorld,
        }),
      },
    );
    try {
      const done = await (await runtime.session("sess-default-cg").send("Ping")).result();
      expect(done.status).toBe("completed");
      expect(seenHolds).toContainEqual({ consumerGroup: "default" });
      expect(channelEvents.some((entry) => entry.startsWith("open:"))).toBe(true);
      expect(channelEvents.some((entry) => entry.startsWith("close:"))).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});

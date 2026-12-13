import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { Client, SessionStore } from "#client/index.js";
import { createQueueRoute, createRouteHandler } from "#framework/adapters/next/runtime.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import type { WorldPort } from "#hosts/world/world-port.js";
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
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Hi."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });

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
    const runtime = createRuntime({
      resolveAgent: async () => {
        resolveCalls += 1;
        return defineAgent({
          instructions: "Never built for invalid OAuth callbacks.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        });
      },
      sessions: memory(),
    });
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

  it("wires createRouteHandler and createQueueRoute cleanly", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Next ok."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: vercel({ dataDir: mktemp("eve-next-world-") }),
    });

    const { DELETE, GET, POST } = createRouteHandler(runtime, { public: true });
    const { POST: queuePost } = createQueueRoute(runtime);

    const healthRes = await GET(new Request("https://eve.local/api/agent/eve/v1/health"));
    expect(healthRes.status).toBe(200);

    const sendRes = await POST(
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

    const cancelRes = await POST(
      new Request("https://eve.local/api/agent/eve/v1/session/next-1/cancel", {
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(cancelRes.status).toBe(202);

    const deleteRes = await DELETE(
      new Request("https://eve.local/api/agent/eve/v1/session/next-1", { method: "DELETE" }),
    );
    expect(deleteRes.status).toBe(202);
    expect(typeof queuePost).toBe("function");
    await runtime.close();
  });

  it("does not widen a stale or malformed HTTP cancellation to the active turn", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const runtime = createRuntime({
      agent: defineAgent({
        model: createScriptedModel([
          () => {
            started.resolve();
            return finish.promise;
          },
        ]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const handle = createFetchHandler(runtime, { public: true });
    const pending: Promise<unknown>[] = [];
    const cancel = (turnId: unknown) =>
      handle(
        new Request("https://eve.local/eve/v1/session/current/cancel", {
          body: JSON.stringify({ turnId }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
        { waitUntil: (work) => pending.push(work) },
      );
    try {
      const delivery = await runtime.session("current").send("Continue");
      await started.promise;
      expect((await cancel("stale")).status).toBe(202);
      await Promise.all(pending);
      finish.resolve("Still running");
      expect((await delivery.result()).reply).toBe("Still running");
      expect((await cancel(123)).status).toBe(400);
      expect((await cancel("")).status).toBe(400);
    } finally {
      finish.resolve("cleanup");
      await runtime.close();
    }
  });

  it("streams fenced progress without advancing durable cursor across turn 2, hydration, and reconnect", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Reply.",
        model: createScriptedModel(["Reply 1", "Reply 2", "Reply 3"]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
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
    const runtime = createRuntime({
      agent: defineAgent({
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
      }),
      sessions: vercel({ world: spiedWorld }),
    });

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
        new Request(`https://eve.local/eve/v1/session/${created.session.id}`, {
          body: JSON.stringify({ message: "Third" }),
          headers: {
            accept: "application/x-ndjson, application/json",
            "content-type": "application/json",
            "x-eve-stream-start-index": String(created.session.state.streamIndex),
          },
          method: "POST",
          signal: abortController.signal,
        }),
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

  it("forwards agentKey in vercel() strategy across same-runtime isolation, cold queue wakes, and wakeDueSessions", async () => {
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
      createRuntime({
        resolveAgent: (_sessionId, { agentKey }) =>
          defineAgent({
            instructions: `Agent ${agentKey ?? "default"}.`,
            model: createScriptedModel(
              responses.map((entry) =>
                typeof entry === "string" ? `${entry} ${agentKey ?? "default"}` : entry,
              ),
            ).model,
            modelContextWindowTokens: 128_000,
          }),
        sessions: vercel({ world: queueCapableWorld }),
      });

    const runtime = makeRuntime([
      { toolCall: { id: "nap-1", input: { seconds: 10 }, name: "sleep" } },
      "Resumed",
    ]);
    const coldQueueRuntime = makeRuntime(["Queue-resumed"]);
    const wakerRuntime = makeRuntime(["Sweep-resumed"]);

    try {
      const running = runtime.run("sleep", { agentKey: "alpha", id: "s-keyed" });
      await expect
        .poll(async () => {
          const snap = await runtime.session("s-keyed").snapshot();
          return Object.values(snap.view.calls).some((c) => c.capability.name === "sleep");
        })
        .toBe(true);

      await expect(runtime.run("wrong", { agentKey: "beta", id: "s-keyed" })).rejects.toThrow(
        /different agentKey/,
      );
      await expect(
        getRuntimeBackend(runtime).session("s-keyed", { agentKey: "beta" }).snapshot(),
      ).rejects.toThrow(/different agentKey/);

      const coldProbeRuntime = makeRuntime(["Cold-ok"]);
      try {
        await expect(
          coldProbeRuntime.run("wrong", { agentKey: "beta", id: "s-keyed" }),
        ).rejects.toThrow(/different agentKey/);
        const coldAlphaSnap = await getRuntimeBackend(coldProbeRuntime)
          .session("s-keyed", { agentKey: "alpha" })
          .snapshot();
        expect(coldAlphaSnap.events.length).toBeGreaterThan(0);
      } finally {
        await coldProbeRuntime.close();
      }

      const alarmMsg = queued.find((entry) => entry.key?.startsWith("wake:"));
      expect(alarmMsg).toBeDefined();
      clock += 15_000;
      const queueRes = await createQueueHandler(coldQueueRuntime)(
        new Request("https://eve.local/.well-known/workflow/v1/flow", {
          body: JSON.stringify(alarmMsg!.message),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(queueRes.status).toBe(204);
      expect((await running).text).toBe("Queue-resumed alpha");

      const running2 = runtime.run("sleep-2", { agentKey: "gamma", id: "s-keyed-2" });
      await expect
        .poll(async () => {
          const snap = await runtime.session("s-keyed-2").snapshot();
          return Object.values(snap.view.calls).some((c) => c.capability.name === "sleep");
        })
        .toBe(true);
      clock += 15_000;
      const woken = await wakerRuntime.wakeDueSessions();
      expect(woken).toContain("s-keyed-2");
      expect((await running2).text).toBe("Sweep-resumed gamma");
    } finally {
      nowSpy.mockRestore();
      await Promise.all([runtime.close(), coldQueueRuntime.close(), wakerRuntime.close()]);
    }
  });

  it("denies inline POST NDJSON streaming when canAccessSession rejects GET history reads", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["First secret reply.", "Second reply."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const handle = createFetchHandler(runtime, {
      authorize: (req) => {
        const token = req.headers.get("authorization");
        if (token === "Bearer send-only") return { id: "send-only" };
        if (token === "Bearer full") return { id: "full" };
        return null;
      },
      canAccessSession: (_sessionId, caller, req) => {
        if (req.method === "GET" && new URL(req.url).pathname.endsWith("/stream")) {
          return caller.id === "full";
        }
        return true;
      },
    });
    try {
      const seed = await handle(
        new Request("https://eve.local/eve/v1/session/s-hist", {
          body: JSON.stringify({ message: "seed" }),
          headers: {
            accept: "application/x-ndjson",
            authorization: "Bearer full",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(seed.status).toBe(200);
      expect(seed.headers.get("content-type")).toContain("application/x-ndjson");
      const seedText = await seed.text();
      expect(seedText).toContain("First secret reply.");

      const deniedGet = await handle(
        new Request("https://eve.local/eve/v1/session/s-hist/stream", {
          headers: { authorization: "Bearer send-only" },
          method: "GET",
        }),
      );
      expect(deniedGet.status).toBe(403);

      const sendOnlyPost = await handle(
        new Request("https://eve.local/eve/v1/session/s-hist", {
          body: JSON.stringify({ message: "follow-up" }),
          headers: {
            accept: "application/x-ndjson",
            authorization: "Bearer send-only",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(sendOnlyPost.status).toBe(202);
      expect(sendOnlyPost.headers.get("content-type")).toContain("application/json");
      const receipt = (await sendOnlyPost.json()) as {
        readonly deliveryId: string;
        readonly ok: boolean;
        readonly sessionId: string;
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.sessionId).toBe("s-hist");
      expect(JSON.stringify(receipt)).not.toContain("First secret reply.");
    } finally {
      await runtime.close();
    }
  });

  it("reruns authorize() as a GET read before returning an inline POST history stream", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["First secret reply.", "Second reply."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const handle = createFetchHandler(runtime, {
      authorize: (req) => {
        const token = req.headers.get("authorization");
        if (token === "Bearer full") return { id: "full" };
        if (token === "Bearer send-only") return req.method === "POST" ? { id: "send-only" } : null;
        return null;
      },
      canAccessSession: "any",
    });
    try {
      const seed = await handle(
        new Request("https://eve.local/eve/v1/session/s-hist", {
          body: JSON.stringify({ message: "seed" }),
          headers: {
            accept: "application/x-ndjson",
            authorization: "Bearer full",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(seed.status).toBe(200);
      expect(seed.headers.get("content-type")).toContain("application/x-ndjson");
      expect(await seed.text()).toContain("First secret reply.");

      const sendOnlyPost = await handle(
        new Request("https://eve.local/eve/v1/session/s-hist", {
          body: JSON.stringify({ message: "follow-up" }),
          headers: {
            accept: "application/x-ndjson",
            authorization: "Bearer send-only",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(sendOnlyPost.status).toBe(202);
      expect(sendOnlyPost.headers.get("content-type")).toContain("application/json");
      expect(JSON.stringify(await sendOnlyPost.json())).not.toContain("First secret reply.");
    } finally {
      await runtime.close();
    }
  });
});

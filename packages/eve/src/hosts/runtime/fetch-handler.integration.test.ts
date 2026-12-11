import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { Client } from "#client/index.js";
import { createQueueRoute, createRouteHandler } from "#framework/adapters/next/runtime.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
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

  it("forwards agentKey in vercel() strategy and wakes keyed sessions via wakeDueSessions", async () => {
    let clock = 50_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const { world } = createSimulatedWorld({ now: () => clock });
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
        sessions: vercel({ world }),
      });

    const runtime = makeRuntime([
      { toolCall: { id: "nap-1", input: { seconds: 10 }, name: "sleep" } },
      "Resumed",
    ]);
    const otherRuntime = makeRuntime(["Unauthorized"]);
    const wakerRuntime = makeRuntime(["Resumed"]);

    try {
      const running = runtime.run("sleep", { agentKey: "alpha", id: "s-keyed" });
      for (let i = 0; i < 40; i += 1) {
        const snap = await runtime.session("s-keyed").snapshot();
        if (Object.values(snap.view.calls).some((c) => c.capability.name === "sleep")) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await expect(otherRuntime.run("wrong", { agentKey: "beta", id: "s-keyed" })).rejects.toThrow(
        /different agentKey/,
      );

      clock += 15_000;
      const woken = await wakerRuntime.wakeDueSessions();
      expect(woken).toContain("s-keyed");
      const settled = await running;
      expect(settled.text).toBe("Resumed alpha");
    } finally {
      nowSpy.mockRestore();
      await Promise.all([runtime.close(), otherRuntime.close(), wakerRuntime.close()]);
    }
  });
});

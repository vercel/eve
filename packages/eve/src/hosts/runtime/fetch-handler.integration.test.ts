import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { Client } from "#client/client.js";
import type { EveMessage } from "#client/message-types.js";
import { SessionStore } from "#client/session-store.js";
import { openInteractions, session as sessionInfo } from "#public/events/index.js";
import { createQueueRoute, createRouteHandler } from "#public/experimental/next/index.js";
import {
  createFetchHandler,
  createQueueHandler,
  createRuntime,
  defineAgent,
  memory,
  sqlite,
  vercel,
  type FetchHandler,
} from "#public/experimental/runtime/index.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function messageText(messages: readonly EveMessage[]): string {
  return messages
    .flatMap((m) => m.parts)
    .map((p) => (p.type === "text" ? p.text : ""))
    .join(" ");
}

function toFetch(handle: FetchHandler): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? input
        : new Request(
            typeof input === "string" && input.startsWith("/")
              ? `https://eve.local${input}`
              : input,
            init,
          );
    return await handle(request);
  }) as typeof globalThis.fetch;
}

describe.each([
  ["memory", () => memory()],
  ["sqlite", () => sqlite(":memory:")],
  ["vercel", () => vercel({ dataDir: mktemp("eve-http-world-") })],
] as const)("createFetchHandler + Client + SessionStore on %s", (_name, makeSessions) => {
  it("streams turns, ask_question, approval, recursive subagents (followAgents), and follow(receipt)", async () => {
    let refunds = 0;
    const fraud = defineAgent({
      description: "Inspects order fraud risk.",
      instructions: "Check fraud.",
      model: createScriptedModel(["Fraud risk is low."]).model,
      modelContextWindowTokens: 128_000,
    });
    const ops = defineAgent({
      instructions: "Coordinate refunds safely.",
      model: createScriptedModel([
        {
          toolCall: {
            id: "sub-fraud",
            input: { prompt: "Check ORD-7", target: "fraud_check" },
            name: "agent",
          },
        },
        {
          toolCall: {
            id: "ask-comp",
            input: {
              options: [
                { description: "Full refund.", label: "Full refund" },
                { description: "Store credit.", label: "Store credit" },
              ],
              question: "Choose compensation for ORD-7",
            },
            name: "ask_question",
          },
        },
        {
          toolCall: {
            id: "refund-7",
            input: { orderId: "ORD-7" },
            name: "refund_order",
          },
        },
        "Refunded ORD-7 cleanly.",
      ]).model,
      modelContextWindowTokens: 128_000,
      subagents: { fraud_check: fraud },
      tools: {
        refund_order: defineTool({
          approval: () => "user-approval",
          description: "Refund an order.",
          execute: async ({ orderId }) => {
            refunds += 1;
            return { orderId, ok: true };
          },
          inputSchema: z.object({ orderId: z.string() }),
        }),
      },
    });

    const runtime = createRuntime({ agent: ops, sessions: makeSessions() });
    const handle = createFetchHandler(runtime, { basePath: "/api/agent", public: true });
    const customFetch = toFetch(handle);

    const client = new Client({ baseUrl: "https://eve.local/api/agent", fetch: customFetch });
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.status).toBe("ready");

    const snap0 = await runtime.session("ops-http-1").snapshot();
    const store = new SessionStore({
      baseUrl: "https://eve.local/api/agent",
      fetch: customFetch,
      followAgents: true,
      initialEvents: snap0.events,
      initialSession: snap0.session,
    });
    const stop = store.observe();

    try {
      const serverActionDelivery = await runtime.session("ops-http-1").send("Refund ORD-7");
      await store.follow({
        deliveryId: serverActionDelivery.deliveryId,
        sessionId: serverActionDelivery.sessionId,
      });

      await expect
        .poll(() => openInteractions(store.snapshot.view).length, {
          timeout: 5_000,
        })
        .toBe(1);
      const question = openInteractions(store.snapshot.view)[0]!;
      expect(question.request.kind).toBe("question");

      await expect
        .poll(() => Object.keys(store.snapshot.agents).length, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1);
      await expect
        .poll(
          () =>
            Object.values(store.snapshot.agents).some(
              (a) =>
                a.observation.status !== "not-followed" &&
                messageText(a.observation.conversation.messages).includes("Fraud risk is low."),
            ),
          { timeout: 5_000 },
        )
        .toBe(true);

      await store.send({
        answers: [{ interactionId: question.interactionId, optionId: "opt_0" }],
      });

      await expect
        .poll(
          () => openInteractions(store.snapshot.view).find((i) => i.request.kind === "approval"),
          { timeout: 5_000 },
        )
        .toBeDefined();
      const approval = openInteractions(store.snapshot.view).find(
        (i) => i.request.kind === "approval",
      )!;
      expect(refunds).toBe(0);

      await store.send({
        answers: [{ interactionId: approval.interactionId, optionId: "approve" }],
      });

      await expect
        .poll(() => messageText(store.snapshot.messages).includes("Refunded ORD-7 cleanly."), {
          timeout: 5_000,
        })
        .toBe(true);
      expect(refunds).toBe(1);

      await store.end();
      await expect.poll(() => sessionInfo(store.snapshot.view).status).toBe("ended");
    } finally {
      stop();
      await runtime.close();
    }
  });
});

describe("createFetchHandler auth, controls, queue handler, and eve/next wrappers", () => {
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

  it("wires createRouteHandler and createQueueRoute from eve/experimental/next cleanly", async () => {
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
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createQueueRoute, createRouteHandler } from "#framework/adapters/next/runtime.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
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
});

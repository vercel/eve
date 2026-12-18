import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Vercel } from "../../extension/lib/providers.js";
import type { Deployment } from "../../extension/lib/types.js";
import { authenticatedSmoke, verifyChange } from "../../extension/lib/verify.js";
import { candidate, config, HEAD, requestFixture } from "./fixtures.js";

const preview: Deployment = {
  id: "dpl_fixture",
  url: "https://preview.example.com",
  teamId: "team_fixture",
  projectId: "prj_fixture",
  environment: "preview",
  sha: HEAD,
  ready: true,
};
const smoke = {
  message: "Call multiply for 3 times 7.",
  toolName: "multiply",
  expectedOutput: { product: 21 },
};
const mounted = { ...smoke, agent: "support_bot-2", createSessionFirst: true };

function events(toolTurn = "current", outcome = "handled") {
  const turnId = "current";
  const deliveryId = "message";
  const scope = { turnId: toolTurn };
  const callId = "call";
  const facts = [
    { type: "session.started", data: {} },
    { type: "delivery.admitted", data: { deliveryId } },
    {
      type: "turn.started",
      scope: { turnId },
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    { type: "delivery.consumed", scope: { turnId }, data: { deliveryId, turnId, parts: [] } },
    {
      type: "call.requested",
      scope,
      data: { callId, owner: scope, capability: { kind: "tool", name: "multiply" } },
    },
    { type: "call.started", scope, data: { callId } },
    {
      type: "call.settled",
      scope,
      data: { callId, outcome: "completed", output: { product: 21 } },
    },
    { type: "turn.settled", scope: { turnId }, data: { turnId, outcome: "completed" } },
    { type: "delivery.settled", data: { turnId, deliveryId, outcome } },
  ];
  return facts
    .map((fact) => JSON.stringify({ at: "2026-12-01T00:00:00.000Z", facts: [fact] }) + "\n")
    .join("");
}

function service(
  t: TestContext,
  input: {
    origin?: string;
    mount?: string;
    split?: boolean;
    denied?: boolean;
    stream?: string;
  } = {},
) {
  const requests: {
    url: string;
    method: string;
    auth: string | null;
    origin: string | null;
    redirect?: string;
  }[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const root = `/eve${input.mount ? `/${input.mount}` : ""}/v1`;
  const sessionId = "session";
  let created = false;
  t.mock.method(
    globalThis,
    "fetch",
    requestFixture((url, init) => {
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      requests.push({
        url: url.origin + url.pathname,
        method,
        auth: headers.get("authorization"),
        origin: headers.get("origin"),
        redirect: init?.redirect,
      });
      if (url.origin !== (input.origin ?? preview.url)) return new Response(null, { status: 403 });
      if (method === "GET" && url.pathname === `${root}/health`)
        return Response.json({ ok: true, status: "ready", workflowId: "fixture" });
      if (method === "POST") {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        posts.push({ path: url.pathname, body });
        if (input.split && url.pathname === `${root}/session`) {
          if (body !== null || input.denied) return new Response("private denial", { status: 403 });
          created = true;
          return Response.json({ ok: true, sessionId, status: "accepted" }, { status: 202 });
        }
        const expected = input.split ? `${root}/session/${sessionId}` : `${root}/session`;
        if (url.pathname === expected && (!input.split || created))
          return Response.json({ sessionId, deliveryId: "message" }, { status: 202 });
      }
      if (
        method === "GET" &&
        url.pathname === `${root}/session/${sessionId}/stream` &&
        (!input.split || created)
      )
        return new Response(input.stream ?? events(), {
          headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": "8" },
        });
      return new Response(null, { status: 404 });
    }),
  );
  return { requests, posts };
}

function previewApi() {
  return requestFixture((url) =>
    Response.json(
      url.pathname === "/v6/deployments"
        ? { deployments: [{ uid: preview.id, gitSource: { sha: HEAD } }] }
        : {
            id: preview.id,
            url: new URL(preview.url).host,
            ownerId: preview.teamId,
            projectId: preview.projectId,
            gitSource: { sha: HEAD },
            readyState: "READY",
          },
    ),
  );
}

test("a named agent records ownership before receiving the first turn, then verifies the tool before replay", async (t) => {
  const { requests, posts } = service(t, { mount: mounted.agent, split: true });
  const authHeaders = t.mock.fn(async (environment: string, target?: { origin: string }) => ({
    authorization: "Bearer fixture",
    origin: target?.origin ?? "",
  }));
  const c = config({
    verification: {
      smoke: mounted,
      authHeaders,
      change: async () => ({ status: "passed", head: HEAD, reason: "trusted comparison" }),
    },
  });
  const replay = t.mock.fn(async () => ({
    name: "replay",
    status: "passed" as const,
    reason: "complete",
  }));
  const checks = await verifyChange(c, candidate(), new Vercel(c, previewApi()), replay);
  assert.equal(checks.find((x) => x.name === "fresh authenticated tool")?.status, "passed");
  assert.equal(replay.mock.callCount(), 1);
  assert.deepEqual(authHeaders.mock.calls[0]?.arguments, [
    "preview",
    { origin: preview.url, deploymentId: preview.id, sha: HEAD },
  ]);
  assert.deepEqual(posts, [
    { path: "/eve/support_bot-2/v1/session", body: null },
    { path: "/eve/support_bot-2/v1/session/session", body: { message: smoke.message } },
  ]);
  assert.ok(requests.some((r) => r.url.endsWith("/session/session/stream")));
  for (const r of requests) {
    assert.ok(r.url.startsWith(`${preview.url}/eve/support_bot-2/v1/`));
    assert.equal(r.auth, "Bearer fixture");
    assert.equal(r.origin, preview.url);
    assert.equal(r.redirect, "error");
  }
});

test("the default stays a single first-turn POST at the production alias", async (t) => {
  const authHeaders = async () => ({ authorization: "Bearer fixture" });
  const c = config({ verification: { smoke, authHeaders } });
  const origin = c.project.productionUrl;
  const { posts } = service(t, { origin });
  const check = await authenticatedSmoke(c, { ...preview, environment: "production" }, origin);
  assert.equal(check.status, "passed");
  assert.deepEqual(posts, [{ path: "/eve/v1/session", body: { message: smoke.message } }]);
});

test("failed session creation never sends the message, switches routes, or runs recovery", async (t) => {
  const { posts } = service(t, { split: true, denied: true });
  const c = config({
    verification: {
      smoke: { ...smoke, createSessionFirst: true },
      authHeaders: async () => ({ authorization: "Bearer fixture" }),
      change: async () => ({ head: HEAD, status: "passed" }),
    },
  });
  const replay = t.mock.fn(async () => ({
    name: "replay",
    status: "passed" as const,
    reason: "complete",
  }));
  const checks = await verifyChange(c, candidate(), new Vercel(c, previewApi()), replay);
  assert.equal(checks.find((c) => c.name === "fresh authenticated tool")?.status, "failed");
  assert.deepEqual(posts, [{ path: "/eve/v1/session", body: null }]);
  assert.equal(replay.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(checks), /private denial|Bearer fixture/u);
});

test("only a handled delivery's own tool result can unlock replay", async (t) => {
  for (const stream of [
    events("other"),
    events("current", "ignored"),
    events().replace('"product":21', '"product":0'),
  ]) {
    const { requests } = service(t, { stream, mount: mounted.agent });
    const c = config({
      verification: {
        smoke: { ...smoke, agent: mounted.agent },
        authHeaders: async () => ({ "X-API-Key": "fixture" }),
      },
    });
    assert.equal((await authenticatedSmoke(c, preview)).status, "failed");
    assert.ok(requests.some((r) => r.url.endsWith("/session/session/stream")));
    t.mock.restoreAll();
  }
});

test("missing, blank or protection-only headers do not start a session", async (t) => {
  const { requests } = service(t);
  for (const authHeaders of [
    undefined,
    async () => ({ authorization: "   " }),
    async () => ({ "x-vercel-protection-bypass": "fixture" }),
    async () => ({ "x-cookie-setting": "fixture" }),
  ]) {
    const check = await authenticatedSmoke(
      config({ verification: { smoke, authHeaders } }),
      preview,
    );
    assert.equal(check.status, authHeaders ? "failed" : "unavailable");
  }
  assert.equal(requests.length, 0);
});

test("only a verified deployment and an agent name can select the authenticated destination", async (t) => {
  const authHeaders = t.mock.fn(async () => ({ authorization: "Bearer fixture" }));
  const { requests } = service(t);
  for (const agent of [
    "",
    "../outside",
    "//other.example",
    "https://other.example",
    "with?query",
    "encoded%2fpath",
    "agent#fragment",
    "a/b",
    "a\\b",
    "a\n",
    "v1",
  ]) {
    assert.throws(() => config({ verification: { smoke: { ...smoke, agent }, authHeaders } }));
  }
  const c = config({ verification: { smoke: mounted, authHeaders } });
  await assert.rejects(authenticatedSmoke(c, { ...preview, teamId: "team_other" }));
  await assert.rejects(authenticatedSmoke(c, preview, c.project.productionUrl));
  assert.equal(authHeaders.mock.callCount(), 0);
  assert.equal(requests.length, 0);
});

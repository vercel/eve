import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentInfoResponseError } from "#client/agent-info-error.js";
import { Client } from "#client/client.js";
import { ClientError, ClientSessionStrandedError } from "#client/client-error.js";
import { HealthResponseError } from "#client/health-response-error.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { createTestAgentInfoResult } from "#testing/channel-fixtures/agent-info-fixture.js";
import { resolveTestVercelTarget } from "#testing/auth-oidc/verified-vercel-target.js";
import { resolveRemoteDevelopmentClientOptions } from "#services/dev-client/client-options.js";
import { createDevelopmentCredentialGate } from "#services/dev-client/credential-gate.js";
import { EVE_MESSAGE_STREAM_VERSION, EVE_STREAM_VERSION_HEADER } from "#protocol/session-http.js";
import { encodeLine } from "#protocol/session-events/envelope.js";

const AGENT_INFO = createTestAgentInfoResult({
  agentRoot: "/tmp/weather-agent/agent",
  appRoot: "/tmp/weather-agent",
  name: "Weather Agent",
});

function testBinding(
  logicalPath: string,
  owner:
    | { readonly kind: "application" }
    | { readonly feature: string; readonly kind: "framework" },
) {
  return {
    backing: {
      externalDependencies: [],
      kind: "filesystem" as const,
      sourcePath: `/tmp/weather-agent/agent/${logicalPath}`,
    },
    logicalPath,
    owner,
  };
}

function endedStream(): Response {
  return new Response(
    encodeLine({
      at: "2026-10-20T00:00:00.000Z",
      facts: [
        { type: "delivery.admitted", data: { deliveryId: "delivery_1" } },
        { type: "delivery.settled", data: { deliveryId: "delivery_1", outcome: "ignored" } },
        { type: "session.ended", data: { outcome: "completed" } },
      ],
    }),
    {
      headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
    },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Client request policy", () => {
  it("forwards inspection cancellation without changing authentication", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(AGENT_INFO));
    const controller = new AbortController();
    const client = new Client({ baseUrl: "https://eve.test", auth: { bearer: "test-token" } });
    await client.info({ signal: controller.signal });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal).toBe(controller.signal);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token");
  });

  it("rejects malformed health payloads", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ ok: true, status: "ready", workflowId: "wf", extra: true }),
    );

    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.health()).rejects.toThrow(HealthResponseError);
  });

  it("requires a base URL and sends an empty one to same-origin routes", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }));
    // @ts-expect-error A direct client names its base URL; pass "" for same-origin routes.
    void (() => new Client({}));

    await new Client({ baseUrl: "" }).health();

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/eve/v1/health");
  });

  it("includes base URL query parameters on every agent request", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(AGENT_INFO))
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({ sessionId: "session_1", deliveryId: "delivery_1" }, { status: 202 }),
      )
      .mockResolvedValueOnce(endedStream());
    const client = new Client({
      baseUrl: "https://eve.test?x-vercel-protection-bypass=secret",
    });

    await client.info();
    await client.health();
    await client.fetch("/custom");
    await (await client.sessions.create({ message: "hello" })).delivery.result();

    expect(fetchMock.mock.calls).toHaveLength(5);
    for (const [request] of fetchMock.mock.calls) {
      expect(new URL(String(request)).searchParams.get("x-vercel-protection-bypass")).toBe(
        "secret",
      );
    }
  });

  it.each([
    { redirect: undefined, credentials: undefined },
    { redirect: "manual", credentials: "include" },
    { redirect: "error", credentials: "same-origin" },
  ] as const)(
    "applies request policies ($redirect, $credentials) to info, health, raw fetch, and sessions",
    async ({ redirect, credentials }) => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json(AGENT_INFO))
        .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(
          Response.json({ sessionId: "session_1", deliveryId: "delivery_1" }, { status: 202 }),
        )
        .mockResolvedValueOnce(endedStream());
      const client = new Client({
        baseUrl: "https://eve.test",
        headers: { "x-client-credential": "test-only-credential" },
        credentials,
        redirect,
      });

      await client.info();
      await client.health();
      await client.fetch("/custom", { redirect: "follow" });
      await (await client.sessions.create({ message: "hello" })).delivery.result();

      expect(fetchMock.mock.calls).toHaveLength(5);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init?.credentials).toBe(credentials);
        expect(init?.redirect).toBe(redirect ?? "error");
        expect(new Headers(init?.headers).get("x-client-credential")).toBe("test-only-credential");
      }
    },
  );

  it("fails fast when a stream redirect is rejected by policy", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(
          new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
        );
      const client = new Client({ baseUrl: "https://eve.test" });
      const failed = client.sessions
        .attach("session-1")
        .stream({ follow: false })
        [Symbol.asyncIterator]()
        .next()
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();

      expect(await failed).toMatchObject({
        message: expect.stringContaining("refused a redirect"),
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a raw fetch to override credentials but not redirect", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
    const client = new Client({ baseUrl: "https://eve.test", credentials: "include" });

    await client.fetch("/custom", { credentials: "omit", redirect: "follow" });
    await client.fetch("/custom");

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      credentials: "include",
      redirect: "error",
    });
  });

  it("expands vercelOidc auth into the bearer and trusted-oidc headers", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(AGENT_INFO));
    const client = new Client({
      baseUrl: "https://eve.test",
      auth: { vercelOidc: { token: () => Promise.resolve("oidc-tok") } },
    });

    await client.info();

    const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(sent.get("authorization")).toBe("Bearer oidc-tok");
    expect(sent.get("x-vercel-trusted-oidc-idp-token")).toBe("oidc-tok");
  });

  it("lets turn authorization override the client bearer while retaining trusted OIDC", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ sessionId: "session_1", deliveryId: "delivery_1" }, { status: 202 }),
      )
      .mockResolvedValueOnce(endedStream());
    const client = new Client({
      baseUrl: "https://eve.test",
      auth: { vercelOidc: { token: "oidc-tok" } },
    });

    await (
      await client.sessions.create({
        headers: { authorization: "Bearer application-user" },
        message: "hello",
      })
    ).delivery.result();

    expect(fetchMock.mock.calls).toHaveLength(2);
    for (const [, init] of fetchMock.mock.calls) {
      const sent = new Headers(init?.headers);
      expect(sent.get("authorization")).toBe("Bearer application-user");
      expect(sent.get("x-vercel-trusted-oidc-idp-token")).toBe("oidc-tok");
    }
  });

  it("sends a file part's bytes as a data: URL", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ sessionId: "session_1", deliveryId: "delivery_1" }, { status: 202 }),
      )
      .mockResolvedValueOnce(endedStream());
    const client = new Client({ baseUrl: "https://eve.test" });
    const hello = new TextEncoder().encode("hello");

    await (
      await client.sessions.create({
        message: [
          { text: "Two copies of a note.", type: "text" },
          { data: hello, mediaType: "text/plain", type: "file" },
          { data: hello.buffer, filename: "note.txt", mediaType: "text/plain", type: "file" },
          { data: new URL("https://files.test/note.txt"), mediaType: "text/plain", type: "file" },
        ],
      })
    ).delivery.result();

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.message).toEqual([
      { text: "Two copies of a note.", type: "text" },
      { data: "data:text/plain;base64,aGVsbG8=", mediaType: "text/plain", type: "file" },
      {
        data: "data:text/plain;base64,aGVsbG8=",
        filename: "note.txt",
        mediaType: "text/plain",
        type: "file",
      },
      { data: "https://files.test/note.txt", mediaType: "text/plain", type: "file" },
    ]);
  });

  it("preserves the original rejection from raw fetch", async () => {
    const failure = new TypeError("fetch failed");
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(failure);
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.fetch("/custom")).rejects.toBe(failure);
  });

  it("includes response headers in info request errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Redirecting...", {
        status: 302,
        headers: { location: "https://vercel.com/sso-api?url=https://eve.test" },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test", redirect: "manual" });

    const error = await client.info().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ClientError);
    expect((error as ClientError).headers.location).toBe(
      "https://vercel.com/sso-api?url=https://eve.test",
    );
  });

  it("keeps an in-flight remote request on one credential snapshot after rollback", async () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "bypass-secret");
    const target = await resolveTestVercelTarget({ host: "eve.test", projectId: "prj_eve" });
    const credentials = createDevelopmentCredentialGate("https://eve.test");
    const rollback = credentials.authorize({
      target,
      resolveToken: async () => "candidate-token",
    });
    const client = new Client(
      resolveRemoteDevelopmentClientOptions({ credentials, serverUrl: "https://eve.test" }),
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));

    const request = client.fetch("/eve/v1/info");
    rollback();
    await request;

    const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(sent.get("authorization")).toBe("Bearer candidate-token");
    expect(sent.get("x-vercel-protection-bypass")).toBe("bypass-secret");
    expect(sent.get("x-vercel-trusted-oidc-idp-token")).toBe("candidate-token");
    await expect(credentials.resolveToken()).resolves.toBe("");
  });

  it("accepts a tool whose undefined output schema was omitted during JSON serialization", async () => {
    const owner = { feature: "eve:defaults", kind: "framework" as const };
    const toolWithoutOutputSchema = {
      binding: testBinding("tools/web_search.ts", owner),
      description: "Search the web",
      hasAuth: false,
      hasExecute: false,
      hasModelOutputProjection: false,
      hasOutputSchema: false,
      inputSchema: null,
      logicalPath: "tools/web_search.ts",
      name: "web_search",
      owner,
      requiresApproval: false,
      sourceId: "eve:defaults:tools/web_search.ts",
      sourceKind: "module",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        tools: {
          ...AGENT_INFO.tools,
          static: [toolWithoutOutputSchema],
        },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info.tools.static[0]).toMatchObject({
      hasOutputSchema: false,
      name: "web_search",
    });
    expect(info.tools.static[0]).not.toHaveProperty("outputSchema");
  });

  it.each(["extensions/crm", ""])(
    "validates extension mount identity %j in agent info",
    async (mountId) => {
      const owner = {
        kind: "extension" as const,
        mountId,
        namespace: "crm",
        packageName: "@acme/crm",
      };
      const instructions = {
        content: "Review customer requests.",
        logicalPath: "instructions/crm.md",
        name: "crm",
        owner,
        role: "system",
        sourceId: "ext:crm:instructions.md",
        sourceKind: "markdown",
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          ...AGENT_INFO,
          instructions: { ...AGENT_INFO.instructions, static: [instructions] },
        }),
      );
      const client = new Client({ baseUrl: "https://eve.test" });

      if (mountId === "") {
        await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
      } else {
        const info = await client.info();
        expect(info.instructions.static[0]?.owner).toEqual(owner);
      }
    },
  );

  it("accepts mount provenance for extension tools and application overrides", async () => {
    const mountId = "extensions/crm";
    const owners = [
      { kind: "extension", mountId, namespace: "crm", packageName: "@acme/crm" },
      { kind: "application" },
    ];
    const tools = owners.map((owner, index) => ({
      binding: {
        backing: {
          kind: "filesystem",
          sourcePath: `/app/tools/${index}.ts`,
          externalDependencies: [],
          mountId,
        },
        logicalPath: `tools/${index}.ts`,
        owner,
      },
      description: "Read account",
      hasAuth: false,
      hasExecute: true,
      hasModelOutputProjection: false,
      hasOutputSchema: false,
      inputSchema: {},
      logicalPath: `tools/${index}.ts`,
      name: `crm__${index}`,
      owner,
      requiresApproval: false,
      sourceId: `tools/${index}.ts`,
      sourceKind: "module",
    }));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ...AGENT_INFO, tools: { ...AGENT_INFO.tools, static: tools } }),
    );
    const info = await new Client({ baseUrl: "https://eve.test" }).info();
    expect(info.tools.static.map((tool) => tool.binding?.backing)).toEqual(
      tools.map((tool) => tool.binding.backing),
    );
  });

  it("accepts the legacy optional instrumentation field in v4 agent info", async () => {
    const owner = { kind: "application" as const };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        instrumentation: {
          binding: testBinding("instrumentation.ts", owner),
          logicalPath: "instrumentation.ts",
          owner,
          sourceId: "instrumentation.ts",
          sourceKind: "module",
        },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info.instrumentation?.logicalPath).toBe("instrumentation.ts");
  });

  it("marks legacy kernel effect options as unrecognized", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        kernelEffects: [
          {
            action: "task-cancel",
            audience: ["root-session", "delegated-task-child"],
            kind: "background-task",
            sourceId: "tools/task.ts",
          },
        ],
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info.kernelEffects).toEqual([
      {
        action: "unrecognized",
        audience: ["root-session", "unrecognized"],
        kind: "unrecognized",
        sourceId: "tools/task.ts",
      },
    ]);
  });

  it("ignores fields added by a newer server", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        addedByNewerServer: true,
        agent: { ...AGENT_INFO.agent, addedByNewerServer: { nested: true } },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info).not.toHaveProperty("addedByNewerServer");
    expect(info.agent).not.toHaveProperty("addedByNewerServer");
    expect(info.agent.name).toBe("Weather Agent");
  });

  it("reads enum values added by a newer server as unrecognized", async () => {
    const owner = { kind: "application" as const };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        agent: {
          ...AGENT_INFO.agent,
          model: {
            ...AGENT_INFO.agent.model,
            endpoint: { connected: true, credential: "passkey", kind: "gateway" },
          },
        },
        channels: {
          ...AGENT_INFO.channels,
          routes: [
            {
              logicalPath: "channels/events.ts",
              method: "SUBSCRIBE",
              name: "events",
              owner,
              sourceId: "channels/events.ts",
              sourceKind: "stream",
              urlPath: "/events",
            },
          ],
        },
        mode: "preview",
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info.mode).toBe("unrecognized");
    expect(info.agent.model.endpoint).toEqual({
      connected: true,
      credential: "unrecognized",
      kind: "gateway",
    });
    expect(info.channels.routes[0]).toMatchObject({
      method: "unrecognized",
      sourceKind: "unrecognized",
    });
  });

  it.each([
    ["missing", undefined],
    ["non-string", 42],
  ])("rejects a %s enum value instead of reading it as unrecognized", async (_case, mode) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...AGENT_INFO, mode }));
    const client = new Client({ baseUrl: "https://eve.test" });

    const error = await client.info().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AgentInfoResponseError);
    expect((error as AgentInfoResponseError).issues.join("\n")).toContain("mode");
  });

  it.each([
    ["missing", undefined],
    ["non-string", 42],
  ])("still requires a binding when a source kind is %s", async (_case, sourceKind) => {
    const { binding: _binding, ...unbound } = AGENT_INFO.sandbox;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ...AGENT_INFO, sandbox: { ...unbound, sourceKind } }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("accepts several unrecognized channel methods on one path", async () => {
    const owner = { kind: "application" as const };
    const route = (method: string) => ({
      binding: testBinding(`channels/${method}.ts`, owner),
      logicalPath: `channels/${method}.ts`,
      method,
      name: method,
      owner,
      sourceId: `channels/${method}.ts`,
      sourceKind: "module",
      urlPath: "/events",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        channels: { ...AGENT_INFO.channels, routes: [route("QUERY"), route("SUBSCRIBE")] },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const info = await client.info();

    expect(info.channels.routes.map((entry) => entry.method)).toEqual([
      "unrecognized",
      "unrecognized",
    ]);
  });

  it.each([
    [4, "Upgrade eve in the agent and redeploy it."],
    [6, "Upgrade the eve package this client runs from."],
  ])(
    "names the side to upgrade when the server sends agent-info version %i",
    async (version, hint) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...AGENT_INFO, version }));
      const client = new Client({ baseUrl: "https://eve.test" });

      const error = await client.info().catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(AgentInfoResponseError);
      expect((error as AgentInfoResponseError).issues).toEqual([
        `version: the server sent agent-info version ${version}, but this client reads version 5. ${hint}`,
      ]);
    },
  );

  it("rejects duplicate public identities in the agent info payload", async () => {
    const owner = { kind: "application" as const };
    const tool = {
      binding: testBinding("tools/weather.ts", owner),
      description: "Gets weather.",
      hasAuth: false,
      hasExecute: true,
      hasModelOutputProjection: false,
      hasOutputSchema: false,
      inputSchema: { type: "object" },
      logicalPath: "tools/weather.ts",
      name: "weather",
      owner,
      requiresApproval: false,
      sourceId: "tools/weather.ts",
      sourceKind: "module",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        tools: {
          ...AGENT_INFO.tools,
          static: [
            tool,
            {
              ...tool,
              binding: testBinding("tools/forecast.ts", owner),
              logicalPath: "tools/forecast.ts",
              sourceId: "tools/forecast.ts",
            },
          ],
        },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("rejects normalized channel-route collisions in the agent info payload", async () => {
    const owner = { kind: "application" as const };
    const route = {
      binding: testBinding("channels/users.ts", owner),
      logicalPath: "channels/users.ts",
      method: "GET" as const,
      name: "users",
      owner,
      sourceId: "channels/users.ts",
      sourceKind: "module",
      urlPath: "/users/:id",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        channels: {
          ...AGENT_INFO.channels,
          routes: [
            route,
            {
              ...route,
              binding: testBinding("channels/profiles.ts", owner),
              logicalPath: "channels/profiles.ts",
              name: "profiles",
              sourceId: "channels/profiles.ts",
              urlPath: "/users/[profile]",
            },
          ],
        },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("rejects source provenance that disagrees with its compiled binding", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        ...AGENT_INFO,
        sandbox: {
          ...AGENT_INFO.sandbox,
          binding: { ...AGENT_INFO.sandbox.binding, logicalPath: "sandbox/other.ts" },
        },
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("rejects collection totals that disagree with their entries", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ...AGENT_INFO, subagents: { local: [], total: 1 } }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("rejects a non-Eve response from the agent info route", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ kind: "eve-agent-info", version: 1 }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("rejects an incomplete agent info payload", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        agent: {
          model: {
            id: "openai/gpt-5.5",
            routing: { kind: "gateway", target: "openai" },
          },
        },
        diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
        kind: "eve-agent-info",
        version: 5,
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it("names the offending fields when the agent info payload is incomplete", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        agent: {
          model: {
            id: "openai/gpt-5.5",
            routing: { kind: "gateway", target: "openai" },
          },
        },
        diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
        kind: "eve-agent-info",
        version: 5,
      }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    const error = await client.info().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AgentInfoResponseError);
    expect((error as AgentInfoResponseError).issues.length).toBeGreaterThan(0);
    expect((error as AgentInfoResponseError).message).toContain(":");
  });

  it("rejects a non-JSON body from the agent info route", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
    );
    const client = new Client({ baseUrl: "https://eve.test" });

    await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
  });

  it.each([null, { kind: "gateway", connected: true }, { kind: "external" }])(
    "rejects an invalid model endpoint from the agent info route",
    async (endpoint) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          ...AGENT_INFO,
          agent: {
            ...AGENT_INFO.agent,
            model: { ...AGENT_INFO.agent.model, endpoint },
          },
        }),
      );
      const client = new Client({ baseUrl: "https://eve.test" });

      await expect(client.info()).rejects.toThrow(AgentInfoResponseError);
    },
  );
});

describe("ClientSession.uploadFile", () => {
  const UPLOAD_ID = "3f8d1c1a-0b8f-4e57-9a6e-1c0f4e3d2a10";
  const UPLOAD_DATA = `eve-upload:${UPLOAD_ID}`;

  interface RecordedRequest {
    readonly body: RequestInit["body"];
    readonly headers: Headers;
    readonly method: string | undefined;
    readonly signal: AbortSignal | null | undefined;
    readonly url: URL;
  }

  function byteLength(body: RequestInit["body"]): number {
    if (body instanceof Blob) return body.size;
    if (body instanceof Uint8Array) return body.byteLength;
    if (body instanceof ArrayBuffer) return body.byteLength;
    return 0;
  }

  function acceptedUpload(request: RecordedRequest): Response {
    const mediaType = request.headers.get("content-type") ?? "";
    const filename = request.url.searchParams.get("filename") ?? undefined;
    return Response.json(
      {
        ok: true,
        id: UPLOAD_ID,
        data: UPLOAD_DATA,
        mediaType,
        ...(filename !== undefined && { filename }),
        size: byteLength(request.body),
      },
      { status: 201 },
    );
  }

  function recordRequests(
    accept: (request: RecordedRequest) => Response = acceptedUpload,
  ): RecordedRequest[] {
    const requests: RecordedRequest[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url = new URL(
        String(request instanceof Request ? request.url : request),
        "https://eve.test",
      );
      const recorded: RecordedRequest = {
        body: init?.body,
        headers: new Headers(init?.headers),
        method: init?.method,
        signal: init?.signal,
        url,
      };
      requests.push(recorded);
      if (url.pathname.endsWith("/files")) return accept(recorded);
      if ((init?.method ?? "GET") === "POST")
        return Response.json({ deliveryId: "delivery_1", sessionId: "session_1" }, { status: 202 });
      return endedStream();
    });
    return requests;
  }

  function attachedSession() {
    return new Client({ baseUrl: "https://eve.test" }).sessions.attach("session_1");
  }

  it("uploads a File with its own name and media type", async () => {
    const requests = recordRequests();
    const file = new File(["hello"], "quarterly report (final).txt", { type: "text/plain" });

    const uploaded = await attachedSession().uploadFile(file);

    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request!.method).toBe("POST");
    expect(request!.url.toString()).toBe(
      "https://eve.test/eve/v1/session/session_1/files?filename=quarterly+report+%28final%29.txt",
    );
    expect(request!.headers.get("content-type")).toBe("text/plain");
    expect(request!.body).toBe(file);
    expect(uploaded).toEqual({
      type: "file",
      id: UPLOAD_ID,
      data: UPLOAD_DATA,
      mediaType: "text/plain",
      filename: "quarterly report (final).txt",
      size: 5,
    });
  });

  it("uploads a Blob from its media type alone", async () => {
    const requests = recordRequests();
    const blob = new Blob(["hello"], { type: "image/png" });

    const uploaded = await attachedSession().uploadFile(blob);

    const [request] = requests;
    expect(request!.url.toString()).toBe("https://eve.test/eve/v1/session/session_1/files");
    expect(request!.headers.get("content-type")).toBe("image/png");
    expect(request!.body).toBe(blob);
    expect(uploaded).toEqual({
      type: "file",
      id: UPLOAD_ID,
      data: UPLOAD_DATA,
      mediaType: "image/png",
      size: 5,
    });
    expect(uploaded).not.toHaveProperty("filename");
  });

  it("uploads raw bytes with explicit overrides, request headers, and a caller's signal", async () => {
    const requests = recordRequests();
    const client = new Client({
      baseUrl: "https://eve.test",
      headers: { "x-client-token": "client" },
    });
    const session = client.sessions.attach("session_1");
    const controller = new AbortController();
    const bytes = new TextEncoder().encode("hello");

    const copied = await session.uploadFile(bytes, {
      filename: "notes.md",
      mediaType: "text/markdown",
      headers: { "x-upload-token": "upload" },
      signal: controller.signal,
    });
    const buffered = await session.uploadFile(bytes.buffer, {
      filename: "notes.bin",
      mediaType: "application/x-custom",
    });

    expect(requests).toHaveLength(2);
    const [bytesRequest, bufferRequest] = requests;
    expect(bytesRequest!.url.searchParams.get("filename")).toBe("notes.md");
    expect(bytesRequest!.headers.get("content-type")).toBe("text/markdown");
    expect(bytesRequest!.headers.get("x-upload-token")).toBe("upload");
    expect(bytesRequest!.headers.get("x-client-token")).toBe("client");
    expect(bytesRequest!.signal).toBe(controller.signal);
    expect(bytesRequest!.body).not.toBe(bytes);
    expect(Array.from(new Uint8Array(bytesRequest!.body as Uint8Array))).toEqual(Array.from(bytes));
    expect(copied).toMatchObject({
      data: UPLOAD_DATA,
      filename: "notes.md",
      mediaType: "text/markdown",
      size: 5,
    });
    expect(bufferRequest!.body).toBe(bytes.buffer);
    expect(buffered).toMatchObject({
      data: UPLOAD_DATA,
      filename: "notes.bin",
      mediaType: "application/x-custom",
      size: 5,
    });
  });

  it("sends the returned upload as a clean file part without its id or size", async () => {
    const requests = recordRequests();
    const session = attachedSession();
    const uploaded = await session.uploadFile(
      new File(["hello"], "note.txt", { type: "text/plain" }),
    );
    expect(uploaded).toMatchObject({ id: UPLOAD_ID, size: 5 });

    await session.send([{ type: "text", text: "Read this note." }, uploaded]);

    const sent = requests.find(({ url }) => url.pathname === "/eve/v1/session/session_1");
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(String(sent?.body))).toEqual({
      message: [
        { type: "text", text: "Read this note." },
        { type: "file", data: UPLOAD_DATA, mediaType: "text/plain", filename: "note.txt" },
      ],
    });
  });

  it("maps upload refusals to ClientError with the server's status and message", async () => {
    const refusals = [
      Response.json(
        { error: "note.txt is larger than the 1000-byte upload limit.", ok: false },
        { status: 413 },
      ),
      Response.json(
        { error: "note.txt is not an allowed media type.", ok: false },
        { status: 415 },
      ),
    ];
    const requests = recordRequests(() => refusals.shift()!);
    const session = attachedSession();
    const file = new File(["hello"], "note.txt", { type: "text/plain" });

    const tooLarge = await session.uploadFile(file).catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(ClientError);
    expect(tooLarge).toMatchObject({ code: "http_error", status: 413 });
    expect((tooLarge as ClientError).message).toBe(
      "note.txt is larger than the 1000-byte upload limit.",
    );
    const unsupported = await session.uploadFile(file).catch((error: unknown) => error);
    expect(unsupported).toBeInstanceOf(ClientError);
    expect(unsupported).toMatchObject({ code: "http_error", status: 415 });
    expect((unsupported as ClientError).message).toBe("note.txt is not an allowed media type.");
    expect(requests).toHaveLength(2);
  });

  it("maps session refusals to the precise session errors", async () => {
    const refusals = [
      Response.json(
        { code: "session_not_active", error: "The session is no longer active." },
        { status: 409 },
      ),
      Response.json(
        {
          code: "session_stranded",
          error: "Another eve version built this session.",
          eveVersion: "eve@0.4.2",
        },
        { status: 409 },
      ),
    ];
    recordRequests(() => refusals.shift()!);
    const session = attachedSession();
    const file = new File(["hello"], "note.txt", { type: "text/plain" });

    const inactive = await session.uploadFile(file).catch((error: unknown) => error);
    expect(inactive).toBeInstanceOf(SessionNotActiveError);
    expect(inactive).toMatchObject({ code: "session_not_active", retryable: false });
    const stranded = await session.uploadFile(file).catch((error: unknown) => error);
    expect(stranded).toBeInstanceOf(ClientSessionStrandedError);
    expect(stranded).toMatchObject({
      code: "session_stranded",
      eveVersion: "eve@0.4.2",
      status: 409,
    });
  });
});

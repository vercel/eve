import { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import type { H3Event } from "nitro";
import {
  context as apiContext,
  propagation as apiPropagation,
  trace as apiTrace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  context as vendoredContext,
  trace as vendoredTrace,
} from "#compiled/@opentelemetry/api/index.js";

import {
  CHANNEL_SENTINEL,
  type CompiledChannel,
  setChannelInstrumentationKind,
} from "#channel/compiled-channel.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import { createInstrumentationHooks } from "#instrumentation/lifecycle.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime.js";
import { withOriginHopLimit } from "#channel/origin-hop-limit.js";
import { readRouteSessionCreator } from "#channel/route-context.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { setLogRecordSubscriber, type LogRecord } from "#context/logging.js";
import { SessionOriginHopLimitError, sessionOriginAttributes } from "#shared/session-origin.js";
import { readVercelProjectLink } from "#internal/vercel/project-link.js";
import { resolveVercelOidcCurrentProject } from "#channel/auth/vercel-oidc-project.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import { isAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";
import {
  dispatchChannelPreflightRequest,
  dispatchChannelRequest,
  dispatchChannelWebSocketRequest,
} from "#internal/nitro/routes/channel-dispatch.js";
import { HttpError } from "#channel/http-error.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";

vi.mock("#internal/nitro/routes/runtime-stack.js", () => ({
  resolveNitroChannelRuntimeBundle: vi.fn(),
}));

vi.mock("#internal/vercel/project-link.js", () => ({
  readVercelProjectLink: vi.fn(),
}));

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getWorld: async () => ({ getDeploymentId: async () => "dpl_test" }),
}));

const mockedResolveNitroChannelRuntimeBundle = vi.mocked(resolveNitroChannelRuntimeBundle);
const mockedReadVercelProjectLink = vi.mocked(readVercelProjectLink);
const runtime = {} as Runtime;
const DEVELOPMENT_ARTIFACTS_CONFIG = {
  appRoot: "/app/agent",
  kind: "development",
  moduleMapLoaderPath: "/eve/src/internal/authored-module-map-loader.ts",
} as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

function createRuntime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation: vi.fn(),
    dispatchSession: vi.fn(),
    getEventStream: vi.fn().mockResolvedValue(new ReadableStream()),
    getLineStream: vi.fn().mockResolvedValue(new ReadableStream()),
    getStreamTailIndex: vi.fn().mockResolvedValue(-1),
    resolveContinuation: vi.fn(),
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return {
    promise,
    reject,
    resolve,
  };
}

function registerChannelRequestTracing(enabled: boolean): void {
  registerInstrumentationRuntime({
    forceFlush: async () => undefined,
    idGenerator: new AgentSpanIdGenerator(),
    hooks: createInstrumentationHooks([]),
    otelSettings: {
      functionId: undefined,
      traceChannelRequests: enabled,
    },
    runInContext: (_operation, execute) => execute(),
    shutdown: async () => undefined,
  });
}

function createEvent(input?: {
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly method?: string;
  readonly params?: Record<string, string>;
  readonly requestIp?: string;
  readonly url?: string;
  readonly waitUntil?: (task: Promise<unknown>) => void;
}): H3Event {
  const request = new Request(input?.url ?? "https://eve.test/slack", {
    body: input?.body,
    headers: input?.headers,
    method: input?.method ?? "GET",
  });
  Object.assign(request, {
    ip: input?.requestIp ?? "127.0.0.1",
  });

  return {
    context: {
      params: input?.params ?? {},
    },
    req: request,
    res: { errHeaders: new Headers(), headers: new Headers() },
    waitUntil: input?.waitUntil,
  } as H3Event;
}

describe("selected agent CORS", () => {
  function mockServedChannels(cors: ResolvedChannelDefinition["cors"]) {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "served-agent",
      compiledArtifactsSource: { appRoot: "/served", kind: "disk" },
      channels: [
        {
          ...(cors !== undefined && { cors }),
          fetch: async () => new Response("ok"),
          logicalPath: "agent/channels/eve.ts",
          method: "GET",
          name: "eve",
          sourceId: "channel-eve",
          sourceKind: "module",
          urlPath: "/stream",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });
  }

  it("applies the selected agent's CORS policy to a response", async () => {
    mockServedChannels({ origin: ["https://allowed.test"] });

    const allowedEvent = createEvent({
      headers: { origin: "https://allowed.test" },
      url: "https://eve.test/stream",
    });
    const otherEvent = createEvent({
      headers: { origin: "https://other.test" },
      url: "https://eve.test/stream",
    });

    await dispatchChannelRequest(allowedEvent, "GET /stream", {} as never);
    await dispatchChannelRequest(otherEvent, "GET /stream", {} as never);

    expect(allowedEvent.res.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.test",
    );
    expect(otherEvent.res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers a preflight with the selected agent's policy", async () => {
    mockServedChannels({ origin: ["https://allowed.test"], methods: ["GET"] });
    const preflight = async (origin: string) => {
      const event = createEvent({
        headers: { origin, "access-control-request-method": "GET" },
        method: "OPTIONS",
        url: "https://eve.test/stream",
      });
      const response = await dispatchChannelPreflightRequest(event, "/stream", {} as never);
      return { event, status: response.status };
    };

    const allowed = await preflight("https://allowed.test");
    const other = await preflight("https://other.test");

    expect(allowed.status).toBe(204);
    expect(allowed.event.res.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.test",
    );
    expect(other.event.res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers 404 to a preflight when the selected agent has no CORS on that path", async () => {
    mockServedChannels(undefined);

    const response = await dispatchChannelPreflightRequest(
      createEvent({
        headers: { origin: "https://allowed.test", "access-control-request-method": "GET" },
        method: "OPTIONS",
        url: "https://eve.test/stream",
      }),
      "/stream",
      {} as never,
    );

    expect(response.status).toBe(404);
  });
});

describe("agent bundle resolution failures", () => {
  const failure = new Error("materialize failed for ref:private at /srv/secret");

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      "a channel request",
      async () => await dispatchChannelRequest(createEvent(), "GET /slack", {} as never),
    ],
    [
      "a preflight",
      async () =>
        await dispatchChannelPreflightRequest(
          createEvent({ method: "OPTIONS", url: "https://eve.test/stream" }),
          "/stream",
          {} as never,
        ),
    ],
  ])("answers %s with a structured 500 that hides the cause", async (_label, run) => {
    mockedResolveNitroChannelRuntimeBundle.mockRejectedValue(failure);

    const response = await run();

    expect(response.status).toBe(500);
    const body = (await response.json()) as { errorId: unknown };
    expect(body).toMatchObject({
      error: "The agent could not be loaded for this request.",
      ok: false,
    });
    expect(typeof body.errorId).toBe("string");
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("rejects a websocket upgrade with the same structured 500", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockRejectedValue(failure);

    const hooks = await dispatchChannelWebSocketRequest(
      createEvent(),
      "WEBSOCKET /ws",
      {} as never,
    );

    let thrown: unknown;
    try {
      hooks.upgrade?.(new Request("https://eve.test/ws"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(500);
    expect(await (thrown as Response).json()).toMatchObject({
      error: "The agent could not be loaded for this request.",
      ok: false,
    });
  });
});

describe("agent bundle resolution rejected with an HttpError", () => {
  const rejection = new HttpError(422, {
    code: "snapshot_missing",
    message: "No snapshot published.",
  });

  it.each([
    [
      "a channel request",
      async () => await dispatchChannelRequest(createEvent(), "GET /slack", {} as never),
    ],
    [
      "a preflight",
      async () =>
        await dispatchChannelPreflightRequest(
          createEvent({ method: "OPTIONS", url: "https://eve.test/stream" }),
          "/stream",
          {} as never,
        ),
    ],
  ])("answers %s with the error's own status and body", async (_label, run) => {
    mockedResolveNitroChannelRuntimeBundle.mockRejectedValue(rejection);

    const response = await run();

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "snapshot_missing",
      error: "No snapshot published.",
      ok: false,
    });
  });

  it("rejects a websocket upgrade with the error's own status", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockRejectedValue(rejection);

    const hooks = await dispatchChannelWebSocketRequest(
      createEvent(),
      "WEBSOCKET /ws",
      {} as never,
    );

    let thrown: unknown;
    try {
      hooks.upgrade?.(new Request("https://eve.test/ws"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(422);
  });
});

describe("dispatchChannelRequest", () => {
  it("supplies the current linked project to Vercel OIDC during local development", async () => {
    mockedReadVercelProjectLink
      .mockResolvedValueOnce({ orgId: "team_1", projectId: "prj_first" })
      .mockResolvedValueOnce({ orgId: "team_1", projectId: "prj_second" });
    const currentProjects: Array<Awaited<ReturnType<typeof resolveVercelOidcCurrentProject>>> = [];
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (request) => {
            currentProjects.push(await resolveVercelOidcCurrentProject(request));
            return new Response("ok");
          },
          fetch: async () => new Response("not used"),
          logicalPath: "agent/channels/eve.ts",
          method: "POST",
          name: "eve",
          sourceId: "channel-eve",
          sourceKind: "module",
          urlPath: "/eve/v1/session",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /eve/v1/session",
      DEVELOPMENT_ARTIFACTS_CONFIG,
    );
    const nextResponse = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /eve/v1/session",
      DEVELOPMENT_ARTIFACTS_CONFIG,
    );

    expect(response.status).toBe(200);
    expect(nextResponse.status).toBe(200);
    expect(currentProjects).toEqual([
      { environment: "development", projectId: "prj_first" },
      { environment: "development", projectId: "prj_second" },
    ]);
  });

  it("returns the response before background work settles when Nitro provides waitUntil", async () => {
    const deferred = createDeferred<void>();
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async (_request: Request, ctx: { waitUntil: (t: Promise<unknown>) => void }) => {
            ctx.waitUntil(deferred.promise);
            return new Response("ok");
          },
          logicalPath: "agent/channels/slack.ts",
          method: "POST",
          name: "slack",
          sourceId: "channel-slack",
          sourceKind: "module",
          urlPath: "/slack",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const responsePromise = dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    await expect(
      Promise.race([
        responsePromise.then(() => "response"),
        deferred.promise.then(() => "background"),
      ]),
    ).resolves.toBe("response");
    expect(waitUntil).toHaveBeenCalledTimes(1);

    const backgroundWork = waitUntil.mock.calls[0]?.[0];
    expect(backgroundWork).toBeInstanceOf(Promise);

    deferred.resolve();
    await backgroundWork;

    const response = await responsePromise;
    await expect(response.text()).resolves.toBe("ok");
  });

  it("hands the route handler a ctx.to() that hits another channel's receive", async () => {
    const targetReceive = vi.fn().mockResolvedValue({
      id: "sess_target",
      async send() {
        return { sessionId: "sess_target", status: "accepted" };
      },
      async respond() {
        return { sessionId: "sess_target", status: "accepted" };
      },
      async cancel() {
        return { status: "no_active_turn" };
      },
      async compact() {
        return { sessionId: "sess_target", status: "accepted" };
      },
      async clear() {
        return { sessionId: "sess_target", status: "accepted" };
      },
      async end() {
        return { previousSessionId: "sess_target", status: "reset" };
      },
      async getLineStream() {
        return new ReadableStream();
      },
      async getEventStream() {
        return new ReadableStream();
      },
      async getStreamTailIndex() {
        return -1;
      },
    });
    const targetDefinition: CompiledChannel = {
      __kind: CHANNEL_SENTINEL,
      routes: [],
      adapter: { kind: "channel:target" },
      receive: targetReceive,
    };

    let capturedArgs: RouteHandlerArgs | undefined;
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) => {
            capturedArgs = args;
            await args.to(targetDefinition, { foo: "bar" }).send("handoff", {
              auth: {
                attributes: {},
                authenticator: "app",
                principalId: "p",
                principalType: "user",
              },
            });
            return new Response("ok");
          },
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:source" },
          logicalPath: "agent/channels/webhook.ts",
          method: "POST",
          name: "webhook",
          sourceId: "channel-webhook",
          sourceKind: "module",
          urlPath: "/webhook",
        } satisfies ResolvedChannelDefinition,
        {
          handler: async () => new Response("ok"),
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:target" },
          definition: targetDefinition,
          receive: targetReceive,
          logicalPath: "agent/channels/target.ts",
          method: "POST",
          name: "target",
          sourceId: "channel-target",
          sourceKind: "module",
          urlPath: "/target",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /webhook",
      {} as never,
    );

    expect(response.status).toBe(200);
    expect(typeof capturedArgs?.to).toBe("function");
    expect(targetReceive).toHaveBeenCalledTimes(1);
    const [input, ctx] = targetReceive.mock.calls[0]!;
    expect(input.message).toBe("handoff");
    expect(input.target).toEqual({ foo: "bar" });
    expect(typeof ctx.from).toBe("function");
  });

  it("tags route sends with Vercel's request id", async () => {
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi.fn().mockResolvedValue({
        sessionId: "sess_route",
        status: "accepted",
      }),
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) => {
            await args.from("route-token").send("hello", {
              auth: null,
            });
            return new Response("ok");
          },
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:webhook" },
          logicalPath: "agent/channels/webhook.ts",
          method: "POST",
          name: "webhook",
          sourceId: "channel-webhook",
          sourceKind: "module",
          urlPath: "/webhook",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    const response = await dispatchChannelRequest(
      createEvent({
        headers: { "x-vercel-id": "iad1::abc123-1710000000000-deadbeef" },
        waitUntil: vi.fn(),
      }),
      "POST /webhook",
      {} as never,
    );

    expect(response.status).toBe(200);
    expect(vi.mocked(runtimeForTest.dispatchContinuation).mock.calls[0]?.[0].command).toMatchObject(
      { requestId: "iad1::abc123-1710000000000-deadbeef" },
    );
  });

  it("tags route sends with the Vercel deployment that accepted them", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi.fn().mockResolvedValue({
        sessionId: "sess_route",
        status: "accepted",
      }),
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) => {
            await args.from("route-token").send("hello", { auth: null });
            return new Response("ok");
          },
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:webhook" },
          logicalPath: "agent/channels/webhook.ts",
          method: "POST",
          name: "webhook",
          sourceId: "channel-webhook",
          sourceKind: "module",
          urlPath: "/webhook",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    await dispatchChannelRequest(createEvent({ waitUntil: vi.fn() }), "POST /webhook", {} as never);

    expect(vi.mocked(runtimeForTest.dispatchContinuation).mock.calls[0]?.[0].command).toMatchObject(
      { delivery: { acceptedDeploymentId: "dpl_current" } },
    );
  });

  it("tags ctx.to() sends with the Vercel deployment that accepted them", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi.fn().mockResolvedValue({
        sessionId: "sess_alert",
        status: "accepted",
      }),
    });
    const alerts: CompiledChannel = {
      __kind: CHANNEL_SENTINEL,
      routes: [],
      adapter: { kind: "channel:alerts" },
      receive: async ({ auth, message, target }, { from }) =>
        await from(String(target.address)).send(message, { auth }),
    };

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) => {
            await args.to(alerts, { address: "alert-42" }).send("alert reopened", { auth: null });
            return new Response("ok");
          },
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:webhook" },
          logicalPath: "agent/channels/webhook.ts",
          method: "POST",
          name: "webhook",
          sourceId: "channel-webhook",
          sourceKind: "module",
          urlPath: "/webhook",
        } satisfies ResolvedChannelDefinition,
        {
          handler: async () => new Response("ok"),
          fetch: async () => new Response("ok"),
          adapter: alerts.adapter,
          definition: alerts,
          receive: alerts.receive,
          logicalPath: "agent/channels/alerts.ts",
          method: "POST",
          name: "alerts",
          sourceId: "channel-alerts",
          sourceKind: "module",
          urlPath: "/alerts",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    await dispatchChannelRequest(createEvent({ waitUntil: vi.fn() }), "POST /webhook", {} as never);

    expect(vi.mocked(runtimeForTest.dispatchContinuation).mock.calls[0]?.[0].command).toMatchObject(
      {
        delivery: {
          acceptedDeploymentId: "dpl_current",
          channelKind: "channel:alerts",
          channelName: "alerts",
        },
      },
    );
  });

  it("supplies a channel-scoped end helper", async () => {
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi.fn().mockResolvedValue({
        previousSessionId: "sess_previous",
        status: "reset",
      }),
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) =>
            Response.json(
              await args.from("direct:+15551234567:+15557654321").end({
                reason: "User requested /new",
              }),
            ),
          fetch: async () => new Response("ok"),
          logicalPath: "agent/channels/imessage.ts",
          method: "POST",
          name: "imessage",
          sourceId: "channel-imessage",
          sourceKind: "module",
          urlPath: "/imessage",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /imessage",
      {} as never,
    );

    await expect(response.json()).resolves.toEqual({
      sessionId: "sess_previous",
      deliveryId: expect.any(String),
    });
    expect(runtimeForTest.dispatchContinuation).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "reset", reason: "User requested /new" },
      continuationToken: "imessage:direct:+15551234567:+15557654321",
    });
  });

  it("supplies a channel-scoped clear helper", async () => {
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi
        .fn()
        .mockResolvedValue({ sessionId: "sess_active", status: "accepted" }),
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) =>
            Response.json(await args.from("direct:+15551234567:+15557654321").clear()),
          fetch: async () => new Response("ok"),
          logicalPath: "agent/channels/imessage.ts",
          method: "POST",
          name: "imessage",
          sourceId: "channel-imessage",
          sourceKind: "module",
          urlPath: "/imessage",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /imessage",
      {} as never,
    );

    await expect(response.json()).resolves.toEqual({
      sessionId: "sess_active",
      deliveryId: expect.any(String),
    });
    expect(runtimeForTest.dispatchContinuation).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "clear" },
      continuationToken: "imessage:direct:+15551234567:+15557654321",
    });
  });

  it("does not invent a channel request id when Vercel did not send one", async () => {
    const runtimeForTest = createRuntime({
      dispatchContinuation: vi.fn().mockResolvedValue({
        sessionId: "sess_route",
        status: "accepted",
      }),
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          handler: async (_req, args) => {
            await args.from("route-token").send("hello", {
              auth: null,
            });
            return new Response("ok");
          },
          fetch: async () => new Response("ok"),
          adapter: { kind: "channel:webhook" },
          logicalPath: "agent/channels/webhook.ts",
          method: "POST",
          name: "webhook",
          sourceId: "channel-webhook",
          sourceKind: "module",
          urlPath: "/webhook",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime: runtimeForTest,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /webhook",
      {} as never,
    );

    expect(response.status).toBe(200);
    expect(
      vi.mocked(runtimeForTest.dispatchContinuation).mock.calls[0]?.[0].command,
    ).toHaveProperty("requestId", undefined);
  });

  it("hands websocket route handlers the same route args", async () => {
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    let capturedArgs: RouteHandlerArgs | undefined;

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async () => new Response("not used"),
          websocket: async (_req, args) => {
            capturedArgs = args;
            args.waitUntil(Promise.resolve());
            return {
              upgrade() {
                return { context: { ok: true } };
              },
            };
          },
          adapter: { kind: "channel:voice" },
          logicalPath: "agent/channels/voice.ts",
          method: "WEBSOCKET",
          name: "voice",
          sourceId: "channel-voice",
          sourceKind: "module",
          urlPath: "/voice",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const hooks = await dispatchChannelWebSocketRequest(
      createEvent({ requestIp: "203.0.113.4", waitUntil }),
      "WEBSOCKET /voice",
      {} as never,
    );

    await expect(
      Promise.resolve(hooks.upgrade?.(new Request("https://eve.test/voice"))),
    ).resolves.toEqual({
      context: { ok: true },
    });
    expect(capturedArgs?.requestIp).toBe("203.0.113.4");
    expect(typeof capturedArgs?.from).toBe("function");
    expect(typeof capturedArgs?.attachSession).toBe("function");
    expect(typeof capturedArgs?.to).toBe("function");
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it("rejects websocket upgrades when no websocket channel matches", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [],
      runtime,
    });

    const hooks = await dispatchChannelWebSocketRequest(
      createEvent({ waitUntil: vi.fn() }),
      "WEBSOCKET /missing",
      {} as never,
    );

    let thrown: unknown;
    try {
      hooks.upgrade?.(new Request("https://eve.test/missing"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
  });

  it("answers 400 without calling the handler when a route param is malformed", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch,
          logicalPath: "agent/channels/callback.ts",
          method: "GET",
          name: "callback",
          sourceId: "channel-callback",
          sourceKind: "module",
          urlPath: "/callback/:token",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ params: { token: "%ZZ" }, url: "https://eve.test/callback/%ZZ" }),
      "GET /callback/:token",
      {} as never,
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Malformed request path.", ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a websocket upgrade with 400 when a route param is malformed", async () => {
    const websocket = vi.fn(async () => ({ upgrade: () => ({ context: {} }) }));
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async () => new Response("not used"),
          websocket,
          logicalPath: "agent/channels/voice.ts",
          method: "WEBSOCKET",
          name: "voice",
          sourceId: "channel-voice",
          sourceKind: "module",
          urlPath: "/ws/:token",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const event = createEvent({ params: { token: "%ZZ" }, url: "https://eve.test/ws/%ZZ" });
    const hooks = await dispatchChannelWebSocketRequest(event, "WEBSOCKET /ws/:token", {} as never);

    let thrown: unknown;
    try {
      hooks.upgrade?.(event.req);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
    await expect((thrown as Response).json()).resolves.toEqual({
      error: "Malformed request path.",
      ok: false,
    });
    expect(websocket).not.toHaveBeenCalled();
  });

  it("logs and returns a 500 with an errorId when a handler throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async () => {
            throw new Error("handler exploded");
          },
          logicalPath: "agent/channels/slack.ts",
          method: "POST",
          name: "slack",
          sourceId: "channel-slack",
          sourceKind: "module",
          urlPath: "/slack",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { ok: boolean; errorId: string };
    expect(body.ok).toBe(false);
    expect(typeof body.errorId).toBe("string");

    const logged = errorSpy.mock.calls.find(([line]) =>
      String(line).includes("channel handler threw"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ channel: "slack", error: { errorId: body.errorId } });
    errorSpy.mockRestore();
  });

  it("logs rejected background tasks instead of silently swallowing them", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let drained: Promise<unknown> | undefined;
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>((task) => {
      drained = task;
    });

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async (_req, ctx: { waitUntil: (t: Promise<unknown>) => void }) => {
            ctx.waitUntil(Promise.reject(new Error("background blew up")));
            return new Response("ok");
          },
          logicalPath: "agent/channels/slack.ts",
          method: "POST",
          name: "slack",
          sourceId: "channel-slack",
          sourceKind: "module",
          urlPath: "/slack",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    expect(await response.text()).toBe("ok");
    expect(drained).toBeInstanceOf(Promise);
    await drained;

    const logged = errorSpy.mock.calls.find(([line]) =>
      String(line).includes("channel background task failed"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ channel: "slack" });
    errorSpy.mockRestore();
  });

  it("accepts a non-promise value passed to waitUntil", async () => {
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async (_req, ctx: { waitUntil: (t: Promise<unknown>) => void }) => {
            ctx.waitUntil("not a promise" as never);
            return new Response("ok");
          },
          logicalPath: "agent/channels/slack.ts",
          method: "POST",
          name: "slack",
          sourceId: "channel-slack",
          sourceKind: "module",
          urlPath: "/slack",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    expect(await response.text()).toBe("ok");
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBe("not a promise");
  });

  it("hands Nitro background work a streamed body registers after the handler returns", async () => {
    const deferred = createDeferred<void>();
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(
          async (_request, ctx: { waitUntil: (t: Promise<unknown>) => void }) =>
            new Response(
              new ReadableStream(
                {
                  pull(controller) {
                    ctx.waitUntil(deferred.promise);
                    controller.enqueue(new TextEncoder().encode("ok"));
                    controller.close();
                  },
                },
                { highWaterMark: 0 },
              ),
            ),
        ),
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );
    await expect(response.text()).resolves.toBe("ok");

    expect(waitUntil).toHaveBeenCalledTimes(1);
    let settled = false;
    const backgroundWork = waitUntil.mock.calls[0]![0].then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    deferred.resolve();
    await backgroundWork;
    expect(settled).toBe(true);
  });

  it("decodes route params but keeps encoded path separators encoded", async () => {
    const handler = vi.fn(async (_request: Request, args: RouteHandlerArgs) =>
      Response.json(args.params),
    );
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [slackChannel(async () => new Response("unused"), { handler })],
      runtime: createRuntime(),
    });

    const response = await dispatchChannelRequest(
      createEvent({ params: { file: "notes%2Fcaf%C3%A9.md", user: "a%5Cb" }, waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );

    await expect(response.json()).resolves.toEqual({ file: "notes%2Fcafé.md", user: "a%5Cb" });
  });

  it("does not call waitUntil when no background work is registered", async () => {
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async () => new Response("ok"),
          logicalPath: "agent/channels/slack.ts",
          method: "POST",
          name: "slack",
          sourceId: "channel-slack",
          sourceKind: "module",
          urlPath: "/slack",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    expect(waitUntil).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe("ok");
  });
});

describe("dispatchChannelRequest origin hop limit", () => {
  const wakes: Record<
    string,
    (args: RouteHandlerArgs, auth: SessionAuthContext) => Promise<unknown>
  > = {
    "route createSession": async (args, auth) =>
      await readRouteSessionCreator(args)!({ auth, input: { message: "wake" } }),
    "ctx.from send": async (args, auth) => await args.from("thread-1").send("wake", { auth }),
    "attachSession send": async (args, auth) =>
      await args.attachSession("sess_existing").send("wake", { auth }),
  };

  function agentAuth(hops: number): SessionAuthContext {
    return {
      attributes: sessionOriginAttributes({ kind: "person", hops, principal: "person-1" }),
      authenticator: "board",
      principalId: "agent-b",
      principalType: "agent",
    };
  }

  function serve(wake: (args: RouteHandlerArgs) => Promise<unknown>) {
    const inner = createRuntime({
      createSession: vi.fn().mockResolvedValue({ events: new ReadableStream(), sessionId: "s1" }),
      dispatchContinuation: vi.fn().mockResolvedValue({ sessionId: "s1", status: "accepted" }),
      dispatchSession: vi.fn().mockResolvedValue({ sessionId: "s1", status: "accepted" }),
    });
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(async () => new Response("unused"), {
          adapter: { kind: "channel:slack" },
          handler: async (_request, args) => {
            await wake(args);
            return new Response("accepted", { status: 202 });
          },
        }),
      ],
      runtime: withOriginHopLimit(inner),
    });
    return inner;
  }

  async function post(): Promise<Response> {
    return await dispatchChannelRequest(
      createEvent({ method: "POST", waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );
  }

  async function captureWarnings(run: () => Promise<unknown>): Promise<readonly LogRecord[]> {
    const records: LogRecord[] = [];
    setLogRecordSubscriber((record) => records.push(record));
    try {
      await run();
    } finally {
      setLogRecordSubscriber(undefined);
    }
    return records.filter((record) => record.level !== "debug");
  }

  it.each(Object.keys(wakes))(
    "answers an exhausted %s with a terminal 200, one warning and no wake",
    async (name) => {
      const inner = serve((args) => wakes[name]!(args, agentAuth(8)));
      let response: Response | undefined;
      const records = await captureWarnings(async () => {
        response = await post();
      });

      expect(response!.status).toBe(200);
      expect(await response!.json()).toEqual({ dropped: "origin_hop_limit_reached", ok: true });
      expect(inner.createSession).not.toHaveBeenCalled();
      expect(inner.dispatchContinuation).not.toHaveBeenCalled();
      expect(inner.dispatchSession).not.toHaveBeenCalled();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "warn",
        message: "origin hop limit reached; wake dropped",
        namespace: "channel.runtime",
      });
    },
  );

  it.each(Object.keys(wakes))("lets a %s one hop below the limit through", async (name) => {
    const inner = serve((args) => wakes[name]!(args, agentAuth(7)));
    const records = await captureWarnings(async () => {
      expect((await post()).status).toBe(202);
    });
    const delegated = [inner.createSession, inner.dispatchContinuation, inner.dispatchSession]
      .map((fn) => vi.mocked(fn).mock.calls.length)
      .reduce((a, b) => a + b, 0);
    expect(delegated).toBe(1);
    expect(records).toEqual([]);
  });

  describe("a handler that wakes a session for each delivery of a batch", () => {
    const batch = [
      { auth: agentAuth(0), thread: "thread-1" },
      { auth: agentAuth(8), thread: "thread-2" },
      { auth: agentAuth(0), thread: "thread-3" },
    ];

    function wokenThreads(inner: Runtime): string[] {
      return vi
        .mocked(inner.dispatchContinuation)
        .mock.calls.map(([request]) => JSON.stringify(request))
        .map((text) => /thread-\d/.exec(text)![0]);
    }

    it("delegates the valid wakes in order and answers normally when it catches each drop", async () => {
      const inner = serve(async (args) => {
        for (const { auth, thread } of batch) {
          try {
            await args.from(thread).send("wake", { auth });
          } catch (error) {
            if (!(error instanceof SessionOriginHopLimitError)) {
              throw error;
            }
          }
        }
      });
      let response: Response | undefined;
      const records = await captureWarnings(async () => {
        response = await post();
      });

      expect(response!.status).toBe(202);
      expect(await response!.text()).toBe("accepted");
      expect(wokenThreads(inner)).toEqual(["thread-1", "thread-3"]);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "warn",
        message: "origin hop limit reached; wake dropped",
        namespace: "channel.runtime",
      });
    });

    it("answers the terminal 200 and attempts no later delivery when it does not catch the drop", async () => {
      const inner = serve(async (args) => {
        for (const { auth, thread } of batch) {
          await args.from(thread).send("wake", { auth });
        }
      });
      let response: Response | undefined;
      const records = await captureWarnings(async () => {
        response = await post();
      });

      expect(response!.status).toBe(200);
      expect(await response!.json()).toEqual({ dropped: "origin_hop_limit_reached", ok: true });
      expect(wokenThreads(inner)).toEqual(["thread-1"]);
      expect(records).toHaveLength(1);
    });
  });
});

const w3cPropagator = {
  fields: () => ["traceparent"],
  inject: () => {},
  extract(context: unknown, carrier: unknown, getter: { get(c: unknown, k: string): unknown }) {
    const raw = getter.get(carrier, "traceparent");
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") {
      return context;
    }
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value);
    if (match === null) {
      return context;
    }
    return apiTrace.setSpanContext(context as never, {
      isRemote: true,
      spanId: match[2]!,
      traceFlags: parseInt(match[3]!, 16),
      traceId: match[1]!,
    });
  },
};

function parentSpanId(span: ReadableSpan): string | undefined {
  return (span as { parentSpanContext?: { spanId?: string } }).parentSpanContext?.spanId;
}

function slackChannel(
  fetch: ResolvedChannelDefinition["fetch"],
  overrides: Partial<ResolvedChannelDefinition> = {},
): ResolvedChannelDefinition {
  return {
    fetch,
    logicalPath: "agent/channels/slack.ts",
    method: "POST",
    name: "slack",
    sourceId: "channel-slack",
    sourceKind: "module",
    urlPath: "/slack",
    ...overrides,
  } satisfies ResolvedChannelDefinition;
}

function mockRouteSendRuntime(): Runtime {
  const tracedRuntime = createRuntime({
    dispatchContinuation: vi.fn().mockResolvedValue({ sessionId: "session-1", status: "accepted" }),
  });
  mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
    agentName: "test-agent",
    compiledArtifactsSource: { kind: "bundled" },
    channels: [
      slackChannel(async () => new Response("unused"), {
        adapter: { kind: "channel:slack" },
        handler: async (_request, args) => {
          await args.from("thread-1").send("hello", { auth: null });
          return new Response("ok");
        },
      }),
    ],
    runtime: tracedRuntime,
  });
  return tracedRuntime;
}

describe("dispatchChannelRequest tracing", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    apiContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    apiPropagation.setGlobalPropagator(w3cPropagator as never);
    apiTrace.setGlobalTracerProvider(provider);
    registerChannelRequestTracing(true);
  });

  afterEach(() => {
    registerChannelRequestTracing(false);
    apiTrace.disable();
    apiContext.disable();
    apiPropagation.disable();
  });

  async function finishedSpans(): Promise<ReadableSpan[]> {
    await provider.forceFlush();
    return exporter.getFinishedSpans();
  }

  async function dispatchAndConsume(
    ...args: Parameters<typeof dispatchChannelRequest>
  ): Promise<Response> {
    const response = await dispatchChannelRequest(...args);
    await response.clone().arrayBuffer();
    return response;
  }

  it("uses the semantic request name", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [slackChannel(async () => new Response("ok"))],
      runtime,
    });

    await dispatchAndConsume(createEvent({ waitUntil: vi.fn() }), "POST /slack", {} as never);

    const [span] = await finishedSpans();
    expect(span!.name).toBe("agent.channel.request");
    expect(span!.attributes["http.route"]).toBe("/slack");
    expect(span!.attributes["operation.name"]).toBe("agent.channel.request");
    expect(span!.attributes["resource.name"]).toBe("agent.channel.request");
  });

  it("emits one semantic SERVER span with route, method, channel, and status attributes", async () => {
    let agentContextDuringHandler = false;
    let spansDuringHandler = -1;
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(
          async () => {
            agentContextDuringHandler = isAgentTraceContext(vendoredContext.active());
            spansDuringHandler = exporter.getFinishedSpans().length;
            return new Response("ok");
          },
          { adapter: { kind: "channel:slack" } },
        ),
      ],
      runtime,
    });

    const response = await dispatchAndConsume(
      createEvent({ method: "POST", waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );

    expect(response.status).toBe(200);
    expect(agentContextDuringHandler).toBe(true);
    expect(spansDuringHandler).toBe(0);

    const spans = await finishedSpans();
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span!.name).toBe("agent.channel.request");
    expect(span!.kind).toBe(1);
    expect(span!.attributes).toMatchObject({
      "eve.channel.kind": "channel:slack",
      "eve.channel.name": "slack",
      "http.request.method": "POST",
      "http.response.status_code": 200,
      "http.route": "/slack",
      "server.address": "eve.test",
      "url.scheme": "https",
    });
    expect(span!.status.code).toBe(0);
  });

  it("stamps the instrumentation kind for a behaviorless authored channel, not the http adapter kind", async () => {
    const definition: CompiledChannel = {
      __kind: CHANNEL_SENTINEL,
      routes: [],
      adapter: { kind: "http" },
    };
    setChannelInstrumentationKind(definition, "channel:support");

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(async () => new Response("ok"), {
          adapter: { kind: "http" },
          definition,
        }),
      ],
      runtime,
    });

    await dispatchAndConsume(createEvent({ waitUntil: vi.fn() }), "POST /slack", {} as never);

    const [span] = await finishedSpans();
    expect(span!.attributes["eve.channel.kind"]).toBe("channel:support");
  });

  it("keeps the request span open until a streamed response body is consumed", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(
          async () =>
            new Response(
              new ReadableStream({
                pull(controller) {
                  controller.enqueue(new TextEncoder().encode("event"));
                  controller.close();
                },
              }),
            ),
        ),
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );

    expect((await finishedSpans()).map((span) => span.name)).toEqual([]);
    expect(await response.text()).toBe("event");
    expect((await finishedSpans()).map((span) => span.name)).toEqual(["agent.channel.request"]);
  });

  it("ends the request span when a streamed response body is cancelled", async () => {
    const sourceCancelled = createDeferred<unknown>();
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(
          async () =>
            new Response(
              new ReadableStream({ cancel: (reason) => sourceCancelled.resolve(reason) }),
            ),
        ),
      ],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );
    await response.body!.cancel("client gone");

    expect(await sourceCancelled.promise).toBe("client gone");
    expect((await finishedSpans()).map((span) => span.name)).toEqual(["agent.channel.request"]);
  });

  it("makes a span created inside the handler a child of the request span", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(async () => {
          await Promise.resolve();
          vendoredTrace.getTracer("test.nested").startSpan("hook.resume").end();
          return new Response("ok");
        }),
      ],
      runtime,
    });

    await dispatchAndConsume(createEvent({ waitUntil: vi.fn() }), "POST /slack", {} as never);

    const spans = await finishedSpans();
    const server = spans.find((span) => span.name === "agent.channel.request");
    const nested = spans.find((span) => span.name === "hook.resume");
    expect(server).toBeDefined();
    expect(nested).toBeDefined();
    expect(nested!.spanContext().traceId).toBe(server!.spanContext().traceId);
    expect(parentSpanId(nested!)).toBe(server!.spanContext().spanId);
  });

  it("captures the created SERVER span context on channel delivery metadata", async () => {
    const tracedRuntime = mockRouteSendRuntime();

    await dispatchAndConsume(
      createEvent({
        headers: {
          traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          "x-vercel-id": "iad1::request-1",
        },
        method: "POST",
        waitUntil: vi.fn(),
      }),
      "POST /slack",
      {} as never,
    );

    const [server] = await finishedSpans();
    const command = vi.mocked(tracedRuntime.dispatchContinuation).mock.calls[0]?.[0].command;
    const delivery = command?.kind === "send" ? command.delivery : undefined;
    expect(delivery).toMatchObject({
      channelKind: "channel:slack",
      channelName: "slack",
      requestId: "iad1::request-1",
      requestTraceContext: {
        spanId: server!.spanContext().spanId,
        traceFlags: server!.spanContext().traceFlags,
        traceId: server!.spanContext().traceId,
      },
    });
    expect(delivery?.requestTraceContext?.spanId).not.toBe("b7ad6b7169203331");
  });

  it("adopts an incoming traceparent as the request span's parent", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const parentId = "b7ad6b7169203331";
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [slackChannel(async () => new Response("ok"))],
      runtime,
    });

    await dispatchAndConsume(
      createEvent({
        headers: { traceparent: `00-${traceId}-${parentId}-01` },
        waitUntil: vi.fn(),
      }),
      "POST /slack",
      {} as never,
    );

    const [span] = await finishedSpans();
    expect(span!.spanContext().traceId).toBe(traceId);
    expect(parentSpanId(span!)).toBe(parentId);
  });

  it("marks failed request spans without exporting exception content", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        slackChannel(async () => {
          throw new Error("handler exploded");
        }),
      ],
      runtime,
    });

    const response = await dispatchAndConsume(
      createEvent({ waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { errorId: string; ok: boolean };
    expect(body.ok).toBe(false);
    expect(typeof body.errorId).toBe("string");

    const [span] = await finishedSpans();
    expect(span!.attributes["http.response.status_code"]).toBe(500);
    expect(span!.status.code).toBe(2);
    const exceptions = span!.events.filter((event) => event.name === "exception");
    expect(exceptions).toHaveLength(0);
    expect(span!.status.message).toBeUndefined();
    errorSpy.mockRestore();
  });

  it("records failure status and answers 500 when runtime-bundle resolution fails", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockRejectedValue(new Error("bundle boom"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await dispatchAndConsume(
      createEvent({ waitUntil: vi.fn() }),
      "POST /slack",
      {} as never,
    );
    expect(response.status).toBe(500);
    errorSpy.mockRestore();

    const [span] = await finishedSpans();
    expect(span!.name).toBe("agent.channel.request");
    expect(span!.attributes["http.response.status_code"]).toBe(500);
    expect(span!.status.code).toBe(2);
    expect(span!.events.filter((event) => event.name === "exception")).toHaveLength(0);
    expect(span!.status.message).toBeUndefined();
    expect(span!.attributes["eve.channel.name"]).toBeUndefined();
  });

  it("still emits a 404 span with the route but no channel identity when nothing matches", async () => {
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [],
      runtime,
    });

    const response = await dispatchAndConsume(
      createEvent({ waitUntil: vi.fn() }),
      "POST /missing",
      {} as never,
    );

    expect(response.status).toBe(404);

    const [span] = await finishedSpans();
    expect(span!.name).toBe("agent.channel.request");
    expect(span!.attributes["http.response.status_code"]).toBe(404);
    expect(span!.attributes["http.route"]).toBe("/missing");
    expect(span!.attributes["eve.channel.name"]).toBeUndefined();
    expect(span!.status.code).toBe(0);
  });

  it("keeps session ids, tokens, auth headers, bodies, and query strings off the span", async () => {
    const sessionId = "sess_secret123";
    const hookToken = "hooktoken_secret";
    const authSecret = "bearer_authsecret";
    const bodySecret = "body_payload_secret";

    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [
        {
          fetch: async () => new Response("ok"),
          logicalPath: "agent/channels/eve.ts",
          method: "POST",
          name: "eve",
          sourceId: "channel-eve",
          sourceKind: "module",
          urlPath: "/eve/v1/session/:sessionId",
        } satisfies ResolvedChannelDefinition,
      ],
      runtime,
    });

    const event = createEvent({
      body: bodySecret,
      headers: { authorization: authSecret, cookie: "eve_session=cookiesecret" },
      method: "POST",
      url: `https://eve.test/eve/v1/session/${sessionId}?token=${hookToken}`,
    });

    await dispatchAndConsume(event, "POST /eve/v1/session/:sessionId", {} as never);

    const [span] = await finishedSpans();
    expect(span!.name).toBe("agent.channel.request");
    const serialized = JSON.stringify({
      attributes: span!.attributes,
      events: span!.events,
      name: span!.name,
      status: span!.status,
    });
    for (const secret of [sessionId, hookToken, authSecret, bodySecret, "cookiesecret"]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe("dispatchChannelRequest without an OTel provider", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    apiTrace.disable();
    apiContext.disable();
    apiPropagation.disable();
    registerChannelRequestTracing(true);
  });

  afterEach(() => {
    registerChannelRequestTracing(false);
    apiTrace.disable();
  });

  it("handles the request identically and records no spans", async () => {
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [slackChannel(async () => new Response("ok"))],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("ok");
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });
});

describe("dispatchChannelRequest with request tracing not enabled", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    apiContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    apiPropagation.setGlobalPropagator(w3cPropagator as never);
    apiTrace.setGlobalTracerProvider(provider);
    registerChannelRequestTracing(false);
  });

  afterEach(() => {
    registerChannelRequestTracing(false);
    apiTrace.disable();
    apiContext.disable();
    apiPropagation.disable();
  });

  async function expectNoSpan(): Promise<void> {
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    mockedResolveNitroChannelRuntimeBundle.mockResolvedValue({
      agentName: "test-agent",
      compiledArtifactsSource: { kind: "bundled" },
      channels: [slackChannel(async () => new Response("ok"))],
      runtime,
    });

    const response = await dispatchChannelRequest(
      createEvent({ waitUntil }),
      "POST /slack",
      {} as never,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("ok");
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  }

  it("carries the active platform context without emitting an eve request span", async () => {
    const tracedRuntime = mockRouteSendRuntime();
    const platformSpan = apiTrace.getTracer("vercel").startSpan("vercel.function");

    await apiContext.with(apiTrace.setSpan(apiContext.active(), platformSpan), () =>
      dispatchChannelRequest(
        createEvent({ method: "POST", waitUntil: vi.fn() }),
        "POST /slack",
        {} as never,
      ),
    );
    platformSpan.end();

    const command = vi.mocked(tracedRuntime.dispatchContinuation).mock.calls[0]?.[0].command;
    const delivery = command?.kind === "send" ? command.delivery : undefined;
    expect(delivery?.requestTraceContext).toEqual({
      spanId: platformSpan.spanContext().spanId,
      traceFlags: platformSpan.spanContext().traceFlags,
      traceId: platformSpan.spanContext().traceId,
    });
    await provider.forceFlush();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["vercel.function"]);
  });

  it("emits no request span by default when the flag is unset", async () => {
    registerChannelRequestTracing(false);
    await expectNoSpan();
  });

  it("emits no request span when the flag is explicitly false", async () => {
    registerChannelRequestTracing(false);
    await expectNoSpan();
  });
});

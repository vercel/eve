import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createBacklogEndpoints } from "@workflow/world-postgres/kubernetes";
import { getRouterParams, H3, type H3Event } from "nitro/h3";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ChannelRouteDescriptor, ChannelRoutePlan } from "#shared/host-metadata.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import type { ChannelRouteMethod } from "#definitions/authoring/channel.js";
import { markBuiltInHealthHandler } from "#eve-channel/support.js";
import {
  EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV,
  EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV,
} from "#internal/application/build-output-environment.js";
import { WORKFLOW_BACKLOG_PATH } from "#shared/postgres-chart.js";
import { workflowEntryReference } from "#hosts/workflow/references.js";
import { installCompiledArtifactsOverride } from "#execution/session/runtime-artifacts-source.js";
import { EVE_DEV_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH } from "#schedules/internal/consumer-route.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import { resolveWorkflowModulePath } from "#internal/application/package.js";
import { createHostRouteTable, renderHostRoutes } from "#internal/nitro/host/host-routes.js";
import type { WorkflowBacklogModules } from "#internal/nitro/routes/workflow-backlog.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#protocol/routes.js";

const routeModules = vi.hoisted(() => ({
  dispatchChannelRequest: vi.fn(
    async (_event: unknown, routeKey: string) => new Response(`channel ${routeKey}`),
  ),
  dispatchChannelPreflightRequest: vi.fn(
    async (_event: unknown, _urlPath: string) =>
      new Response(null, { headers: { "access-control-allow-origin": "*" }, status: 204 }),
  ),
  dispatchChannelWebSocketRequest: vi.fn(async (_event: unknown) => ({})),
  dispatchScheduleTask: vi.fn(async (name: string) => `ran ${name}`),
  handleConnectionEventRequest: vi.fn(async () => new Response("connection")),
  handleScheduleCollectionConsumer: vi.fn(async () => new Response("schedule-consumer")),
  handleWorkflowBacklogRequest: vi.fn(
    async (_modules: WorkflowBacklogModules, _request: Request) => new Response("backlog"),
  ),
}));

vi.mock("#internal/nitro/routes/channel-dispatch.js", () => ({
  dispatchChannelPreflightRequest: routeModules.dispatchChannelPreflightRequest,
  dispatchChannelRequest: routeModules.dispatchChannelRequest,
  dispatchChannelWebSocketRequest: routeModules.dispatchChannelWebSocketRequest,
}));
vi.mock("#internal/nitro/routes/connection-events.js", () => ({
  handleConnectionEventRequest: routeModules.handleConnectionEventRequest,
}));
vi.mock("#internal/nitro/routes/schedule-collection-consumer.js", () => ({
  handleScheduleCollectionConsumer: routeModules.handleScheduleCollectionConsumer,
}));
vi.mock("#internal/nitro/routes/workflow-backlog.js", () => ({
  handleWorkflowBacklogRequest: routeModules.handleWorkflowBacklogRequest,
}));
vi.mock("#internal/nitro/routes/schedule-task.js", () => ({
  dispatchScheduleTask: routeModules.dispatchScheduleTask,
}));

const createDirectory = useTemporaryDirectories();
const artifactsConfig = { kind: "production" as const, sandboxScope: "test-scope" };

function channel(
  method: ChannelRouteMethod,
  urlPath: string,
  cors?: ChannelRouteDescriptor["cors"],
): ChannelRouteDescriptor {
  return {
    ...(cors && { cors }),
    kind: "channel",
    logicalPath: "channels/probe.ts",
    method,
    name: "probe",
    sourceId: "app:probe",
    sourceKind: "module",
    urlPath,
  };
}

function schedule(taskName: string, cron: string): ScheduleRegistration {
  return {
    cron,
    description: `Run ${taskName}.`,
    logicalPath: `schedules/${taskName}.md`,
    scheduleId: taskName,
    sourceId: `app:${taskName}`,
    taskName,
  };
}

function makeTarget(
  world?: string,
  channels?: readonly unknown[],
  vercelScheduleCollection = false,
): Pick<Parameters<typeof createHostRouteTable>[0], "agentConfig" | "channelRoutes"> {
  const channelRoutes: ChannelRoutePlan = {
    effective: [
      channel("GET", "/stream", {}),
      channel("POST", "/stream", {}),
      channel("GET", "/rooms/:id"),
      channel("WEBSOCKET", "/rooms/:id"),
      channel("GET", "/health"),
      channel("HEAD", "/health"),
      channel("WEBSOCKET", "/voice"),
    ],
    preflight: [{ cors: {}, method: "OPTIONS", sourceIds: ["app:probe"], urlPath: "/stream" }],
    shadowed: [],
  };
  return {
    agentConfig: {
      ...(channels !== undefined && {
        channels: Object.fromEntries(
          channels.map((entry, idx) => {
            const raw = entry as {
              readonly definition?: unknown;
              readonly handler?: unknown;
              readonly method?: string;
              readonly name?: string;
              readonly urlPath?: string;
            };
            const def =
              raw.definition ??
              (raw.method !== undefined && raw.urlPath !== undefined
                ? { routes: [{ handler: raw.handler, method: raw.method, path: raw.urlPath }] }
                : entry);
            return [raw.name ?? `ch-${idx}`, def];
          }),
        ),
      }),
      connections: {
        issues: defineMcpClientConnection({
          auth: {
            getToken: async () => ({ token: "credential" }),
            vercelConnect: {
              connector: "oauth/issues",
              experimental_events: { createAdapter: vi.fn(), verify: vi.fn() },
            },
          } as never,
          description: "Issues",
          experimental: { events: { onEvent: () => undefined } },
          url: "https://issues.example/mcp",
        }) as never,
      },
      ...(world !== undefined && { experimental: { workflow: { world } } }),
      name: "probe-agent",
      ...(vercelScheduleCollection && {
        schedules: {
          reminders: defineDynamicSchedules({
            auth: () => null,
            inputSchema: z.object({ task: z.string() }),
            run: async () => {},
            tool: false,
          }),
        },
      }),
    } as never,
    channelRoutes,
  };
}

async function serve(input: {
  readonly channels?: readonly unknown[];
  readonly mode: "development" | "production";
  readonly scheduleRegistrations?: readonly ScheduleRegistration[];
  readonly vercel?: boolean;
  readonly vercelScheduleCollection?: boolean;
  readonly world?: string;
}) {
  const directory = await createDirectory("eve-host-routes-");
  const workflowsPath = join(directory, "workflows.mjs");
  const workflowWorldPluginPath = join(directory, "workflow-world.mjs");
  await writeFile(
    workflowsPath,
    "export async function POST(request) { return new Response(`flow ${request.method}`); }\n",
  );
  await writeFile(
    workflowWorldPluginPath,
    "export async function installWorkflowWorldPlugin() {}\n",
  );

  const routes = await renderHostRoutes(
    createHostRouteTable({
      ...makeTarget(input.world, input.channels, input.vercelScheduleCollection),
      mode: input.mode,
      scheduleRegistrations: input.scheduleRegistrations ?? [],
      vercel: input.vercel ?? false,
    }),
    {
      appRoot: process.cwd(),
      artifactsConfig,
      artifactsConfigPath: join(directory, "route-config.json"),
      workflowArtifacts: {
        stepTargets: [],
        stepsPath: join(directory, "steps.mjs"),
        workflowsPath,
      },
      workflowWorldPluginPath,
      timezoneRunner: true,
    },
  );

  const modules = new Map<string, { default: unknown }>();
  const urls = new Map<string, string>();
  for (const [index, [id, source]] of Object.entries(routes.virtual).entries()) {
    let linked = source;
    for (const [specifier, path] of source.matchAll(/"text:([^"]+)"/g)) {
      const textFile = join(directory, `text-${index}.mjs`);
      await writeFile(textFile, `export default ${JSON.stringify(await readFile(path!, "utf8"))};`);
      linked = linked.replace(specifier, JSON.stringify(pathToFileURL(textFile).href));
    }
    for (const [virtualId, url] of urls) {
      linked = linked.replaceAll(JSON.stringify(virtualId), JSON.stringify(url));
    }
    const file = join(directory, `virtual-${index}.mjs`);
    await writeFile(file, linked);
    urls.set(id, pathToFileURL(file).href);
    modules.set(id, await import(pathToFileURL(file).href));
  }
  const load = async (handler: string) =>
    (modules.get(handler) ?? (await import(pathToFileURL(handler).href))).default;

  const app = new H3();
  const wsApp = new H3();
  for (const entry of routes.handlers) {
    const handler = (await load(entry.handler)) as Parameters<H3["all"]>[1];
    if (entry.ws === true) wsApp.all(entry.route, handler);
    else if (entry.method === undefined) app.all(entry.route, handler);
    else app.on(entry.method, entry.route, handler);
  }
  return {
    fetch: (path: string, init?: RequestInit) =>
      app.fetch(new Request(`http://localhost${path}`, init)),
    fetchWs: (path: string, init?: RequestInit) =>
      wsApp.fetch(new Request(`http://localhost${path}`, init)),
    load,
    routes,
  };
}

describe("rendered host routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("registers GET channel routes with head: false, explicit HEAD separately, and WEBSOCKET with ws: true", async () => {
    const { routes } = await serve({ mode: "production" });
    const entriesAt = (route: string) =>
      routes.handlers
        .filter((entry) => entry.route === route)
        .map((entry) => ({ head: entry.head, method: entry.method, ws: entry.ws }));
    const handlerAt = (route: string, method: string) =>
      routes.handlers.find((entry) => entry.route === route && entry.method === method)?.handler;

    expect(entriesAt("/stream")).toEqual([
      { head: false, method: "GET", ws: undefined },
      { head: undefined, method: "POST", ws: undefined },
      { head: undefined, method: "OPTIONS", ws: undefined },
    ]);
    expect(entriesAt("/health")).toEqual([
      { head: false, method: "GET", ws: undefined },
      { head: undefined, method: "HEAD", ws: undefined },
    ]);
    expect(handlerAt("/health", "HEAD")).not.toBe(handlerAt("/health", "GET"));
    expect(entriesAt("/rooms/:id")).toEqual([
      { head: false, method: "GET", ws: undefined },
      { head: undefined, method: undefined, ws: true },
    ]);
    expect(entriesAt("/voice")).toEqual([{ head: undefined, method: undefined, ws: true }]);
  });

  it("dispatches GET, explicit HEAD, and WebSocket routes through separate rendered handlers", async () => {
    const host = await serve({ mode: "production" });
    let upgradeParams: Record<string, string> | undefined;
    routeModules.dispatchChannelWebSocketRequest.mockImplementationOnce(async (event) => {
      upgradeParams = getRouterParams(event as H3Event, { decode: true });
      return {};
    });

    const get = await host.fetch("/stream");
    expect(await get.text()).toBe("channel GET /stream");

    const explicitHead = await host.fetch("/health", { method: "HEAD" });
    expect(explicitHead.status).toBe(200);
    expect(routeModules.dispatchChannelRequest).toHaveBeenLastCalledWith(
      expect.anything(),
      "HEAD /health",
      artifactsConfig,
    );

    const upgrade = await host.fetchWs("/rooms/1", { headers: { upgrade: "websocket" } });
    expect(upgrade.status).toBe(426);
    expect(routeModules.dispatchChannelWebSocketRequest).toHaveBeenCalledWith(
      expect.anything(),
      "WEBSOCKET /rooms/:id",
      artifactsConfig,
    );
    expect(upgradeParams).toEqual({ id: "1" });

    expect(await (await host.fetch("/rooms/1")).text()).toBe("channel GET /rooms/:id");
    expect(routeModules.dispatchChannelWebSocketRequest).toHaveBeenCalledTimes(1);
  });

  it("answers CORS preflights from the selected agent's channel, not the channel handler", async () => {
    const host = await serve({ mode: "production" });

    const preflight = await host.fetch("/stream", {
      headers: { "access-control-request-method": "POST", origin: "https://app.example" },
      method: "OPTIONS",
    });

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(routeModules.dispatchChannelPreflightRequest).toHaveBeenCalledWith(
      expect.anything(),
      "/stream",
      artifactsConfig,
    );
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();
  });

  it("passes baked build-time arguments to host routes", async () => {
    const host = await serve({ mode: "production" });

    expect(await (await host.fetch("/eve/v1/hooks/issues", { method: "POST" })).text()).toBe(
      "connection",
    );
    expect(routeModules.handleConnectionEventRequest).toHaveBeenCalledWith(
      { artifactsConfig, connectionName: "issues" },
      expect.any(Request),
    );
  });

  it("omits the dev session route from production builds", async () => {
    const host = await serve({ mode: "production" });

    const response = await host.fetch(EVE_DEV_SESSION_ROUTE_PATH, { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("serves the workflow route from the bundle beside its handler for every method", async () => {
    const host = await serve({ mode: "production" });

    for (const method of ["GET", "POST"]) {
      const response = await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method });
      expect(await response.text()).toBe(`flow ${method}`);
    }
  });

  it.each([
    { world: undefined, registered: false, httpStatus: 200 },
    { world: "@workflow/world-postgres", registered: true, httpStatus: 404 },
  ])(
    "registers the production workflow bundle on the worker's own queue and closes HTTP flow delivery for direct worlds: $registered",
    async ({ httpStatus, registered, world }) => {
      const registerHandler = vi.fn();
      vi.doMock(resolveWorkflowModulePath("workflow/runtime"), () => ({
        getWorld: async () => ({ registerHandler }),
      }));
      const host = await serve({ mode: "production", world });

      expect(registerHandler.mock.calls.map(([prefix]) => prefix)).toEqual(
        registered ? ["__eve70726f62652d6167656e74_wkf_workflow_"] : [],
      );
      const httpResponse = await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" });
      expect(httpResponse.status).toBe(httpStatus);
      if (registered) {
        const directHandler = registerHandler.mock.calls[0]![1] as (
          request: Request,
        ) => Promise<Response>;
        const directResponse = await directHandler(
          new Request(`http://localhost${EVE_WORKFLOW_FLOW_ROUTE_PATH}`, { method: "POST" }),
        );
        expect(await directResponse.text()).toBe("flow POST");
      }
    },
  );

  it.each([
    { label: "loopback auth", world: { queueAuthMode: "loopback" }, status: 200 },
    { label: "skip auth", world: { queueAuthMode: "skip" }, status: 404 },
    { label: "undeclared auth", world: {}, status: 404 },
  ])(
    "only allows HTTP flow delivery without registerHandler for loopback-authenticated worlds ($label)",
    async ({ status, world }) => {
      vi.doMock(resolveWorkflowModulePath("workflow/runtime"), () => ({
        getWorld: async () => world,
      }));
      const host = await serve({ mode: "production", world: "@workflow/world-postgres" });

      const response = await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" });
      expect(response.status).toBe(status);
      if (status === 200) {
        expect(await response.text()).toBe("flow POST");
      }
    },
  );

  it("fails closed on HTTP flow delivery when direct world initialization throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.doMock(resolveWorkflowModulePath("workflow/runtime"), () => ({
        getWorld: async () => {
          throw new Error("world unavailable");
        },
      }));
      const host = await serve({ mode: "production", world: "@workflow/world-postgres" });

      const response = await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" });
      expect(response.status).toBe(404);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([
    { mode: "production", world: "@workflow/world-postgres", served: true },
    { mode: "production", world: undefined, served: false },
  ] as const)(
    "serves the Postgres world's backlog endpoints with its own package and pg in $mode with world $world: $served",
    async ({ mode, served, world }) => {
      const host = await serve({ mode, world });
      const path = `${WORKFLOW_BACKLOG_PATH}/backlog/abc123`;

      const response = await host.fetch(path);

      if (!served) {
        expect(response.status).toBe(404);
        expect(routeModules.handleWorkflowBacklogRequest).not.toHaveBeenCalled();
        return;
      }
      expect(await response.text()).toBe("backlog");
      const [modules, request] = routeModules.handleWorkflowBacklogRequest.mock.calls[0]!;
      expect(new URL(request.url).pathname).toBe(path);
      expect(modules.createBacklogEndpoints).toBe(createBacklogEndpoints);
      expect(modules.Pool).toBe(pg.Pool);
    },
  );

  it("schedules production tasks by cron and runs them through the schedule dispatcher", async () => {
    const host = await serve({
      mode: "production",
      scheduleRegistrations: [
        schedule("daily", "0 0 * * *"),
        schedule("digest", "0 0 * * *"),
        schedule("weekly", "0 0 * * 0"),
        { ...schedule("pacific", "0 0 * * *"), timezone: "America/Los_Angeles" },
      ],
    });

    expect(host.routes.experimental).toEqual({ tasks: true });
    expect(host.routes.scheduledTasks).toEqual({
      "0 0 * * *": ["eve.daily", "eve.digest"],
      "0 0 * * 0": "eve.weekly",
    });
    const task = (await host.load(host.routes.tasks["eve.pacific"]!.handler)) as {
      run(event: { name: string }): Promise<unknown>;
    };
    expect(await task.run({ name: "any-nitro-name" })).toEqual({ result: "ran pacific" });
    expect(routeModules.dispatchScheduleTask).toHaveBeenCalledWith("pacific", artifactsConfig);
  });

  it.each([
    { world: "@workflow/world-postgres", claims: true },
    { world: undefined, claims: false },
  ])(
    "passes the schedule's cron, timezone, and pg to the tick claim with world $world: $claims",
    async ({ claims, world }) => {
      const host = await serve({
        mode: "production",
        scheduleRegistrations: [
          { ...schedule("pacific", "0 9 * * *"), timezone: "America/Los_Angeles" },
        ],
        world,
      });
      const task = (await host.load(host.routes.tasks["eve.pacific"]!.handler)) as {
        run(event: { name: string }): Promise<unknown>;
      };

      await task.run({ name: "eve.pacific" });

      expect(routeModules.dispatchScheduleTask).toHaveBeenCalledWith(
        "pacific",
        artifactsConfig,
        ...(claims
          ? [
              {
                agent: "probe-agent",
                cron: "0 9 * * *",
                firedAt: expect.any(Number),
                Pool: pg.Pool,
                schedule: "pacific",
                timezone: "America/Los_Angeles",
              },
            ]
          : []),
      );
    },
  );

  it("answers built-in health routes directly unless an artifacts override is active", async () => {
    const builtIn = markBuiltInHealthHandler(async () => new Response("ok"));
    const host = await serve({
      channels: [{ handler: builtIn, method: "GET", urlPath: "/health" }],
      mode: "production",
    });

    const direct = await host.fetch("/health");
    expect(direct.status).toBe(200);
    expect(await direct.json()).toEqual({
      ok: true,
      status: "ready",
      workflowId: workflowEntryReference.workflowId,
    });
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();

    installCompiledArtifactsOverride({
      materialize: async () => undefined,
      resolve: () => undefined,
    });
    try {
      const delegated = await host.fetch("/health");
      expect(await delegated.text()).toBe("channel GET /health");
      expect(routeModules.dispatchChannelRequest).toHaveBeenCalledWith(
        expect.anything(),
        "GET /health",
        artifactsConfig,
      );
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("eve.compiledArtifactsOverride")];
    }
  });

  it("refuses Vercel queue routes outside their dedicated private functions", async () => {
    const host = await serve({
      mode: "production",
      vercel: true,
      vercelScheduleCollection: true,
    });

    vi.stubEnv(EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV, "");
    vi.stubEnv(EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV, "");

    expect((await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" })).status).toBe(404);
    expect(
      (await host.fetch(`/eve/v1/../..${EVE_WORKFLOW_FLOW_ROUTE_PATH}`, { method: "POST" })).status,
    ).toBe(404);
    expect(
      (await host.fetch(EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH, { method: "POST" })).status,
    ).toBe(404);
    expect(
      (
        await host.fetch(`/eve/v1/../..${EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH}`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(routeModules.handleScheduleCollectionConsumer).not.toHaveBeenCalled();

    vi.stubEnv(EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV, "1");
    expect(await (await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" })).text()).toBe(
      "flow POST",
    );
    expect(
      (await host.fetch(EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH, { method: "POST" })).status,
    ).toBe(404);
    expect(routeModules.handleScheduleCollectionConsumer).not.toHaveBeenCalled();

    vi.stubEnv(EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV, "");
    vi.stubEnv(EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV, "1");
    expect((await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method: "POST" })).status).toBe(404);
    expect(
      await (
        await host.fetch(EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH, { method: "POST" })
      ).text(),
    ).toBe("schedule-consumer");
    expect(routeModules.handleScheduleCollectionConsumer).toHaveBeenCalledTimes(1);
  });
});

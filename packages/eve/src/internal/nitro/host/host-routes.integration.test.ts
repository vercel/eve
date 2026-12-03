import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { getRouterParams, H3, type H3Event } from "nitro/h3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CompiledAgentManifest, CompiledChannelDefinition } from "#compiler/manifest.js";
import type { ChannelRouteMethod } from "#public/definitions/channel.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import type { ScheduleRegistration } from "#runtime/schedules/register.js";
import { resolveWorkflowModulePath } from "#internal/application/package.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { createHostRouteTable, renderHostRoutes } from "#internal/nitro/host/host-routes.js";
import { useTemporaryDirectories } from "#internal/testing/use-temporary-app-roots.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#internal/workflow-bundle/flow-route.js";

const routeModules = vi.hoisted(() => ({
  dispatchChannelRequest: vi.fn(
    async (_event: unknown, routeKey: string) => new Response(`channel ${routeKey}`),
  ),
  dispatchChannelWebSocketRequest: vi.fn(async (_event: unknown) => ({})),
  dispatchScheduleTask: vi.fn(async (name: string) => `ran ${name}`),
  handleConnectionEventRequest: vi.fn(async () => new Response("connection")),
  handleDevScheduleDispatchRequest: vi.fn(async () => new Response("dev schedule")),
  handleDevSessionCreateRequest: vi.fn(async () => new Response("dev session", { status: 202 })),
}));

vi.mock("#internal/nitro/routes/channel-dispatch.js", () => ({
  dispatchChannelRequest: routeModules.dispatchChannelRequest,
  dispatchChannelWebSocketRequest: routeModules.dispatchChannelWebSocketRequest,
}));
vi.mock("#internal/nitro/routes/connection-events.js", () => ({
  handleConnectionEventRequest: routeModules.handleConnectionEventRequest,
}));
vi.mock("#internal/nitro/routes/dev-schedule-dispatch.js", () => ({
  handleDevScheduleDispatchRequest: routeModules.handleDevScheduleDispatchRequest,
}));
vi.mock("#internal/nitro/routes/dev-session-create.js", () => ({
  handleDevSessionCreateRequest: routeModules.handleDevSessionCreateRequest,
}));
vi.mock("#internal/nitro/routes/schedule-task.js", () => ({
  dispatchScheduleTask: routeModules.dispatchScheduleTask,
}));

const createDirectory = useTemporaryDirectories();
const artifactsConfig = createDevelopmentNitroArtifactsConfig({ appRoot: "/app" });

function channel(
  method: ChannelRouteMethod,
  urlPath: string,
  cors?: CompiledChannelDefinition["cors"],
): CompiledChannelDefinition {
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

function manifest(world?: string): Parameters<typeof createHostRouteTable>[0]["manifest"] {
  return {
    channelRoutes: {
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
    },
    config: {
      name: "probe-agent",
      ...(world !== undefined && { experimental: { workflow: { world } } }),
    } as CompiledAgentManifest["config"],
    connections: [
      { connectionName: "issues", experimental_events: true },
    ] as CompiledAgentManifest["connections"],
  };
}

async function serve(input: {
  readonly mode: "development" | "production";
  readonly scheduleRegistrations?: readonly ScheduleRegistration[];
  readonly world?: string;
}) {
  const directory = await createDirectory("eve-host-routes-");
  const workflowsPath = join(directory, "workflows.mjs");
  const workflowWorldPluginPath = join(directory, "workflow-world.mjs");
  await writeFile(
    workflowsPath,
    "export async function POST(request) { return new Response(`flow ${request.method}`); }\n",
  );
  await writeFile(workflowWorldPluginPath, "export default function plugin() {}\n");

  const routes = await renderHostRoutes(
    createHostRouteTable({
      manifest: manifest(input.world),
      mode: input.mode,
      scheduleRegistrations: input.scheduleRegistrations ?? [],
      vercel: false,
    }),
    {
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
  for (const entry of routes.handlers) {
    const handler = (await load(entry.handler)) as Parameters<H3["all"]>[1];
    if (entry.method === undefined) app.all(entry.route, handler);
    else app.on(entry.method, entry.route, handler);
  }
  return {
    fetch: (path: string, init?: RequestInit) =>
      app.fetch(new Request(`http://localhost${path}`, init)),
    load,
    routes,
  };
}

describe("rendered host routes", () => {
  const registerHandler =
    vi.fn<(prefix: string, handler: (request: Request) => Promise<Response>) => void>();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock(resolveWorkflowModulePath("workflow/runtime"), () => ({
      getWorld: async () => ({ registerHandler }),
    }));
  });

  it("answers HEAD on a GET-only path with 405 and its Allow set without running the route", async () => {
    const host = await serve({ mode: "production" });

    const head = await host.fetch("/stream", { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET, POST, OPTIONS");
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();

    const get = await host.fetch("/stream");
    expect(await get.text()).toBe("channel GET /stream");

    const explicitHead = await host.fetch("/health", { method: "HEAD" });
    expect(explicitHead.status).toBe(200);
    expect(routeModules.dispatchChannelRequest).toHaveBeenLastCalledWith(
      expect.anything(),
      "HEAD /health",
      artifactsConfig,
    );
  });

  it("answers HEAD on a WebSocket-only path with 405 without resolving its hooks", async () => {
    const host = await serve({ mode: "production" });

    const head = await host.fetch("/voice", { method: "HEAD" });

    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET");
    expect(routeModules.dispatchChannelWebSocketRequest).not.toHaveBeenCalled();
  });

  it("sends CORS headers with the 405 for a cross-origin HEAD", async () => {
    const host = await serve({ mode: "production" });

    const head = await host.fetch("/stream", {
      headers: { origin: "https://app.example" },
      method: "HEAD",
    });

    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET, POST, OPTIONS");
    expect(head.headers.get("access-control-allow-origin")).toBe("*");
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();
  });

  it("registers each channel route by method, and HEAD only where it is declared", async () => {
    const { routes } = await serve({ mode: "production" });
    const methodsAt = (route: string) =>
      routes.handlers.filter((entry) => entry.route === route).map((entry) => entry.method);
    const handlerAt = (route: string, method: string) =>
      routes.handlers.find((entry) => entry.route === route && entry.method === method)?.handler;

    expect(methodsAt("/stream")).toEqual(["GET", "POST", "OPTIONS"]);
    expect(methodsAt("/health")).toEqual(["GET", "HEAD"]);
    expect(handlerAt("/health", "HEAD")).not.toBe(handlerAt("/health", "GET"));
    expect(methodsAt("/voice")).toEqual(["GET"]);
  });

  it("answers upgrades and HTTP requests on a path with both from one GET handler", async () => {
    const host = await serve({ mode: "production" });
    let upgradeParams: Record<string, string> | undefined;
    routeModules.dispatchChannelWebSocketRequest.mockImplementationOnce(async (event) => {
      upgradeParams = getRouterParams(event as H3Event, { decode: true });
      return {};
    });

    const upgrade = await host.fetch("/rooms/1", { headers: { upgrade: "websocket" } });
    expect(upgrade.status).toBe(426);
    expect(routeModules.dispatchChannelWebSocketRequest).toHaveBeenCalledWith(
      expect.anything(),
      "WEBSOCKET /rooms/:id",
      artifactsConfig,
    );
    expect(upgradeParams).toEqual({ id: "1" });
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();

    expect(await (await host.fetch("/rooms/1")).text()).toBe("channel GET /rooms/:id");
    expect(routeModules.dispatchChannelWebSocketRequest).toHaveBeenCalledTimes(1);
  });

  it("answers CORS preflights without dispatching to the channel", async () => {
    const host = await serve({ mode: "production" });

    const preflight = await host.fetch("/stream", {
      headers: { "access-control-request-method": "POST", origin: "https://app.example" },
      method: "OPTIONS",
    });

    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers.get("access-control-allow-origin")).not.toBeNull();
    expect(routeModules.dispatchChannelRequest).not.toHaveBeenCalled();
  });

  it("passes baked build-time arguments to host routes", async () => {
    const host = await serve({ mode: "development" });

    expect(await (await host.fetch("/eve/v1/hooks/issues", { method: "POST" })).text()).toBe(
      "connection",
    );
    expect(routeModules.handleConnectionEventRequest).toHaveBeenCalledWith(
      { artifactsConfig, connectionName: "issues" },
      expect.any(Request),
    );

    const devSchedulePath = EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN.replace(/:[^/]+/g, "daily");
    expect(await (await host.fetch(devSchedulePath, { method: "POST" })).text()).toBe(
      "dev schedule",
    );
    expect(routeModules.handleDevScheduleDispatchRequest).toHaveBeenCalledWith(
      artifactsConfig,
      expect.any(Request),
    );

    const devSession = await host.fetch(EVE_DEV_SESSION_ROUTE_PATH, { method: "POST" });
    expect(devSession.status).toBe(202);
    expect(await devSession.text()).toBe("dev session");
    expect(routeModules.handleDevSessionCreateRequest).toHaveBeenCalledWith(
      artifactsConfig,
      expect.any(Request),
    );
  });

  it("omits the dev session route from production builds", async () => {
    const host = await serve({ mode: "production" });

    const response = await host.fetch(EVE_DEV_SESSION_ROUTE_PATH, { method: "POST" });

    expect(response.status).toBe(404);
    expect(routeModules.handleDevSessionCreateRequest).not.toHaveBeenCalled();
  });

  it("serves the workflow route from the bundle beside its handler for every method", async () => {
    const host = await serve({ mode: "production" });

    for (const method of ["GET", "POST"]) {
      const response = await host.fetch(EVE_WORKFLOW_FLOW_ROUTE_PATH, { method });
      expect(await response.text()).toBe(`flow ${method}`);
    }
  });

  it.each([
    { mode: "development", world: undefined, registered: false },
    { mode: "development", world: "@workflow/world-postgres", registered: true },
    { mode: "production", world: undefined, registered: true },
  ] as const)(
    "registers the $mode workflow bundle on the server's own queue (world $world): $registered",
    async ({ mode, registered, world }) => {
      await serve({ mode, world });

      expect(registerHandler.mock.calls.map(([prefix]) => prefix)).toEqual(
        registered ? ["__eve70726f62652d6167656e74_wkf_workflow_"] : [],
      );
      if (registered) {
        const [, handler] = registerHandler.mock.calls[0]!;
        const response = await handler(
          new Request(`http://localhost${EVE_WORKFLOW_FLOW_ROUTE_PATH}`, { method: "POST" }),
        );
        expect(await response.text()).toBe("flow POST");
      }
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
});

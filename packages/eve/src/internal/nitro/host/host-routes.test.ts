import { describe, expect, it } from "vitest";

import type { ChannelRouteDescriptor, ChannelRoutePlan } from "#shared/host-metadata.js";
import type { ChannelRouteMethod } from "#definitions/authoring/channel.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import { createHostRouteTable } from "#internal/nitro/host/host-routes.js";
import { renderChannelHandler } from "#internal/nitro/host/route-handlers.js";
import { EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH } from "#schedules/internal/consumer-route.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#internal/workflow-build/flow-route.js";

type TableInput = Parameters<typeof createHostRouteTable>[0];

function channel(method: ChannelRouteMethod, urlPath: string): ChannelRouteDescriptor {
  return {
    kind: "channel",
    logicalPath: "channels/probe.ts",
    method,
    name: "probe",
    sourceId: "app:probe",
    sourceKind: "module",
    urlPath,
  };
}

function makeTarget(
  input: {
    readonly connections?: readonly { connectionName: string; experimental_events?: true }[];
    readonly effective?: readonly ChannelRouteDescriptor[];
    readonly preflight?: readonly string[];
    readonly vercelScheduleCollection?: boolean;
    readonly world?: string;
  } = {},
): Pick<TableInput, "channelRoutes" | "graph"> {
  const channelRoutes: ChannelRoutePlan = {
    effective: input.effective ?? [channel("POST", "/messages")],
    preflight: (input.preflight ?? []).map((urlPath) => ({
      cors: {},
      method: "OPTIONS" as const,
      sourceIds: ["app:probe"],
      urlPath,
    })),
    shadowed: [],
  };
  return {
    channelRoutes,
    graph: {
      root: {
        agent: {
          config: {
            name: "probe-agent",
            ...(input.world !== undefined && {
              experimental: { workflow: { world: input.world } },
            }),
          },
          connections: (input.connections ?? []).map((c) => ({
            connectionName: c.connectionName,
            ...(c.experimental_events === true && { experimental_events: {} }),
          })),
          definitions:
            input.vercelScheduleCollection === true
              ? [{ definition: { provider: { kind: "vercel" } }, kind: "schedules" }]
              : [],
        },
      },
    } as never,
  };
}

const DAILY: ScheduleRegistration = {
  cron: "0 0 * * *",
  description: "Run daily.",
  logicalPath: "schedules/daily.md",
  scheduleId: "daily",
  sourceId: "app:daily",
  taskName: "eve.schedule.daily",
};

function table(input: Partial<TableInput> = {}) {
  return createHostRouteTable({
    ...makeTarget(),
    mode: "production",
    scheduleRegistrations: [],
    vercel: false,
    ...input,
  });
}

function summarize(routes: ReturnType<typeof table>["routes"]) {
  return routes.map((route) => `${route.kind} ${route.method} ${route.path}`);
}

describe("createHostRouteTable", () => {
  it("keeps compiler route order, then preflights, host routes, and the workflow route last", () => {
    const input = makeTarget({
      connections: [{ connectionName: "issues", experimental_events: true }],
      effective: [channel("POST", "/b"), channel("GET", "/a")],
      preflight: ["/a"],
    });

    expect(summarize(table(input).routes)).toEqual([
      "channel POST /b",
      "channel GET /a",
      "channel-preflight OPTIONS /a",
      "connection-event POST /eve/v1/hooks/issues",
      `workflow ALL ${EVE_WORKFLOW_FLOW_ROUTE_PATH}`,
    ]);
    expect(summarize(table({ ...input, mode: "development" }).routes)).toEqual([
      "channel POST /b",
      "channel GET /a",
      "channel-preflight OPTIONS /a",
      "connection-event POST /eve/v1/hooks/issues",
      `development-schedule POST ${EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN}`,
      `development-session POST ${EVE_DEV_SESSION_ROUTE_PATH}`,
      `workflow ALL ${EVE_WORKFLOW_FLOW_ROUTE_PATH}`,
    ]);
  });

  it("gives GET routes without a HEAD sibling the methods their path allows", () => {
    const { routes } = table(
      makeTarget({
        effective: [
          channel("GET", "/stream"),
          channel("POST", "/stream"),
          channel("GET", "/health"),
          channel("HEAD", "/health"),
          channel("GET", "/voice"),
          channel("WEBSOCKET", "/voice"),
        ],
        preflight: ["/stream"],
      }),
    );

    expect(
      routes.map((route) => [
        `${route.method} ${route.path}`,
        "allow" in route ? route.allow : undefined,
      ]),
    ).toEqual([
      ["GET /stream", ["GET", "POST", "OPTIONS"]],
      ["POST /stream", undefined],
      ["GET /health", undefined],
      ["HEAD /health", undefined],
      ["GET /voice", ["GET"]],
      ["WEBSOCKET /voice", undefined],
      ["OPTIONS /stream", undefined],
      [`ALL ${EVE_WORKFLOW_FLOW_ROUTE_PATH}`, undefined],
    ]);
  });

  it("matches a path's methods across parameter names", () => {
    const { routes } = table(
      makeTarget({
        effective: [
          channel("GET", "/items/:id"),
          channel("HEAD", "/items/:itemId"),
          channel("GET", "/orders/:id"),
          channel("POST", "/orders/:orderId"),
        ],
      }),
    );

    expect(
      routes
        .filter((route) => route.method === "GET")
        .map((route) => [route.path, "allow" in route ? route.allow : undefined]),
    ).toEqual([
      ["/items/:id", undefined],
      ["/orders/:id", ["GET", "POST"]],
    ]);
  });

  it("mounts only opted-in connection receivers and rejects one that collides with a route", () => {
    expect(
      summarize(
        table(
          makeTarget({
            connections: [
              { connectionName: "issues", experimental_events: true },
              { connectionName: "docs" },
            ],
          }),
        ).routes,
      ).filter((route) => route.startsWith("connection-event")),
    ).toEqual(["connection-event POST /eve/v1/hooks/issues"]);

    expect(() =>
      table(
        makeTarget({
          connections: [{ connectionName: "issues", experimental_events: true }],
          effective: [channel("POST", "/eve/v1/hooks/issues")],
        }),
      ),
    ).toThrow("Connection event receiver conflicts with an existing route: /eve/v1/hooks/issues");
  });

  it.each([
    { mode: "development", vercel: false, tasks: 0, consumer: false },
    { mode: "production", vercel: false, tasks: 1, consumer: false },
    { mode: "production", vercel: true, tasks: 1, consumer: true },
  ] as const)(
    "registers schedules for $mode (vercel: $vercel)",
    ({ consumer, mode, tasks, vercel }) => {
      const result = table({
        ...makeTarget({ vercelScheduleCollection: true }),
        mode,
        scheduleRegistrations: [DAILY],
        vercel,
      });

      expect(result.scheduleTasks).toHaveLength(tasks);
      expect(result.routes.find((route) => route.kind === "schedule-consumer")).toEqual(
        consumer
          ? {
              kind: "schedule-consumer",
              method: "POST",
              path: EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
              vercelFunction: "schedule-queue",
            }
          : undefined,
      );
    },
  );

  it.each([
    { vercelService: false, nitroTaskName: "eve.daily" },
    { vercelService: true, nitroTaskName: "eve.probe-agent.daily" },
  ])(
    "names Nitro tasks after the schedule, and the agent in Vercel service builds ($vercelService)",
    ({ nitroTaskName, vercelService }) => {
      const [task] = table({
        scheduleRegistrations: [DAILY],
        vercel: true,
        vercelService,
      }).scheduleTasks;

      expect(task).toMatchObject({ nitroTaskName, taskName: DAILY.taskName });
    },
  );

  it("rejects two schedules that get the same Vercel schedule name", () => {
    expect(() =>
      table({
        scheduleRegistrations: [
          DAILY,
          { ...DAILY, logicalPath: "schedules/daily.ts", sourceId: "app:daily-ts" },
        ],
      }),
    ).toThrow(
      'Schedules "daily" (schedules/daily.md) and "daily" (schedules/daily.ts) both get the Vercel schedule name "eve.daily". Rename one of them.',
    );
  });

  it.each([
    { mode: "development", vercel: false, world: undefined, direct: false },
    { mode: "development", vercel: false, world: "@workflow/world-postgres", direct: false },
    { mode: "production", vercel: false, world: undefined, direct: false },
    { mode: "production", vercel: false, world: "@workflow/world-postgres", direct: true },
    { mode: "production", vercel: true, world: "@workflow/world-postgres", direct: false },
  ] as const)(
    "dispatches workflow queues in process for $mode with world $world (vercel: $vercel): $direct",
    ({ direct, mode, vercel, world }) => {
      const workflow = table({ ...makeTarget({ world }), mode, vercel }).routes.at(-1);

      expect(workflow).toEqual({
        kind: "workflow",
        method: "ALL",
        path: EVE_WORKFLOW_FLOW_ROUTE_PATH,
        vercelFunction: "workflow-queue",
        ...(direct && { directQueuePrefix: "__eve70726f62652d6167656e74_wkf_workflow_" }),
      });
    },
  );

  it("renders built-in health routes on the fast path unless an artifacts override is active", () => {
    const healthSource = renderChannelHandler({
      builtInHealth: true,
      channelName: "eve",
      routeKey: "GET /eve/v1/health",
    });
    expect(healthSource).toContain("traceChannelRequest");
    expect(healthSource).toContain('channelName: "eve", channelKind: "channel:eve"');
    expect(healthSource).toContain("workflowEntryReference");
    expect(healthSource).toContain("if (readCompiledArtifactsOverride() !== undefined) return");
    expect(healthSource).not.toMatch(/import\s+\{[^}]*\}\s+from\s+.*channel-dispatch/);

    const customNameHealthSource = renderChannelHandler({
      builtInHealth: true,
      channelName: "ops-api",
      routeKey: "GET /eve/v1/health",
    });
    expect(customNameHealthSource).toContain(
      'channelName: "ops-api", channelKind: "channel:ops-api"',
    );

    const channelSource = renderChannelHandler({
      routeKey: "POST /eve/v1/slack",
    });
    expect(channelSource).toContain("ensureWorkflowWorldInstalled");
    expect(channelSource).toContain("channel-dispatch");
  });
});

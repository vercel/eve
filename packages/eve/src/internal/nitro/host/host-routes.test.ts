import { describe, expect, it } from "vitest";

import type { ChannelRouteDescriptor, ChannelRoutePlan } from "#shared/host-metadata.js";
import { defineChannel, type ChannelRouteMethod } from "#definitions/authoring/channel.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { z } from "zod";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import type { ScheduleRegistration } from "#schedules/runtime/register.js";
import {
  createHostRouteTable,
  HOST_ROUTE_AUTH_CLASSIFICATION,
} from "#internal/nitro/host/host-routes.js";
import { WORKFLOW_BACKLOG_PATH } from "#shared/postgres-chart.js";
import { markBuiltInHealthHandler } from "#eve-channel/support.js";
import { EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH } from "#schedules/internal/consumer-route.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#protocol/routes.js";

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
    readonly channels?: readonly {
      readonly handler: (req: Request, args: never) => Promise<Response>;
      readonly method: ChannelRouteMethod;
      readonly urlPath: string;
    }[];
    readonly connections?: readonly { connectionName: string; experimental_events?: true }[];
    readonly effective?: readonly ChannelRouteDescriptor[];
    readonly preflight?: readonly string[];
    readonly vercelScheduleCollection?: boolean;
    readonly world?: string;
  } = {},
): Pick<TableInput, "agentConfig" | "channelRoutes"> {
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
  const connections = Object.fromEntries(
    (input.connections ?? []).map((c) => [
      c.connectionName,
      defineMcpClientConnection({
        ...(c.experimental_events === true && {
          auth: {
            getToken: async () => ({ token: "t" }),
            vercelConnect: {
              connector: `oauth/${c.connectionName}`,
              experimental_events: {
                createAdapter: async () => {
                  throw new Error("unused");
                },
                verify: async () => {
                  throw new Error("unused");
                },
              },
            },
          } as never,
          experimental: { events: { onEvent() {} } },
        }),
        description: c.connectionName,
        url: `https://${c.connectionName}.example/mcp`,
      }),
    ]),
  );
  const channels =
    input.channels !== undefined
      ? Object.fromEntries(
          input.channels.map((ch, idx) => [
            `ch_${idx}`,
            defineChannel({
              routes: [{ handler: ch.handler, method: ch.method, path: ch.urlPath } as never],
            }),
          ]),
        )
      : undefined;
  return {
    agentConfig: {
      ...(channels !== undefined && { channels }),
      ...(Object.keys(connections).length > 0 && { connections }),
      ...(input.world !== undefined && {
        experimental: { workflow: { world: input.world as never } },
      }),
      model: "openai/gpt-5.4",
      name: "probe-agent",
      ...(input.vercelScheduleCollection === true && {
        schedules: {
          reminders: defineDynamicSchedules({
            auth: () => null,
            inputSchema: z.object({ task: z.string() }),
            run: async () => {},
            tool: false,
          }),
        },
      }),
    },
    channelRoutes,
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
              privateVercelFunction: "schedule-queue",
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
        ...(vercel && { privateVercelFunction: "workflow-queue" }),
        ...(direct && { directQueuePrefix: "__eve70726f62652d6167656e74_wkf_workflow_" }),
      });
    },
  );

  it.each([
    { mode: "development", vercel: false, world: "@workflow/world-postgres", served: false },
    { mode: "production", vercel: false, world: "@workflow/world-local", served: false },
    { mode: "production", vercel: false, world: "@workflow/world-postgres", served: true },
    { mode: "production", vercel: true, world: "@workflow/world-postgres", served: false },
  ] as const)(
    "routes the Postgres world's backlog endpoints for $mode with world $world (vercel: $vercel): $served",
    ({ mode, served, vercel, world }) => {
      const routes = summarize(table({ ...makeTarget({ world }), mode, vercel }).routes);

      expect(routes.includes(`workflow-backlog GET ${WORKFLOW_BACKLOG_PATH}/**`)).toBe(served);
      expect(routes.at(-1)).toMatch(/^workflow /);
    },
  );

  it.each([
    { mode: "production", vercel: false, world: "@workflow/world-postgres", claims: true },
    { mode: "production", vercel: false, world: "@workflow/world-local", claims: false },
    { mode: "production", vercel: false, world: undefined, claims: false },
    { mode: "production", vercel: true, world: "@workflow/world-postgres", claims: false },
  ] as const)(
    "claims schedule ticks across processes with world $world (vercel: $vercel): $claims",
    ({ claims, mode, vercel, world }) => {
      const result = table({
        ...makeTarget({ world }),
        mode,
        scheduleRegistrations: [DAILY],
        vercel,
      });

      expect(result.scheduleTickClaim).toEqual(claims ? { agent: "probe-agent" } : undefined);
    },
  );

  it("marks only CORS-free built-in GET/HEAD health routes for the fast path and preserves their channel name", () => {
    const builtInHandler = markBuiltInHealthHandler(async () => new Response("ok"));
    const customHandler = async () => new Response("custom");
    const target = makeTarget({
      channels: [
        { handler: builtInHandler, method: "GET", urlPath: "/eve/v1/health" },
        { handler: builtInHandler, method: "HEAD", urlPath: "/eve/v1/health" },
        { handler: builtInHandler, method: "GET", urlPath: "/cors/health" },
        { handler: customHandler, method: "GET", urlPath: "/custom/health" },
      ],
      effective: [
        { ...channel("GET", "/eve/v1/health"), name: "ops-api" },
        { ...channel("HEAD", "/eve/v1/health"), name: "ops-api" },
        { ...channel("GET", "/cors/health"), cors: {}, name: "cors-eve" },
        { ...channel("GET", "/custom/health"), name: "custom" },
      ],
    });

    const table = createHostRouteTable({
      ...target,
      mode: "production",
      scheduleRegistrations: [],
      vercel: true,
    });
    const byRoute = new Map(
      table.routes
        .filter((route) => route.kind === "channel")
        .map((route) => [`${route.method} ${route.path}`, route]),
    );

    expect(byRoute.get("GET /eve/v1/health")).toMatchObject({
      builtInHealth: true,
      channelName: "ops-api",
    });
    expect(byRoute.get("HEAD /eve/v1/health")).toMatchObject({
      builtInHealth: true,
      channelName: "ops-api",
    });
    expect(byRoute.get("GET /cors/health")).not.toHaveProperty("builtInHealth");
    expect(byRoute.get("GET /custom/health")).not.toHaveProperty("builtInHealth");
  });

  it("classifies every route in HOST_ROUTE_AUTH_CLASSIFICATION and guards every Vercel function route", () => {
    const scenarios = [
      { mode: "development" as const, vercel: false, world: undefined },
      { mode: "production" as const, vercel: false, world: "@workflow/world-postgres" },
      { mode: "production" as const, vercel: true, world: "@workflow/world-postgres" },
    ];
    const observedKinds = new Set<string>();

    for (const scenario of scenarios) {
      const result = createHostRouteTable({
        ...makeTarget({
          connections: [{ connectionName: "issues", experimental_events: true }],
          effective: [channel("POST", "/messages")],
          preflight: ["/messages"],
          vercelScheduleCollection: true,
          world: scenario.world,
        }),
        mode: scenario.mode,
        scheduleRegistrations: [DAILY],
        vercel: scenario.vercel,
      });

      for (const route of result.routes) {
        observedKinds.add(route.kind);
        expect(HOST_ROUTE_AUTH_CLASSIFICATION[route.kind]).toBeDefined();
        if (scenario.vercel && "vercelFunction" in route) {
          expect(route.privateVercelFunction).toBe(route.vercelFunction);
        }
      }
    }

    expect(observedKinds).toEqual(new Set(Object.keys(HOST_ROUTE_AUTH_CLASSIFICATION)));
  });
});

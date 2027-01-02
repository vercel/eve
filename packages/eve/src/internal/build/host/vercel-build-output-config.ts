import { EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV } from "#internal/application/build-output-environment.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import { createEveWorkflowQueueTrigger } from "#hosts/workflow/queue.js";
import type { HostRouteTable, HostRouteVercelFunction } from "#routes/host-route-table.js";
import { PRIVATE_VERCEL_FUNCTION_ENV } from "#routes/private-function-guard.js";
import { createEveScheduleQueueTrigger } from "#schedules/internal/consumer-route.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#hosts/workflow/flow-route.js";
import { WORKFLOW_FLOW_ASSETS_DIR } from "#internal/workflow-build/builder-support.js";
import { createEveWorldQueueTrigger, EVE_HOST_ENV, type EveHostMode } from "#shared/host-mode.js";
import {
  EVE_PUBLIC_ROUTE_PREFIX_ENV,
  normalizePublicRoutePrefix,
} from "#shared/public-route-prefix.js";

export { EVE_WORKFLOW_FLOW_ROUTE_PATH };

type FunctionRule = {
  environment: Record<string, string>;
  excludeFiles?: string[];
  experimentalTriggers?: ReturnType<(typeof QUEUE_TRIGGERS)[HostRouteVercelFunction]>[];
  maxDuration?: "max";
};

export const VERCEL_SCHEDULES_FUNCTION_ROUTE = "/_vercel/tasks";

export const VERCEL_DOT_SEGMENT_ROUTE = {
  continue: false,
  headers: { "cache-control": "no-store" },
  src: "^/(?:[\\s\\S]*(?:\\\\|%5[cC]|[\\x00-\\x1f\\x7f]|%(?:[01][0-9a-fA-F]|7[fF]))[\\s\\S]*|(?:\\.|%2[eE]){1,2}(?:$|/|%2[fF]).*|.*(?:/|%2[fF])(?:\\.|%2[eE]){1,2}(?:$|/|%2[fF]).*)$",
  status: 404,
} as const;

const QUEUE_TRIGGERS = {
  "workflow-queue": createEveWorkflowQueueTrigger,
  "world-queue": createEveWorldQueueTrigger,
  "schedule-queue": createEveScheduleQueueTrigger,
} satisfies Record<HostRouteVercelFunction, (agentName: string) => object>;

export function createEveVercelOptions(input: {
  agentName: string;
  enabled: boolean;
  excludeQuickJSAssets?: boolean;
  host?: EveHostMode;
  publicRoutePrefix?: string;
  routeTable: Pick<HostRouteTable, "routes" | "scheduleTasks">;
  workspaceMember?: boolean;
}) {
  if (!input.enabled) {
    return undefined;
  }

  const environment: Record<string, string> =
    input.host === "world" ? { [EVE_HOST_ENV]: "world" } : { WORKFLOW_PRECONDITION_GUARD: "1" };

  const publicRoutePrefix = normalizePublicRoutePrefix(input.publicRoutePrefix);
  if (publicRoutePrefix !== undefined) {
    environment[EVE_PUBLIC_ROUTE_PREFIX_ENV] = publicRoutePrefix;
  }
  if (input.workspaceMember === true) {
    environment[EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV] = "1";
  }

  const functionRules: Record<string, FunctionRule> = Object.fromEntries([
    ...(
      Object.entries(QUEUE_TRIGGERS) as [
        HostRouteVercelFunction,
        (typeof QUEUE_TRIGGERS)[HostRouteVercelFunction],
      ][]
    ).flatMap(([vercelFunction, createTrigger]) =>
      input.routeTable.routes
        .filter((route) => "vercelFunction" in route && route.vercelFunction === vercelFunction)
        .map((route) => [
          route.path,
          {
            maxDuration: "max" as const,
            experimentalTriggers: [createTrigger(input.agentName)],
            environment: {
              ...environment,
              [PRIVATE_VERCEL_FUNCTION_ENV[vercelFunction]]: "1",
            },
          },
        ]),
    ),
    ...(input.routeTable.scheduleTasks.length > 0
      ? [[VERCEL_SCHEDULES_FUNCTION_ROUTE, { environment }]]
      : []),
  ]);

  const excludeQuickJSAssets =
    input.excludeQuickJSAssets === true &&
    functionRules[EVE_WORKFLOW_FLOW_ROUTE_PATH] !== undefined;
  if (excludeQuickJSAssets) {
    functionRules[EVE_WORKFLOW_FLOW_ROUTE_PATH] = {
      ...functionRules[EVE_WORKFLOW_FLOW_ROUTE_PATH]!,
      excludeFiles: [],
    };
  }

  const schedules = Object.fromEntries(
    input.routeTable.scheduleTasks
      .filter((task) => task.timezone !== undefined)
      .map((task) => [
        task.nitroTaskName,
        {
          schedule: task.cron,
          timezone: task.timezone,
          function: VERCEL_SCHEDULES_FUNCTION_ROUTE.slice(1),
        },
      ]),
  );

  return {
    config: {
      version: 3 as const,
      ...(Object.keys(schedules).length > 0 && { schedules }),
      routes: [VERCEL_DOT_SEGMENT_ROUTE],
      framework: {
        slug: EVE_PACKAGE_NAME,
        version: resolveInstalledPackageInfo().version,
      },
    },
    ...(excludeQuickJSAssets && {
      functions: { excludeFiles: [WORKFLOW_FLOW_ASSETS_DIR] },
    }),
    schedules: "private" as const,
    functionRules,
  };
}

import { FRAMEWORK_TOOL, withRegistration } from "#execution/core/tool-registration.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { ToolCallLike } from "#harness/types.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { Route, RouteContext, RouteToolConfig, StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition, ToolExecuteOptions } from "#tools/definition.js";
import { defineJsonSchema, markPlainJsonSchema, type ToolSchema } from "#tools/schema.js";

export function buildRouteTool(
  shown: HarnessToolDefinition,
  route: Route,
  catalog: StepCatalog,
  routeCtx: RouteContext,
): HarnessToolDefinition {
  const { name } = shown;
  const base = defineJsonSchema(route.inputSchema);
  const schema = {
    "~standard": {
      ...base["~standard"],
      validate: async (value: unknown) => {
        const normalized = route.normalizeInput !== undefined ? route.normalizeInput(value) : value;
        const res = await base["~standard"].validate(normalized);
        if (res.issues !== undefined) return res;
        const target = route.target(res.value, routeCtx);
        if ("issue" in target) return { issues: [{ message: target.issue, path: [target.path] }] };
        const entry = catalog.get(target.name);
        if (entry === undefined)
          return {
            issues: [{ message: `${name} reaches no entry named "${target.name}".`, path: [] }],
          };
        const checked = await checkToolCallInput(entry, target.input, "");
        if (checked.kind === "threw") throw checked.error;
        if (checked.kind === "invalid") {
          const at = target.at === undefined ? [] : [target.at];
          return {
            issues: (route.explain?.(entry, checked.issues, routeCtx) ?? checked.issues).map(
              ({ message, path = [] }) => ({ message, path: [...at, ...path] }),
            ),
          };
        }
        return {
          value:
            target.at === undefined
              ? res.value
              : { ...(res.value as Record<string, unknown>), [target.at]: checked.value },
        };
      },
    },
  } as ToolSchema;
  markPlainJsonSchema(schema);
  return {
    ...shown,
    execute: (input: unknown, options: ToolExecuteOptions) => {
      const resolved = catalog.resolve({ input, toolName: name } as ToolCallLike);
      if (resolved === undefined || resolved.definition.execute === undefined) {
        throw new Error(`"${resolved?.call.toolName ?? name}" cannot run.`);
      }
      return resolved.definition.execute(resolved.call.input, {
        ...options,
        toolDirectory: catalog.directory,
      });
    },
    inputSchema: schema,
    name,
  };
}

export function defineRouteTool(
  config: RouteToolConfig,
): Pick<ToolDefinition, "description" | "inputSchema"> {
  const route: Route = {
    ...config.route,
    build: config.route.build ?? buildRouteTool,
  };
  const entry: Pick<ToolDefinition, "description" | "inputSchema"> = {
    description: config.description,
    inputSchema: config.inputSchema,
  };
  return Object.assign(entry, {
    ...withRegistration({ kind: "route", route }),
    [TOOL_BRAND]: true,
    ...(config.frameworkTool === true && { [FRAMEWORK_TOOL]: true }),
  });
}

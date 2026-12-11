import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  resolvePackageDependencyPath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

function importNitroModule(specifier: "nitro" | "nitro/h3"): string {
  return stringifyEsmImportSpecifier(resolvePackageDependencyPath(specifier));
}

export const ROUTE_CONFIG_ID = "#eve/route-config";

const importRouteConfig = `import config from ${JSON.stringify(ROUTE_CONFIG_ID)};`;

export function renderRouteConfigModule(input: { readonly configPath: string }): string {
  return [
    `import data from ${stringifyNitroDataImportSpecifier("text", input.configPath)};`,
    "export default JSON.parse(data);",
  ].join("\n");
}

function headGuard(allow: readonly string[] | undefined): {
  readonly imports: readonly string[];
  readonly statements: readonly string[];
} {
  if (allow === undefined) return { imports: [], statements: [] };
  return {
    imports: [
      `import { rejectHeadRequest } from ${importSourceModule("src/internal/nitro/routes/method-guard.ts")};`,
    ],
    statements: [`  rejectHeadRequest(event, ${JSON.stringify(allow.join(", "))});`],
  };
}

export function renderChannelHandler(input: {
  readonly allow?: readonly string[];
  readonly builtInHealth?: boolean;
  readonly cors?: NormalizedChannelCorsOptions;
  readonly routeKey: string;
  readonly skipWorkflowWorld?: boolean;
  readonly websocketRouteKey?: string;
}): string {
  const guard = headGuard(input.allow);
  if (input.builtInHealth === true && input.websocketRouteKey === undefined) {
    const body = [
      ...(input.cors === undefined
        ? []
        : [
            `  const corsResponse = handleCors(event, cors);`,
            `  if (corsResponse !== false) return corsResponse;`,
          ]),
      ...guard.statements,
      `  return await traceChannelRequest({ request: event.req, routeKey: ${JSON.stringify(input.routeKey)} }, async (span) => {`,
      `    span?.channel({ channelName: "eve", channelKind: "eve" });`,
      `    return Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });`,
      `  });`,
    ];
    return [
      ...guard.imports,
      ...(input.cors === undefined
        ? []
        : [
            `import { handleCors } from ${importNitroModule("nitro/h3")};`,
            `const cors = ${JSON.stringify(input.cors)};`,
          ]),
      `import { traceChannelRequest } from ${importSourceModule("src/internal/nitro/routes/channel-request-instrumentation.ts")};`,
      `import { workflowEntryReference } from ${importSourceModule("src/hosts/workflow/references.ts")};`,
      `export default async (event) => {`,
      ...body,
      `};`,
    ].join("\n");
  }
  const skipWorkflowWorld =
    input.skipWorkflowWorld === true && input.websocketRouteKey === undefined;
  const dispatch = skipWorkflowWorld
    ? `loadChannelDispatch().then((mod) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`
    : `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  const body = [
    ...(input.cors === undefined
      ? []
      : [
          `  const corsResponse = handleCors(event, cors);`,
          `  if (corsResponse !== false) return corsResponse;`,
        ]),
    ...guard.statements,
  ];
  const handler =
    body.length === 0
      ? `async (event) => ${dispatch}`
      : [`async (event) => {`, ...body, `  return ${dispatch};`, `}`].join("\n");
  const dispatchLoader = [
    ...(skipWorkflowWorld
      ? []
      : [
          `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
        ]),
    `let channelDispatchModule;`,
    `const loadChannelDispatch = () => (channelDispatchModule ??= import(${importSourceModule("src/internal/nitro/routes/channel-dispatch.ts")}));`,
  ];
  return [
    ...guard.imports,
    ...(input.cors === undefined
      ? []
      : [
          `import { handleCors } from ${importNitroModule("nitro/h3")};`,
          `const cors = ${JSON.stringify(input.cors)};`,
        ]),
    ...(input.websocketRouteKey === undefined
      ? []
      : [`import { defineWebSocketHandler } from ${importNitroModule("nitro")};`]),
    importRouteConfig,
    ...dispatchLoader,
    input.websocketRouteKey === undefined
      ? `export default ${handler};`
      : `export default defineWebSocketHandler(async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelWebSocketRequest(event, ${JSON.stringify(input.websocketRouteKey)}, config)), ${handler});`,
  ].join("\n");
}

export function renderChannelPreflightHandler(input: {
  readonly cors: NormalizedChannelCorsOptions;
}): string {
  return [
    `import { handleCors } from ${importNitroModule("nitro/h3")};`,
    `const cors = ${JSON.stringify(input.cors)};`,
    `export default (event) => {`,
    `  const corsResponse = handleCors(event, cors);`,
    `  if (corsResponse !== false) return corsResponse;`,
    `  return new Response(null, { status: 204 });`,
    `};`,
  ].join("\n");
}

export function renderChannelWebSocketHandler(input: {
  readonly allow?: readonly string[];
  readonly routeKey: string;
}): string {
  const guard = headGuard(input.allow);
  const dispatch = `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelWebSocketRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  const hooks =
    guard.statements.length === 0
      ? `async (event) => ${dispatch}`
      : [`async (event) => {`, ...guard.statements, `  return ${dispatch};`, `}`].join("\n");
  return [
    ...guard.imports,
    `import { defineWebSocketHandler } from ${importNitroModule("nitro")};`,
    importRouteConfig,
    `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
    `let channelDispatchModule;`,
    `const loadChannelDispatch = () => (channelDispatchModule ??= import(${importSourceModule("src/internal/nitro/routes/channel-dispatch.ts")}));`,
    `export default defineWebSocketHandler(${hooks});`,
  ].join("\n");
}

export function renderHostHandler(input: {
  readonly context?: Readonly<Record<string, string>>;
  readonly ensureWorkflowHost?: boolean;
  readonly handlerExport: string;
  readonly modulePath: string;
}): string {
  const args =
    input.context === undefined
      ? "config"
      : `{ artifactsConfig: config, ...${JSON.stringify(input.context)} }`;
  if (input.ensureWorkflowHost === true) {
    return [
      importRouteConfig,
      `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
      `let handlerModule;`,
      `const loadHandler = () => (handlerModule ??= Promise.all([import(${importSourceModule(input.modulePath)}), import(${importSourceModule("src/hosts/workflow/runtime.ts")})]).then(([mod, runtime]) => {`,
      `  runtime.installWorkflowHost();`,
      `  return mod;`,
      `}));`,
      `export default async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadHandler()]).then(([, mod]) => mod.${input.handlerExport}(${args}, event.req));`,
    ].join("\n");
  }
  return [
    importRouteConfig,
    `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
    `let handlerModule;`,
    `const loadHandler = () => (handlerModule ??= import(${importSourceModule(input.modulePath)}));`,
    `export default async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadHandler()]).then(([, mod]) => mod.${input.handlerExport}(${args}, event.req));`,
  ].join("\n");
}

export function renderScheduleTaskModule(input: {
  readonly description: string;
  readonly taskName: string;
}): string {
  return [
    importRouteConfig,
    `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
    `let scheduleTaskModule;`,
    `const loadScheduleTask = () => (scheduleTaskModule ??= import(${importSourceModule("src/internal/nitro/routes/schedule-task.ts")}));`,
    `export default {`,
    `  meta: { description: ${JSON.stringify(input.description)} },`,
    `  async run(event) {`,
    `    const [, { dispatchScheduleTask }] = await Promise.all([ensureWorkflowWorldInstalled(), loadScheduleTask()]);`,
    `    return { result: await dispatchScheduleTask(${JSON.stringify(input.taskName)}, config) };`,
    `  },`,
    `};`,
  ].join("\n");
}

export function renderWorkflowFileHandler(input: {
  readonly direct?: {
    readonly queuePrefix: string;
    readonly runtimeImportSpecifier: string;
    readonly workflowWorldPluginImportSpecifier?: string;
  };
  readonly workflowsImportSpecifier: string;
}): string {
  if (input.direct === undefined) {
    return [
      "// Generated by eve. Do not edit by hand.",
      `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`,
      "let workflowModule;",
      `const loadWorkflow = () => (workflowModule ??= import(${JSON.stringify(input.workflowsImportSpecifier)}));`,
      "",
      "export default async ({ req }) => {",
      "  const [, { POST }] = await Promise.all([ensureWorkflowWorldInstalled(), loadWorkflow()]);",
      "  return await POST(req);",
      "};",
      "",
    ].join("\n");
  }

  const lines: string[] = [
    "// Generated by eve. Do not edit by hand.",
    `import { POST } from ${JSON.stringify(input.workflowsImportSpecifier)};`,
  ];

  if (input.direct.workflowWorldPluginImportSpecifier !== undefined) {
    lines.push(`import ${JSON.stringify(input.direct.workflowWorldPluginImportSpecifier)};`);
  }
  lines.push(
    `import { getWorld as __eveGetWorkflowWorld } from ${JSON.stringify(input.direct.runtimeImportSpecifier)};`,
    "",
    "try {",
    "  const __eveWorkflowWorld = await __eveGetWorkflowWorld();",
    '  if (typeof __eveWorkflowWorld?.registerHandler === "function") {',
    `    __eveWorkflowWorld.registerHandler(${JSON.stringify(input.direct.queuePrefix)}, POST);`,
    "  }",
    "} catch (err) {",
    '  console.warn("[eve] Failed to register direct workflow queue handlers:", err);',
    "}",
    "",
    "export default async ({ req }) => {",
    "  return await POST(req);",
    "};",
    "",
  );
  return lines.join("\n");
}

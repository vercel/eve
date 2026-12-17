import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  resolvePackageDependencyPath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

function importNitroModule(specifier: "nitro" | "nitro/h3"): string {
  return stringifyEsmImportSpecifier(resolvePackageDependencyPath(specifier));
}

export const ROUTE_CONFIG_ID = "#eve/route-config";

const importRouteConfig = `import config from ${JSON.stringify(ROUTE_CONFIG_ID)};`;
const importEnsureWorkflowWorld = () =>
  `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`;

function renderLazyModuleLoader(
  loaderName: string,
  cacheName: string,
  specifierLiteral: string,
  ensureWorld = true,
): readonly string[] {
  return [
    ...(ensureWorld ? [importEnsureWorkflowWorld()] : []),
    `let ${cacheName};`,
    `const ${loaderName} = () => (${cacheName} ??= import(${specifierLiteral}).catch((error) => { ${cacheName} = undefined; throw error; }));`,
  ];
}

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
  readonly channelName?: string;
  readonly routeKey: string;
  readonly websocketRouteKey?: string;
}): string {
  const guard = headGuard(input.allow);
  const dispatch = `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  const dispatchLoader = renderLazyModuleLoader(
    "loadChannelDispatch",
    "channelDispatchModule",
    importSourceModule("src/internal/nitro/routes/channel-dispatch.ts"),
  );
  if (input.builtInHealth === true && input.websocketRouteKey === undefined) {
    const channelName = input.channelName ?? "eve";
    const channelKind = `channel:${channelName}`;
    return [
      ...guard.imports,
      `import { readCompiledArtifactsOverride } from ${importSourceModule("src/runtime/compiled-artifacts-override.ts")};`,
      `import { traceChannelRequest } from ${importSourceModule("src/internal/nitro/routes/channel-request-instrumentation.ts")};`,
      `import { workflowEntryReference } from ${importSourceModule("src/hosts/workflow/references.ts")};`,
      importRouteConfig,
      ...dispatchLoader,
      `export default async (event) => {`,
      ...guard.statements,
      `  if (readCompiledArtifactsOverride() !== undefined) return ${dispatch};`,
      `  return await traceChannelRequest({ request: event.req, routeKey: ${JSON.stringify(input.routeKey)} }, async (span) => {`,
      `    span?.channel({ channelName: ${JSON.stringify(channelName)}, channelKind: ${JSON.stringify(channelKind)} });`,
      `    return Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });`,
      `  });`,
      `};`,
    ].join("\n");
  }
  const handler =
    guard.statements.length === 0
      ? `async (event) => ${dispatch}`
      : [`async (event) => {`, ...guard.statements, `  return ${dispatch};`, `}`].join("\n");
  return [
    ...guard.imports,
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

export function renderChannelPreflightHandler(input: { readonly urlPath: string }): string {
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadChannelDispatch",
      "channelDispatchModule",
      importSourceModule("src/internal/nitro/routes/channel-dispatch.ts"),
      false,
    ),
    `export default async (event) => (await loadChannelDispatch()).dispatchChannelPreflightRequest(event, ${JSON.stringify(input.urlPath)}, config);`,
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
    ...renderLazyModuleLoader(
      "loadChannelDispatch",
      "channelDispatchModule",
      importSourceModule("src/internal/nitro/routes/channel-dispatch.ts"),
    ),
    `export default defineWebSocketHandler(${hooks});`,
  ].join("\n");
}

export function renderHostHandler(input: {
  readonly context?: Readonly<Record<string, string>>;
  readonly handlerExport: string;
  readonly modulePath: string;
}): string {
  const args =
    input.context === undefined
      ? "config"
      : `{ artifactsConfig: config, ...${JSON.stringify(input.context)} }`;
  return [
    importRouteConfig,
    ...renderLazyModuleLoader("loadHandler", "handlerModule", importSourceModule(input.modulePath)),
    `export default async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadHandler()]).then(([, mod]) => mod.${input.handlerExport}(${args}, event.req));`,
  ].join("\n");
}

export function renderScheduleTaskModule(input: {
  readonly description: string;
  readonly taskName: string;
  readonly tickClaim?: {
    readonly agent: string;
    readonly cron: string;
    readonly pgModulePath: string;
    readonly schedule: string;
    readonly timezone?: string;
  };
}): string {
  const { tickClaim } = input;
  const dispatchArgs = [JSON.stringify(input.taskName), "config"];
  if (tickClaim !== undefined) {
    const claim = {
      agent: tickClaim.agent,
      cron: tickClaim.cron,
      schedule: tickClaim.schedule,
      ...(tickClaim.timezone !== undefined && { timezone: tickClaim.timezone }),
    };
    dispatchArgs.push(`{ ...${JSON.stringify(claim)}, Pool: (pg.default ?? pg).Pool }`);
  }
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadScheduleTask",
      "scheduleTaskModule",
      importSourceModule("src/internal/nitro/routes/schedule-task.ts"),
    ),
    ...(tickClaim === undefined
      ? []
      : renderLazyModuleLoader(
          "loadPg",
          "pgModule",
          stringifyEsmImportSpecifier(tickClaim.pgModulePath),
          false,
        )),
    `export default {`,
    `  meta: { description: ${JSON.stringify(input.description)} },`,
    `  async run(event) {`,
    tickClaim === undefined
      ? `    const [, { dispatchScheduleTask }] = await Promise.all([ensureWorkflowWorldInstalled(), loadScheduleTask()]);`
      : `    const [, { dispatchScheduleTask }, pg] = await Promise.all([ensureWorkflowWorldInstalled(), loadScheduleTask(), loadPg()]);`,
    `    return { result: await dispatchScheduleTask(${dispatchArgs.join(", ")}) };`,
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
      ...renderLazyModuleLoader(
        "loadWorkflow",
        "workflowModule",
        JSON.stringify(input.workflowsImportSpecifier),
      ),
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
    lines.push(
      `import { installWorkflowWorldPlugin as __eveInstallWorkflowWorld } from ${JSON.stringify(input.direct.workflowWorldPluginImportSpecifier)};`,
    );
  }
  lines.push(
    `import { getWorld as __eveGetWorkflowWorld } from ${JSON.stringify(input.direct.runtimeImportSpecifier)};`,
    "",
    ...(input.direct.workflowWorldPluginImportSpecifier === undefined
      ? []
      : ["await __eveInstallWorkflowWorld();", ""]),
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

export function renderWorkflowBacklogHandler(input: {
  readonly kubernetesModulePath: string;
  readonly pgModulePath: string;
}): string {
  return [
    "let backlogPromise;",
    "const loadBacklog = () => (backlogPromise ??= Promise.all([",
    `  import(${importSourceModule("src/internal/nitro/routes/workflow-backlog.ts")}),`,
    `  import(${stringifyEsmImportSpecifier(input.kubernetesModulePath)}),`,
    `  import(${stringifyEsmImportSpecifier(input.pgModulePath)}),`,
    "]).then(([handler, kubernetes, pg]) => ({",
    "  handler,",
    "  modules: { createBacklogEndpoints: kubernetes.createBacklogEndpoints, Pool: (pg.default ?? pg).Pool },",
    "})).catch((error) => { backlogPromise = undefined; throw error; }));",
    "export default async (event) => {",
    "  const { handler, modules } = await loadBacklog();",
    "  return await handler.handleWorkflowBacklogRequest(modules, event.req);",
    "};",
  ].join("\n");
}

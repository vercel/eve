import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import {
  resolvePackageDependencyPath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";
import type { PrivateVercelFunctionKind } from "#internal/nitro/routes/private-function-guard.js";

function renderPrivateFunctionGuard(privateVercelFunction: PrivateVercelFunctionKind | undefined): {
  readonly imports: readonly string[];
  readonly statement: readonly string[];
} {
  if (privateVercelFunction === undefined) return { imports: [], statement: [] };
  return {
    imports: [
      `import { rejectUnlessPrivateFunction } from ${importSourceModule("src/internal/nitro/routes/private-function-guard.ts")};`,
    ],
    statement: [
      `  const rejected = rejectUnlessPrivateFunction(${JSON.stringify(privateVercelFunction)});`,
      "  if (rejected !== undefined) return rejected;",
    ],
  };
}

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

function importNitroModule(specifier: "nitro"): string {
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

export function renderChannelHandler(input: {
  readonly builtInHealth?: boolean;
  readonly channelName?: string;
  readonly routeKey: string;
}): string {
  const dispatch = `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  const dispatchLoader = renderLazyModuleLoader(
    "loadChannelDispatch",
    "channelDispatchModule",
    importSourceModule("src/internal/nitro/routes/channel-dispatch.ts"),
  );
  if (input.builtInHealth === true) {
    const channelName = input.channelName ?? "eve";
    const channelKind = `channel:${channelName}`;
    return [
      `import { readCompiledArtifactsOverride } from ${importSourceModule("src/execution/session/runtime-artifacts-source.ts")};`,
      `import { traceChannelRequest } from ${importSourceModule("src/internal/nitro/routes/channel-request-instrumentation.ts")};`,
      `import { workflowEntryReference } from ${importSourceModule("src/hosts/workflow/references.ts")};`,
      importRouteConfig,
      ...dispatchLoader,
      `export default async (event) => {`,
      `  if (readCompiledArtifactsOverride() !== undefined) return ${dispatch};`,
      `  return await traceChannelRequest({ request: event.req, routeKey: ${JSON.stringify(input.routeKey)} }, async (span) => {`,
      `    span?.channel({ channelName: ${JSON.stringify(channelName)}, channelKind: ${JSON.stringify(channelKind)} });`,
      `    return Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });`,
      `  });`,
      `};`,
    ].join("\n");
  }
  return [
    importRouteConfig,
    ...dispatchLoader,
    `export default async (event) => ${dispatch};`,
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

export function renderChannelWebSocketHandler(input: { readonly routeKey: string }): string {
  const dispatch = `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelWebSocketRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  return [
    `import { defineWebSocketHandler } from ${importNitroModule("nitro")};`,
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadChannelDispatch",
      "channelDispatchModule",
      importSourceModule("src/internal/nitro/routes/channel-dispatch.ts"),
    ),
    `export default defineWebSocketHandler(async (event) => ${dispatch});`,
  ].join("\n");
}

export function renderHostHandler(input: {
  readonly context?: Readonly<Record<string, string>>;
  readonly handlerExport: string;
  readonly modulePath: string;
  readonly privateVercelFunction?: PrivateVercelFunctionKind;
}): string {
  const guard = renderPrivateFunctionGuard(input.privateVercelFunction);
  const args =
    input.context === undefined
      ? "config"
      : `{ artifactsConfig: config, ...${JSON.stringify(input.context)} }`;
  return [
    ...guard.imports,
    importRouteConfig,
    ...renderLazyModuleLoader("loadHandler", "handlerModule", importSourceModule(input.modulePath)),
    "export default async (event) => {",
    ...guard.statement,
    `  return Promise.all([ensureWorkflowWorldInstalled(), loadHandler()]).then(([, mod]) => mod.${input.handlerExport}(${args}, event.req));`,
    "};",
  ].join("\n");
}

export function renderScheduleTaskModule(input: {
  readonly description: string;
  readonly taskName: string;
  readonly tickClaim?: {
    readonly claimsPath: string;
    readonly pgModulePath: string;
  };
}): string {
  const { tickClaim } = input;
  const dispatchArgs = [JSON.stringify(input.taskName), "config"];
  if (tickClaim !== undefined) {
    dispatchArgs.push("{ ...tickClaim, firedAt, Pool: (pg.default ?? pg).Pool }");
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
      : [
          `import tickClaims from ${stringifyNitroDataImportSpecifier("text", tickClaim.claimsPath)};`,
          `const tickClaim = JSON.parse(tickClaims)[${JSON.stringify(input.taskName)}];`,
          ...renderLazyModuleLoader(
            "loadPg",
            "pgModule",
            stringifyEsmImportSpecifier(tickClaim.pgModulePath),
            false,
          ),
        ]),
    `export default {`,
    `  meta: { description: ${JSON.stringify(input.description)} },`,
    `  async run(event) {`,
    ...(tickClaim === undefined ? [] : [`    const firedAt = Date.now();`]),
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
  readonly privateVercelFunction?: PrivateVercelFunctionKind;
  readonly workflowsImportSpecifier: string;
}): string {
  const guard = renderPrivateFunctionGuard(input.privateVercelFunction);
  if (input.direct === undefined) {
    return [
      "// Generated by eve. Do not edit by hand.",
      ...guard.imports,
      ...renderLazyModuleLoader(
        "loadWorkflow",
        "workflowModule",
        JSON.stringify(input.workflowsImportSpecifier),
      ),
      "",
      "export default async ({ req }) => {",
      ...guard.statement,
      "  const [, { POST }] = await Promise.all([ensureWorkflowWorldInstalled(), loadWorkflow()]);",
      "  return await POST(req);",
      "};",
      "",
    ].join("\n");
  }

  const lines: string[] = [
    "// Generated by eve. Do not edit by hand.",
    ...guard.imports,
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
    "let __eveAllowHttpFlowDelivery = false;",
    "try {",
    "  const __eveWorkflowWorld = await __eveGetWorkflowWorld();",
    '  if (typeof __eveWorkflowWorld?.registerHandler === "function") {',
    `    __eveWorkflowWorld.registerHandler(${JSON.stringify(input.direct.queuePrefix)}, POST);`,
    '  } else if (__eveWorkflowWorld?.queueAuthMode === "loopback") {',
    "    __eveAllowHttpFlowDelivery = true;",
    "  }",
    "} catch (err) {",
    '  console.warn("[eve] Failed to register direct workflow queue handlers:", err);',
    "}",
    "",
    "export default async ({ req }) => {",
    ...guard.statement,
    "  if (!__eveAllowHttpFlowDelivery) return new Response(null, { status: 404 });",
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

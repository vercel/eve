import { dirname, join } from "node:path";

import { stringifyEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolvePackageSourceFilePath } from "#internal/application/package.js";
import type { WorkflowArtifacts } from "#internal/workflow-build/builder.js";

function importSourceModule(relativeSourcePath: string): string {
  return stringifyEsmImportSpecifier(resolvePackageSourceFilePath(relativeSourcePath));
}

export const ROUTE_CONFIG_ID = "#eve/route-config";

const importRouteConfig = `import config from ${JSON.stringify(ROUTE_CONFIG_ID)};`;
const importEnsureWorkflowWorld = () =>
  `import { ensureWorkflowWorldInstalled } from ${importSourceModule("src/hosts/workflow/world-lifecycle.ts")};`;

export function workflowHandlerPath(
  workflowArtifacts: Pick<WorkflowArtifacts, "workflowsPath">,
): string {
  return join(dirname(workflowArtifacts.workflowsPath), "workflows-handler.mjs");
}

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

export function renderChannelHandler(input: {
  readonly builtInHealth?: boolean;
  readonly channelName?: string;
  readonly ensureWorkflowWorld?: boolean;
  readonly routeKey: string;
}): string {
  const ensureWorld = input.ensureWorkflowWorld !== false;
  const dispatch = ensureWorld
    ? `Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`
    : `loadChannelDispatch().then((mod) => mod.dispatchChannelRequest(event, ${JSON.stringify(input.routeKey)}, config))`;
  const dispatchLoader = renderLazyModuleLoader(
    "loadChannelDispatch",
    "channelDispatchModule",
    importSourceModule("src/routes/channel-dispatch.ts"),
    ensureWorld,
  );
  if (input.builtInHealth === true) {
    const channelName = input.channelName ?? "eve";
    const channelKind = `channel:${channelName}`;
    return [
      `import { readCompiledArtifactsOverride } from ${importSourceModule("src/execution/session/runtime-artifacts-source.ts")};`,
      `import { traceChannelRequest } from ${importSourceModule("src/routes/channel-request-instrumentation.ts")};`,
      ...(ensureWorld
        ? [
            `import { workflowEntryReference } from ${importSourceModule("src/hosts/workflow/references.ts")};`,
          ]
        : []),
      importRouteConfig,
      ...dispatchLoader,
      `export default async (event) => {`,
      `  if (readCompiledArtifactsOverride() !== undefined) return ${dispatch};`,
      `  return await traceChannelRequest({ request: event.req, routeKey: ${JSON.stringify(input.routeKey)} }, async (span) => {`,
      `    span?.channel({ channelName: ${JSON.stringify(channelName)}, channelKind: ${JSON.stringify(channelKind)} });`,
      ensureWorld
        ? `    return Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });`
        : `    return Response.json({ host: "world", ok: true, status: "ready" });`,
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

export function renderChannelWebSocketHandler(
  routeKey: string,
  options: { readonly ensureWorkflowWorld?: boolean } = {},
): string {
  const ensureWorld = options.ensureWorkflowWorld !== false;
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadChannelDispatch",
      "channelDispatchModule",
      importSourceModule("src/routes/channel-dispatch.ts"),
      ensureWorld,
    ),
    ensureWorld
      ? `export default async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadChannelDispatch()]).then(([, mod]) => mod.dispatchChannelWebSocketRequest(event, ${JSON.stringify(routeKey)}, config));`
      : `export default async (event) => loadChannelDispatch().then((mod) => mod.dispatchChannelWebSocketRequest(event, ${JSON.stringify(routeKey)}, config));`,
  ].join("\n");
}

export function renderChannelPreflightHandler(input: { readonly urlPath: string }): string {
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadChannelDispatch",
      "channelDispatchModule",
      importSourceModule("src/routes/channel-dispatch.ts"),
      false,
    ),
    `export default async (event) => (await loadChannelDispatch()).dispatchChannelPreflightRequest(event, ${JSON.stringify(input.urlPath)}, config);`,
  ].join("\n");
}

export function renderHostHandler(input: {
  readonly context?: Readonly<Record<string, string>>;
  readonly ensureWorkflowWorld?: boolean;
  readonly handlerExport: string;
  readonly modulePath: string;
}): string {
  const ensureWorld = input.ensureWorkflowWorld !== false;
  const args =
    input.context === undefined
      ? "config"
      : `{ runtime: config, ...${JSON.stringify(input.context)} }`;
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadHandler",
      "handlerModule",
      importSourceModule(input.modulePath),
      ensureWorld,
    ),
    ensureWorld
      ? `export default async (event) => Promise.all([ensureWorkflowWorldInstalled(), loadHandler()]).then(([, mod]) => mod.${input.handlerExport}(${args}, event.req));`
      : `export default async (event) => loadHandler().then((mod) => mod.${input.handlerExport}(${args}, event.req));`,
  ].join("\n");
}

export function renderScheduleTaskModule(input: {
  readonly description: string;
  readonly ensureWorkflowWorld?: boolean;
  readonly taskName: string;
}): string {
  const ensureWorld = input.ensureWorkflowWorld !== false;
  return [
    importRouteConfig,
    ...renderLazyModuleLoader(
      "loadScheduleTask",
      "scheduleTaskModule",
      importSourceModule("src/routes/schedule-task.ts"),
      ensureWorld,
    ),
    `export default {`,
    `  meta: { description: ${JSON.stringify(input.description)} },`,
    `  async run(event) {`,
    ensureWorld
      ? `    const [, { dispatchScheduleTask }] = await Promise.all([ensureWorkflowWorldInstalled(), loadScheduleTask()]);`
      : `    const { dispatchScheduleTask } = await loadScheduleTask();`,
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
    `  import(${importSourceModule("src/routes/workflow-backlog.ts")}),`,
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

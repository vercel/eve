import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import { createAgentEntryData } from "#compiler/agent-entry.js";
import type { CompileAgentResult } from "#compiler/compile-agent.js";
import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import { modelMetadataSchema } from "#internal/model-catalog.js";
import {
  resolveInstalledPackageInfo,
  resolvePackageCompiledFilePath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";
import type { AgentWorkflowWorldDefinition } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { sandboxPreparedArtifactsManifestSchema } from "#shared/sandbox-prepared-artifacts.js";
import {
  prepareAuthoredRuntimeModules,
  type PreparedAuthoredRuntimeModules,
} from "#internal/authored-runtime-modules.js";
import { type InstrumentationLayout } from "#internal/instrumentation-layout.js";
import { resolveWorkflowWorldImport } from "#hosts/workflow/world-target.js";
import { BUILD_DEPLOYMENT_ID_PLACEHOLDER } from "#internal/nitro/host/build-deployment-id.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";

export type BuiltInWorkflowWorldTarget = "local" | "vercel";

export interface GeneratedInstrumentationLayout {
  readonly kind: "directory";
  readonly slots: readonly string[];
}

export interface GeneratedCompiledArtifactsFiles {
  readonly authoredWorkflowModules?: AuthoredWorkflowModules;
  bootstrapPath: string;
  workflowWorldPluginPath: string;
  instrumentationPluginPath?: string;
  instrumentationLayout?: GeneratedInstrumentationLayout;
  instrumentationSourcePaths?: readonly string[];
  hostBundledPackageRoots?: readonly string[];
}

export async function writeCompiledArtifactsFiles(input: {
  compileResult: CompileAgentResult;
  defaultWorkflowWorld: BuiltInWorkflowWorldTarget;
  outDir: string;
}): Promise<GeneratedCompiledArtifactsFiles> {
  const bootstrapPath = join(input.outDir, "compiled-artifacts-bootstrap.mjs");
  const instrumentationPluginPath = join(input.outDir, "compiled-artifacts-instrumentation.mjs");
  const workflowWorldPluginPath = join(input.outDir, "compiled-artifacts-workflow-world.mjs");
  const dataPath = await writeCompiledArtifactsData(input);
  const prepared = await prepareAuthoredRuntimeModules({
    agentEntryPath: input.compileResult.paths.agentEntryPath,
    appRoot: input.compileResult.project.appRoot,
    graph: input.compileResult.graph,
    hostMetadata: input.compileResult.hostMetadata,
  });

  await Promise.all(
    Object.entries(prepared.entryChunks).map(([fileName, code]) =>
      writeFile(join(input.outDir, fileName), code),
    ),
  );
  const agentEntryPath = join(input.outDir, prepared.agentEntryFileName);
  const channelsEntryPath = join(input.outDir, prepared.channelsEntryFileName);
  const agentInfoEntryPath = await writePrecomputedAgentInfoEntry({
    compileResult: input.compileResult,
    outDir: input.outDir,
  });
  await writeFile(
    bootstrapPath,
    createCompiledArtifactsBootstrapSource({
      agentEntryImportPath: agentEntryPath,
      agentInfoImportPath: agentInfoEntryPath,
      channelsEntryImportPath: channelsEntryPath,
      dataPath,
      installModulePath: resolvePackageSourceFilePath("src/runtime/loaders/bundled-artifacts.ts"),
    }),
  );
  await writeFile(
    workflowWorldPluginPath,
    createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: bootstrapPath,
      configuredWorld: input.compileResult.hostMetadata.workflowWorld,
      defaultWorld: input.defaultWorkflowWorld,
    }),
  );

  const generatedArtifacts: GeneratedCompiledArtifactsFiles = {
    authoredWorkflowModules: prepared.authoredWorkflowModules,
    bootstrapPath,
    hostBundledPackageRoots: prepared.hostBundledPackageRoots,
    workflowWorldPluginPath,
  };

  const instrumentationLayout = await writePreparedInstrumentation({
    instrumentation: prepared.instrumentation,
    outDir: input.outDir,
  });
  await writeFile(
    instrumentationPluginPath,
    createInstrumentationPluginSource({
      agentName: input.compileResult.hostMetadata.agentName,
      layout: instrumentationLayout,
    }),
  );
  generatedArtifacts.instrumentationPluginPath = instrumentationPluginPath;
  generatedArtifacts.instrumentationLayout = generatedInstrumentationLayout(instrumentationLayout);
  generatedArtifacts.instrumentationSourcePaths =
    instrumentationSourcePathsOf(instrumentationLayout);

  return generatedArtifacts;
}

export async function writeCompiledArtifactsData(input: {
  compileResult: CompileAgentResult;
  outDir: string;
}): Promise<string> {
  const dataPath = join(input.outDir, "compiled-artifacts-data.json");
  const sandboxPreparedArtifacts = sandboxPreparedArtifactsManifestSchema.parse(
    JSON.parse(await readFile(input.compileResult.paths.sandboxPreparedArtifactsPath, "utf8")),
  );
  const modelMetadata = modelMetadataSchema.parse(
    JSON.parse(await readFile(input.compileResult.paths.modelMetadataPath, "utf8")),
  );

  await mkdir(input.outDir, { recursive: true });
  await writeFile(
    dataPath,
    JSON.stringify({
      agentEntryData: createAgentEntryData(input.compileResult),
      metadata: input.compileResult.metadata,
      modelMetadata,
      sandboxPreparedArtifacts,
    }),
  );
  return dataPath;
}

async function writePreparedInstrumentation(input: {
  readonly instrumentation: PreparedAuthoredRuntimeModules["instrumentation"];
  readonly outDir: string;
}): Promise<InstrumentationLayout> {
  const writeOne = async (sourceId: string, code: string): Promise<string> => {
    const path = join(input.outDir, `compiled-artifacts-instrumentation-${sourceId}.mjs`);
    await writeFile(path, code);
    return path;
  };

  const modulePathsBySlot: Record<string, string> = {};
  for (const [slot, code] of Object.entries(input.instrumentation.moduleCodeBySlot)) {
    modulePathsBySlot[slot] = await writeOne(slot, code);
  }
  return { kind: "directory", modulePathsBySlot };
}

function instrumentationSourcePathsOf(layout: InstrumentationLayout): readonly string[] {
  return Object.values(layout.modulePathsBySlot);
}

function generatedInstrumentationLayout(
  layout: InstrumentationLayout,
): GeneratedInstrumentationLayout {
  return { kind: "directory", slots: Object.keys(layout.modulePathsBySlot) };
}

async function writePrecomputedAgentInfoEntry(input: {
  readonly compileResult: CompileAgentResult;
  readonly outDir: string;
}): Promise<string | undefined> {
  const rootConfig = input.compileResult.graph.root.agent.config;
  if (rootConfig === undefined) return undefined;
  const rootMeta = input.compileResult.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  if (rootMeta === undefined) return undefined;

  const modelRouting =
    rootConfig.dynamicModel === undefined
      ? (rootMeta.modelRouting ?? rootConfig.modelRouting)
      : undefined;
  const baseResponse = buildAgentInfoResponse(
    {
      graph: input.compileResult.graph,
      hostMetadata: input.compileResult.hostMetadata,
      schedules: [...(input.compileResult.graph.root.agent.schedules ?? [])],
    },
    {
      gatewayCredentials: { apiKey: false, oidc: false },
      mode: "production",
    },
  );
  const infoDataPath = join(input.outDir, "compiled-artifacts-agent-info.json");
  const infoEntryPath = join(input.outDir, "compiled-artifacts-agent-info.mjs");
  await writeFile(
    infoDataPath,
    JSON.stringify({
      baseResponse,
      ...(modelRouting !== undefined && { modelRouting }),
    }),
  );
  await writeFile(
    infoEntryPath,
    [
      "// Generated by eve. Do not edit by hand.",
      `import data from ${stringifyNitroDataImportSpecifier("text", infoDataPath)};`,
      "",
      "export const loadAgentInfo = () => JSON.parse(data);",
      "",
    ].join("\n"),
  );
  return infoEntryPath;
}

function createCompiledArtifactsBootstrapSource(input: {
  agentEntryImportPath: string;
  agentInfoImportPath?: string;
  channelsEntryImportPath: string;
  dataPath: string;
  installModulePath: string;
}): string {
  const agentInfoLines =
    input.agentInfoImportPath === undefined
      ? []
      : [
          "let agentInfoPromise;",
          `const loadAgentInfo = () => (agentInfoPromise ??= import(${stringifyEsmImportSpecifier(input.agentInfoImportPath)}).then((module) => module.loadAgentInfo()));`,
        ];
  const installedFields = [
    "...artifacts",
    "hostMetadata: agentEntryData.hostMetadata",
    "loadAgentEntry",
    ...(input.agentInfoImportPath === undefined ? [] : ["loadAgentInfo"]),
    "loadRootChannels",
  ].join(", ");
  return [
    "// Generated by eve. Do not edit by hand.",
    `import data from ${stringifyNitroDataImportSpecifier("text", input.dataPath)};`,
    `import { installBundledCompiledArtifacts } from ${stringifyEsmImportSpecifier(input.installModulePath)};`,
    `import { installEveWorkflowQueueNamespace } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/queue.ts"))};`,
    "",
    "const { agentEntryData, ...artifacts } = JSON.parse(data);",
    "let agentEntryPromise;",
    `const loadAgentEntry = () => (agentEntryPromise ??= import(${stringifyEsmImportSpecifier(input.agentEntryImportPath)}).then((module) => module.createAgentEntry(agentEntryData)));`,
    ...agentInfoLines,
    "let rootChannelsPromise;",
    `const loadRootChannels = () => (rootChannelsPromise ??= import(${stringifyEsmImportSpecifier(input.channelsEntryImportPath)}).then((module) => module.createRootChannels(agentEntryData)));`,
    "installEveWorkflowQueueNamespace(agentEntryData.hostMetadata.agentName);",
    `installBundledCompiledArtifacts({ ${installedFields} });`,
    "",
  ].join("\n");
}

function resolveInstallWorldImportSpecifier(): string {
  return resolvePackageSourceFilePath("src/hosts/workflow/world-install.ts");
}

interface WorkflowWorldWiring {
  readonly moduleImportSpecifier: string;
  readonly extraImportLines: readonly string[];
  readonly createWorldSource: string;
}

function resolveWorkflowWorldWiring(packageName: string): WorkflowWorldWiring {
  if (packageName === "@workflow/world-local") {
    const dataDirectoryImportSpecifier = stringifyEsmImportSpecifier(
      resolvePackageSourceFilePath("src/hosts/workflow/world-dir.ts"),
    );
    const deliveryTimeoutsImportSpecifier = stringifyEsmImportSpecifier(
      resolvePackageSourceFilePath("src/hosts/workflow/runtime/local-world-delivery-timeouts.ts"),
    );
    const queueAuthImportSpecifier = stringifyEsmImportSpecifier(
      resolvePackageSourceFilePath("src/hosts/workflow/runtime/local-world-queue-auth.ts"),
    );
    const moduleImportSpecifier = resolvePackageCompiledFilePath(
      `src/compiled/${packageName}/index.js`,
    );
    const importLines = `
import { applyLocalWorkflowWorldDeliveryTimeoutDefaults } from ${deliveryTimeoutsImportSpecifier};
import { assertLocalWorkflowQueueAuthEnforced } from ${queueAuthImportSpecifier};
import { resolveLocalWorkflowWorldDataDirectory } from ${dataDirectoryImportSpecifier};`.trimStart();
    const createWorldSource = `
assertLocalWorkflowQueueAuthEnforced();
applyLocalWorkflowWorldDeliveryTimeoutDefaults();
const workflowWorld = await workflowWorldModule.createWorld({
  dataDir: resolveLocalWorkflowWorldDataDirectory(process.cwd()),
  recoverActiveRuns: true,
});`.trimStart();
    return {
      moduleImportSpecifier,
      extraImportLines: importLines.split("\n"),
      createWorldSource,
    };
  }

  if (packageName === "@workflow/world-vercel") {
    const moduleImportSpecifier = resolvePackageCompiledFilePath(
      `src/compiled/${packageName}/index.js`,
    );
    const { name, version } = resolveInstalledPackageInfo();
    const createWorldSource = `
const workflowWorld = await workflowWorldModule.createWorld({
  headers: { "User-Agent": ${JSON.stringify(`${name}/${version}`)} },
});`.trimStart();
    return {
      moduleImportSpecifier,
      extraImportLines: [],
      createWorldSource,
    };
  }

  const workflowRuntimeImportSpecifier = stringifyEsmImportSpecifier(
    resolvePackageCompiledFilePath("src/compiled/@workflow/core/runtime.js"),
  );
  return {
    moduleImportSpecifier: packageName,
    extraImportLines: [`import { createWorldFromModule } from ${workflowRuntimeImportSpecifier};`],
    createWorldSource: "const workflowWorld = await createWorldFromModule(workflowWorldModule);",
  };
}

export function createWorkflowWorldPluginSource(input: {
  compiledArtifactsBootstrapPath: string;
  configuredWorld: AgentWorkflowWorldDefinition | undefined;
  defaultWorld: BuiltInWorkflowWorldTarget;
}): string {
  const targetWorld = input.configuredWorld ?? input.defaultWorld;
  const packageName = resolveWorkflowWorldImport(targetWorld);
  const wiring = resolveWorkflowWorldWiring(packageName);

  return [
    "// Generated by eve. Do not edit by hand.",
    `import ${stringifyEsmImportSpecifier(input.compiledArtifactsBootstrapPath)};`,
    `import * as workflowWorldModule from ${stringifyEsmImportSpecifier(wiring.moduleImportSpecifier)};`,
    ...wiring.extraImportLines,
    `import { installWorkflowWorld } from ${stringifyEsmImportSpecifier(resolveInstallWorldImportSpecifier())};`,
    `import { installWorkflowDeploymentId } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/deployment-id.ts"))};`,
    "",
    `installWorkflowDeploymentId(${JSON.stringify(BUILD_DEPLOYMENT_ID_PLACEHOLDER)});`,
    wiring.createWorldSource,
    `await installWorkflowWorld({ packageName: ${JSON.stringify(input.configuredWorld)}, world: workflowWorld });`,
    "",
  ].join("\n");
}

function createInstrumentationPluginSource(input: {
  agentName: string;
  layout: InstrumentationLayout;
}): string {
  const agentName = JSON.stringify(input.agentName);

  const registerProviderPath = resolvePackageSourceFilePath(
    "src/instrumentation/providers-bootstrap.ts",
  );
  const slots = Object.entries(input.layout.modulePathsBySlot);

  return [
    "// Generated by eve. Do not edit by hand.",
    ...slots.map(
      ([slot, modulePath], index) =>
        `import * as provider${index} from ${stringifyEsmImportSpecifier(modulePath)}; // ${slot}`,
    ),
    `import { finalizeInstrumentationProvidersAsync, registerInstrumentationProvider, seedInstrumentationProviders, shutdownInstrumentationProviders } from ${stringifyEsmImportSpecifier(registerProviderPath)};`,
    "",
    "seedInstrumentationProviders();",
    "",
    ...slots.flatMap(([slot], index) => [
      "await registerInstrumentationProvider({",
      `  agentName: ${agentName},`,
      `  slot: ${JSON.stringify(slot)},`,
      `  value: provider${index}.default,`,
      "});",
    ]),
    "",
    `await finalizeInstrumentationProvidersAsync({ serviceName: ${agentName} });`,
    "",
    "// Default export satisfies the Nitro plugin contract so this file",
    "// can be used directly as a Nitro plugin without a separate wrapper.",
    "export default function installInstrumentationPlugin(nitroApp) {",
    "  // The last point a buffered exporter can still reach the network.",
    "  nitroApp?.hooks?.hook('close', async () => {",
    "    await shutdownInstrumentationProviders();",
    "  });",
    "}",
    "",
  ].join("\n");
}

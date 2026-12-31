import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import type { BuildManifestResult } from "#compiler/build-manifest.js";
import { createStaticAgentEntryData } from "#compiler/static-agent-entry.js";
import {
  stringifyEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import { modelMetadataSchema } from "#internal/model-catalog-schemas.js";
import {
  resolveInstalledPackageInfo,
  resolvePackageSourceFilePath,
  resolvePackageVendorFilePath,
} from "#internal/application/package.js";
import type {
  AgentWorkflowVmDefinition,
  AgentWorkflowWorldDefinition,
} from "#shared/agent-definition.js";
import { resolveEffectiveWorkflowVm } from "#shared/workflow-vm.js";
import { WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";
import { sandboxPreparedArtifactsManifestSchema } from "#shared/sandbox-prepared-artifacts-schemas.js";
import {
  COMPILED_AGENT_ENTRY_FILE_NAME,
  COMPILED_CHANNELS_ENTRY_FILE_NAME,
} from "#internal/authored-module-loader.js";
import {
  prepareAuthoredRuntimeModules,
  type PreparedAuthoredRuntimeModules,
} from "#internal/authored-runtime-modules.js";
import { type InstrumentationLayout } from "#internal/instrumentation-layout.js";
import { resolveWorkflowWorldImport } from "#hosts/workflow/world-target.js";
import { BUILD_DEPLOYMENT_ID_PLACEHOLDER } from "#internal/nitro/host/build-deployment-id.js";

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
  compileResult: BuildManifestResult;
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
    hostMetadata: input.compileResult.hostMetadata,
    nodeSlots: input.compileResult.nodeSlots,
    staticResources: input.compileResult.staticResources,
  });

  await Promise.all(
    Object.entries(prepared.entryChunks).map(([fileName, code]) =>
      writeFile(join(input.outDir, fileName), code),
    ),
  );
  const agentEntryPath = join(input.outDir, COMPILED_AGENT_ENTRY_FILE_NAME);
  const channelsEntryPath = join(input.outDir, COMPILED_CHANNELS_ENTRY_FILE_NAME);
  await writeFile(
    bootstrapPath,
    createCompiledArtifactsBootstrapSource({
      agentEntryImportPath: agentEntryPath,
      channelsEntryImportPath: channelsEntryPath,
      dataPath,
      installModulePath: resolvePackageSourceFilePath(
        "src/execution/session/runtime-artifacts-source.ts",
      ),
    }),
  );
  await writeFile(
    workflowWorldPluginPath,
    createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: bootstrapPath,
      configuredVm:
        input.compileResult.hostMetadata.workflowVm === "quickjs"
          ? resolveEffectiveWorkflowVm("quickjs")
          : input.compileResult.hostMetadata.workflowVm,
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
  compileResult: BuildManifestResult;
  hostedAgentId?: string;
  hostedLegacyAgentNames?: readonly string[];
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
      agentEntryData: createStaticAgentEntryData(input.compileResult),
      ...(input.hostedAgentId !== undefined && { hostedAgentId: input.hostedAgentId }),
      ...(input.hostedLegacyAgentNames !== undefined &&
        input.hostedLegacyAgentNames.length > 0 && {
          hostedLegacyAgentNames: input.hostedLegacyAgentNames,
        }),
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

function createCompiledArtifactsBootstrapSource(input: {
  agentEntryImportPath: string;
  channelsEntryImportPath: string;
  dataPath: string;
  installModulePath: string;
}): string {
  return [
    "// Generated by eve. Do not edit by hand.",
    `import data from ${stringifyNitroDataImportSpecifier("text", input.dataPath)};`,
    `import { installBundledCompiledArtifacts } from ${stringifyEsmImportSpecifier(input.installModulePath)};`,
    `import { installEveWorkflowQueueNamespace } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/queue.ts"))};`,
    "",
    "const { agentEntryData, ...artifacts } = JSON.parse(data);",
    "let agentEntryPromise;",
    `const loadAgentEntry = () => (agentEntryPromise ??= import(${stringifyEsmImportSpecifier(input.agentEntryImportPath)}).then((module) => module.createAgentEntry(agentEntryData)).catch((error) => { agentEntryPromise = undefined; throw error; }));`,
    "let rootChannelsPromise;",
    `const loadRootChannels = () => (rootChannelsPromise ??= import(${stringifyEsmImportSpecifier(input.channelsEntryImportPath)}).then((module) => module.createRootChannels(agentEntryData)).catch((error) => { rootChannelsPromise = undefined; throw error; }));`,
    "installEveWorkflowQueueNamespace(agentEntryData.hostMetadata.agentName);",
    "installBundledCompiledArtifacts({ ...artifacts, hostMetadata: agentEntryData.hostMetadata, loadAgentEntry, loadRootChannels });",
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
    const moduleImportSpecifier = resolvePackageVendorFilePath(
      "workflow-world-local.js",
      "@workflow/world-local",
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
    const moduleImportSpecifier = resolvePackageVendorFilePath(
      "workflow-world-vercel.js",
      "@workflow/world-vercel",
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
    resolvePackageVendorFilePath("workflow-core-runtime.js", "@workflow/core/runtime"),
  );
  return {
    moduleImportSpecifier: packageName,
    extraImportLines: [`import { createWorldFromModule } from ${workflowRuntimeImportSpecifier};`],
    createWorldSource: "const workflowWorld = await createWorldFromModule(workflowWorldModule);",
  };
}

export function createWorkflowWorldPluginSource(input: {
  compiledArtifactsBootstrapPath: string;
  configuredVm?: AgentWorkflowVmDefinition;
  configuredWorld: AgentWorkflowWorldDefinition | undefined;
  defaultWorld: BuiltInWorkflowWorldTarget;
}): string {
  const targetWorld = input.configuredWorld ?? input.defaultWorld;
  const packageName = resolveWorkflowWorldImport(targetWorld);
  const wiring = resolveWorkflowWorldWiring(packageName);

  const checksWorkflowRole = input.configuredWorld === WORLD_POSTGRES_PACKAGE;
  const indentedCreateWorld = wiring.createWorldSource
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

  const lines = [
    "// Generated by eve. Do not edit by hand.",
    `import ${stringifyEsmImportSpecifier(input.compiledArtifactsBootstrapPath)};`,
    `import * as workflowWorldModule from ${stringifyEsmImportSpecifier(wiring.moduleImportSpecifier)};`,
    ...wiring.extraImportLines,
    `import { installWorkflowWorld } from ${stringifyEsmImportSpecifier(resolveInstallWorldImportSpecifier())};`,
    `import { installWorkflowDeploymentId } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/deployment-id.ts"))};`,
  ];
  if (input.configuredVm !== undefined) {
    lines.push(
      `import { installWorkflowVm } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/vm-mode.ts"))};`,
    );
  }
  if (checksWorkflowRole) {
    lines.push(
      `import { resolveWorkflowRole } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/shared/postgres-chart.ts"))};`,
    );
  }
  lines.push(
    "",
    "let installPromise;",
    "export function installWorkflowWorldPlugin() {",
    "  return (installPromise ??= (async () => {",
    `    installWorkflowDeploymentId(${JSON.stringify(BUILD_DEPLOYMENT_ID_PLACEHOLDER)});`,
  );
  if (input.configuredVm !== undefined) {
    lines.push(`    installWorkflowVm(${JSON.stringify(input.configuredVm)});`);
  }
  if (checksWorkflowRole) {
    lines.push("    resolveWorkflowRole();");
  }
  lines.push(
    indentedCreateWorld,
    `    await installWorkflowWorld({ packageName: ${JSON.stringify(input.configuredWorld)}, world: workflowWorld });`,
    "  })().catch((error) => {",
    "    installPromise = undefined;",
    "    throw error;",
    "  }));",
    "}",
    "",
  );
  return lines.join("\n");
}

function createInstrumentationPluginSource(input: {
  agentName: string;
  layout: InstrumentationLayout;
}): string {
  const agentName = JSON.stringify(input.agentName);

  const registerProviderPath = resolvePackageSourceFilePath("src/instrumentation/providers.ts");
  const slots = Object.entries(input.layout.modulePathsBySlot);

  return [
    "// Generated by eve. Do not edit by hand.",
    ...slots.map(
      ([slot, modulePath], index) =>
        `import * as provider${index} from ${stringifyEsmImportSpecifier(modulePath)}; // ${slot}`,
    ),
    `import { finalizeInstrumentationProviders, registerInstrumentationProvider, seedInstrumentationProviders, shutdownInstrumentationProviders } from ${stringifyEsmImportSpecifier(registerProviderPath)};`,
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
    `await finalizeInstrumentationProviders({ serviceName: ${agentName} });`,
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

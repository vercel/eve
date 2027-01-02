import { readFile } from "node:fs/promises";

import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import type { BuildManifestResult } from "#compiler/build-manifest.js";
import { createStaticAgentEntryData } from "#compiler/static-agent-entry.js";
import { stringifyEsmImportSpecifier } from "#internal/application/import-specifier.js";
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
import { prepareAuthoredRuntimeModules } from "#internal/authored-runtime-modules.js";
import { resolveWorkflowWorldImport } from "#hosts/workflow/world-target.js";
import { BUILD_DEPLOYMENT_ID_PLACEHOLDER } from "#internal/build/host/build-deployment-id.js";

export type BuiltInWorkflowWorldTarget = "local" | "vercel";

export const COMPILED_ARTIFACTS_DATA_ID = "#eve/compiled-artifacts-data.mjs";
export const COMPILED_ARTIFACTS_BOOTSTRAP_ID = "#eve/compiled-artifacts-bootstrap.mjs";
export const COMPILED_ARTIFACTS_WORKFLOW_WORLD_ID = "#eve/compiled-artifacts-workflow-world.mjs";
export const COMPILED_ARTIFACTS_INSTRUMENTATION_ID = "#eve/compiled-artifacts-instrumentation.mjs";
export const COMPILED_ARTIFACTS_AGENT_ENTRY_ID = `#eve/${COMPILED_AGENT_ENTRY_FILE_NAME}`;
export const COMPILED_ARTIFACTS_CHANNELS_ENTRY_ID = `#eve/${COMPILED_CHANNELS_ENTRY_FILE_NAME}`;

export function compiledArtifactsInstrumentationSlotId(slot: string): string {
  return `#eve/compiled-artifacts-instrumentation-${slot}.mjs`;
}

export interface PreparedCompiledArtifacts {
  readonly authoredWorkflowModules?: AuthoredWorkflowModules;
  readonly bootstrapId: string;
  readonly workflowWorldId: string;
  readonly instrumentationId?: string;
  readonly instrumentationSlots: readonly string[];
  readonly hostBundledPackageRoots?: readonly string[];
  readonly sideEffectIds: readonly string[];
  readonly virtualModules: Map<string, string>;
}

export async function prepareCompiledArtifacts(input: {
  compileResult: BuildManifestResult;
  defaultWorkflowWorld: BuiltInWorkflowWorldTarget;
}): Promise<PreparedCompiledArtifacts> {
  const [dataSource, prepared] = await Promise.all([
    createCompiledArtifactsDataSource(input),
    prepareAuthoredRuntimeModules({
      agentEntryPath: input.compileResult.paths.agentEntryPath,
      appRoot: input.compileResult.project.appRoot,
      hostMetadata: input.compileResult.hostMetadata,
      nodeSlots: input.compileResult.nodeSlots,
      staticResources: input.compileResult.staticResources,
    }),
  ]);

  const virtualModules = new Map<string, string>([[COMPILED_ARTIFACTS_DATA_ID, dataSource]]);

  for (const [fileName, code] of Object.entries(prepared.entryChunks)) {
    virtualModules.set(`#eve/${fileName}`, code);
  }

  virtualModules.set(
    COMPILED_ARTIFACTS_BOOTSTRAP_ID,
    createCompiledArtifactsBootstrapSource({
      agentEntryImportPath: COMPILED_ARTIFACTS_AGENT_ENTRY_ID,
      channelsEntryImportPath: COMPILED_ARTIFACTS_CHANNELS_ENTRY_ID,
      dataImportPath: COMPILED_ARTIFACTS_DATA_ID,
      installModulePath: resolvePackageSourceFilePath(
        "src/execution/session/runtime-artifacts-source.ts",
      ),
    }),
  );

  virtualModules.set(
    COMPILED_ARTIFACTS_WORKFLOW_WORLD_ID,
    createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: COMPILED_ARTIFACTS_BOOTSTRAP_ID,
      configuredVm:
        input.compileResult.hostMetadata.workflowVm === "quickjs"
          ? resolveEffectiveWorkflowVm("quickjs")
          : input.compileResult.hostMetadata.workflowVm,
      configuredWorld: input.compileResult.hostMetadata.workflowWorld,
      defaultWorld: input.defaultWorkflowWorld,
    }),
  );

  const instrumentationSlots = Object.keys(prepared.instrumentation.moduleCodeBySlot);
  const instrumentationSlotIds: Record<string, string> = {};
  for (const [slot, code] of Object.entries(prepared.instrumentation.moduleCodeBySlot)) {
    const slotId = compiledArtifactsInstrumentationSlotId(slot);
    virtualModules.set(slotId, code);
    instrumentationSlotIds[slot] = slotId;
  }

  virtualModules.set(
    COMPILED_ARTIFACTS_INSTRUMENTATION_ID,
    createInstrumentationPluginSource({
      agentName: input.compileResult.hostMetadata.agentName,
      moduleIdsBySlot: instrumentationSlotIds,
    }),
  );

  return {
    authoredWorkflowModules: prepared.authoredWorkflowModules,
    bootstrapId: COMPILED_ARTIFACTS_BOOTSTRAP_ID,
    hostBundledPackageRoots: prepared.hostBundledPackageRoots,
    instrumentationId: COMPILED_ARTIFACTS_INSTRUMENTATION_ID,
    instrumentationSlots,
    sideEffectIds: [
      COMPILED_ARTIFACTS_BOOTSTRAP_ID,
      COMPILED_ARTIFACTS_WORKFLOW_WORLD_ID,
      COMPILED_ARTIFACTS_INSTRUMENTATION_ID,
      ...Object.values(instrumentationSlotIds),
    ],
    virtualModules,
    workflowWorldId: COMPILED_ARTIFACTS_WORKFLOW_WORLD_ID,
  };
}

export async function createCompiledArtifactsDataSource(input: {
  compileResult: BuildManifestResult;
  hostedAgentId?: string;
  hostedLegacyAgentNames?: readonly string[];
}): Promise<string> {
  const [rawSandbox, rawModelMetadata] = await Promise.all([
    readFile(input.compileResult.paths.sandboxPreparedArtifactsPath, "utf8"),
    readFile(input.compileResult.paths.modelMetadataPath, "utf8"),
  ]);
  const sandboxPreparedArtifacts = sandboxPreparedArtifactsManifestSchema.parse(
    JSON.parse(rawSandbox),
  );
  const modelMetadata = modelMetadataSchema.parse(JSON.parse(rawModelMetadata));

  return `export default ${JSON.stringify({
    agentEntryData: createStaticAgentEntryData(input.compileResult),
    ...(input.hostedAgentId !== undefined && { hostedAgentId: input.hostedAgentId }),
    ...(input.hostedLegacyAgentNames !== undefined &&
      input.hostedLegacyAgentNames.length > 0 && {
        hostedLegacyAgentNames: input.hostedLegacyAgentNames,
      }),
    metadata: input.compileResult.metadata,
    modelMetadata,
    sandboxPreparedArtifacts,
  })};\n`;
}

export async function refreshCompiledArtifactsData(
  artifacts: PreparedCompiledArtifacts,
  input: {
    compileResult: BuildManifestResult;
    hostedAgentId?: string;
    hostedLegacyAgentNames?: readonly string[];
  },
): Promise<void> {
  const dataSource = await createCompiledArtifactsDataSource(input);
  artifacts.virtualModules.set(COMPILED_ARTIFACTS_DATA_ID, dataSource);
}

function createCompiledArtifactsBootstrapSource(input: {
  agentEntryImportPath: string;
  channelsEntryImportPath: string;
  dataImportPath: string;
  installModulePath: string;
}): string {
  return [
    `import data from ${stringifyEsmImportSpecifier(input.dataImportPath)};`,
    `import { installBundledCompiledArtifacts } from ${stringifyEsmImportSpecifier(input.installModulePath)};`,
    `import { installEveWorkflowQueueNamespace } from ${stringifyEsmImportSpecifier(resolvePackageSourceFilePath("src/hosts/workflow/queue.ts"))};`,
    "",
    "const { agentEntryData, ...artifacts } = data;",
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
  moduleIdsBySlot: Readonly<Record<string, string>>;
}): string {
  const agentName = JSON.stringify(input.agentName);
  const registerProviderPath = resolvePackageSourceFilePath("src/instrumentation/providers.ts");
  const slots = Object.entries(input.moduleIdsBySlot);

  return [
    ...slots.map(
      ([, moduleId], index) =>
        `import * as provider${index} from ${stringifyEsmImportSpecifier(moduleId)};`,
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
    "export default function installInstrumentationPlugin(app) {",
    "  app?.onClose?.(async () => {",
    "    await shutdownInstrumentationProviders();",
    "  });",
    "}",
    "",
  ].join("\n");
}

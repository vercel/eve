import { type CliRow, createCliTheme, renderCliSection } from "#cli/ui/output.js";
import type { HostSubagentMetadata } from "#compiler/host-metadata.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import type { ResolvedInstructionsDefinition, ResolvedToolDefinition } from "#runtime/types.js";
import { type ApplicationInspection, inspectApplication } from "#services/inspect-application.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { JsonObject } from "#shared/json.js";

interface CliInfoLogger {
  log(message: string): void;
}

export interface PrintApplicationInfoOptions {
  json?: boolean;
}

export interface ApplicationInfoJson {
  eveVersion: string;
  appRoot: string;
  agentRoot: string | null;
  layout: string | null;
  status: string;
  diagnostics: { errors: number; warnings: number } | null;
  model: string | null;
  instructions: string | null;
  skills: string[];
  tools: string[];
  toolInputSchemas: {
    root: Record<string, JsonObject>;
    subagents: Record<string, Record<string, JsonObject>>;
  };
  subagents: string[];
  schedules: string[];
  channels: { name: string; kind: string | null; method: string | null; urlPath: string | null }[];
  messaging: { create: string; messages: string; stream: string };
  artifacts: {
    agentEntry: string;
    discoveryManifest: string;
    diagnostics: string;
    metadata: string;
  } | null;
}

function formatInstructions(instructions: readonly ResolvedInstructionsDefinition[]): string {
  return instructions
    .map((instructions) => `${instructions.logicalPath} (${instructions.role})`)
    .join(", ");
}

export function buildApplicationInfoJson(inspection: ApplicationInspection): ApplicationInfoJson {
  const { application: info, compiledState, messaging } = inspection;
  const rootAgent = compiledState?.graph.root.agent;
  const rootMeta = compiledState?.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  return {
    eveVersion: resolveInstalledPackageInfo().version,
    appRoot: info.appRoot,
    agentRoot: compiledState?.project.agentRoot ?? null,
    layout: compiledState?.project.layout ?? null,
    status: compiledState?.metadata.status ?? "unavailable",
    diagnostics: compiledState
      ? {
          errors: compiledState.metadata.discovery.summary.errors,
          warnings: compiledState.metadata.discovery.summary.warnings,
        }
      : null,
    model: rootAgent?.config?.model?.id ?? null,
    instructions:
      rootAgent === undefined || rootAgent.instructions.length === 0
        ? null
        : formatInstructions(rootAgent.instructions),
    skills: (rootAgent?.skills ?? []).map((skill) => skill.name),
    tools: (rootAgent?.tools ?? []).map((tool) => tool.name),
    toolInputSchemas: {
      root: modelInputSchemas(rootAgent?.tools ?? []),
      subagents:
        compiledState === null
          ? {}
          : subagentModelInputSchemas(compiledState.graph, compiledState.hostMetadata.subagents),
    },
    subagents: (compiledState?.hostMetadata.subagents ?? []).map((subagent) => subagent.name),
    schedules: (rootAgent?.schedules ?? []).map((schedule) => schedule.name),
    channels: (rootMeta?.channelRoutes.effective ?? []).map((channel) => ({
      name: channel.name,
      kind: channel.adapterKind ?? null,
      method: channel.method,
      urlPath: channel.urlPath,
    })),
    messaging: {
      create: messaging.createSessionRoutePath,
      messages: messaging.sessionMessagesRoutePattern,
      stream: messaging.streamRoutePattern,
    },
    artifacts: compiledState
      ? {
          agentEntry: compiledState.paths.agentEntryPath,
          discoveryManifest: compiledState.paths.discoveryManifestPath,
          diagnostics: compiledState.paths.diagnosticsPath,
          metadata: compiledState.paths.compileMetadataPath,
        }
      : null,
  };
}

function modelInputSchemas(tools: readonly ResolvedToolDefinition[]): Record<string, JsonObject> {
  return Object.fromEntries(
    tools.flatMap((tool) =>
      tool.modelInputSchema === undefined ? [] : [[tool.name, tool.modelInputSchema]],
    ),
  );
}

function subagentModelInputSchemas(
  graph: ResolvedAgentGraphBundle,
  subagents: readonly HostSubagentMetadata[],
): Record<string, Record<string, JsonObject>> {
  const subagentsByNodeId = new Map(subagents.map((subagent) => [subagent.nodeId, subagent]));
  const pathOf = (subagent: HostSubagentMetadata): string => {
    const parent = subagentsByNodeId.get(subagent.parentNodeId);
    return parent === undefined ? subagent.name : `${pathOf(parent)}/${subagent.name}`;
  };
  return Object.fromEntries(
    subagents.map((subagent) => [
      pathOf(subagent),
      modelInputSchemas(graph.nodesByNodeId.get(subagent.nodeId)?.agent.tools ?? []),
    ]),
  );
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatDiscoverySummary(errors: number, warnings: number): string {
  return `${pluralize(errors, "error")}, ${pluralize(warnings, "warning")}`;
}

function resolveCompileTone(status: string): "danger" | "success" | "warning" {
  switch (status) {
    case "ready":
      return "success";
    case "failed":
      return "danger";
    default:
      return "warning";
  }
}

export async function printApplicationInfo(
  logger: CliInfoLogger,
  appRoot: string,
  options: PrintApplicationInfoOptions = {},
): Promise<void> {
  const inspection = await inspectApplication(appRoot);

  if (options.json) {
    logger.log(JSON.stringify(buildApplicationInfoJson(inspection), null, 2));
    return;
  }

  logger.log(renderApplicationInfo(inspection));
}

export function renderApplicationInfo(inspection: ApplicationInspection): string {
  const compiledState = inspection.compiledState;
  const info = inspection.application;
  const theme = createCliTheme();
  const applicationRows: CliRow[] = [{ label: "App Root", value: info.appRoot }];
  const artifactRows: CliRow[] = [
    { label: "Workflow Build", value: info.workflowBuildDir },
    { label: "Output", value: info.outputDir },
  ];
  const instructionsRows: CliRow[] = [];

  if (compiledState !== null) {
    const rootAgent = compiledState.graph.root.agent;
    applicationRows.push(
      { label: "Agent Root", value: compiledState.project.agentRoot },
      { label: "Layout", value: compiledState.project.layout },
      {
        label: "Compile",
        tone: resolveCompileTone(compiledState.metadata.status),
        value: compiledState.metadata.status,
      },
      {
        label: "Diagnostics",
        tone:
          compiledState.metadata.discovery.summary.errors > 0
            ? "danger"
            : compiledState.metadata.discovery.summary.warnings > 0
              ? "warning"
              : "success",
        value: formatDiscoverySummary(
          compiledState.metadata.discovery.summary.errors,
          compiledState.metadata.discovery.summary.warnings,
        ),
      },
      {
        label: "Instructions",
        value:
          rootAgent.instructions.length === 0 ? "none" : formatInstructions(rootAgent.instructions),
      },
      { label: "Skills", value: pluralize(rootAgent.skills.length, "skill") },
      { label: "Tools", value: pluralize(rootAgent.tools.length, "tool") },
      {
        label: "Subagents",
        value: pluralize(compiledState.hostMetadata.subagents.length, "subagent"),
      },
      { label: "Schedules", value: pluralize((rootAgent.schedules ?? []).length, "schedule") },
    );
    artifactRows.unshift(
      { label: "Agent Entry", value: compiledState.paths.agentEntryPath },
      { label: "Discovery Manifest", value: compiledState.paths.discoveryManifestPath },
      { label: "Diagnostics", value: compiledState.paths.diagnosticsPath },
      { label: "Metadata", value: compiledState.paths.compileMetadataPath },
    );
    instructionsRows.push(
      rootAgent.instructions.length === 0
        ? { label: "Instructions", value: "No instructions prompt discovered." }
        : { label: "Instructions", value: formatInstructions(rootAgent.instructions) },
    );
  } else {
    applicationRows.push({ label: "Compile", tone: "warning", value: "unavailable" });
  }

  return [
    renderCliSection(theme, { rows: applicationRows, title: "Application" }),
    "",
    renderCliSection(theme, { rows: artifactRows, title: "Artifacts" }),
    ...(compiledState === null
      ? []
      : ["", renderCliSection(theme, { rows: instructionsRows, title: "Instructions" })]),
    "",
    renderCliSection(theme, {
      rows: [
        { label: "Workflow ID", value: info.workflowId },
        { label: "Source Dir", value: info.workflowSourceDir },
        {
          label: "Create",
          tone: "info",
          value: `POST ${inspection.messaging.createSessionRoutePath}`,
        },
        {
          label: "Messages",
          tone: "info",
          value: `POST ${inspection.messaging.sessionMessagesRoutePattern}`,
        },
        { label: "Stream", tone: "info", value: `GET ${inspection.messaging.streamRoutePattern}` },
      ],
      title: "Messaging",
    }),
  ].join("\n");
}

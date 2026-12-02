import { type ApplicationInspection, inspectApplication } from "#services/inspect-application.js";
import type {
  CompiledInstructionsDefinition,
  CompiledSubagentNode,
  CompiledToolDefinition,
} from "#compiler/manifest.js";
import type { JsonObject } from "#shared/json.js";
import { type CliRow, createCliTheme, renderCliSection } from "#cli/ui/output.js";

interface CliInfoLogger {
  error?(message: string): void;
  log(message: string): void;
}

export interface PrintApplicationInfoOptions {
  json?: boolean;
}

export interface ApplicationInfoJson {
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
    compiledManifest: string;
    discoveryManifest: string;
    diagnostics: string;
    moduleMap: string;
    metadata: string;
  } | null;
}

function formatInstructions(instructions: readonly CompiledInstructionsDefinition[]): string {
  return instructions
    .map((instructions) => `${instructions.logicalPath} (${instructions.role})`)
    .join(", ");
}

export function buildApplicationInfoJson(inspection: ApplicationInspection): ApplicationInfoJson {
  const { application: info, compiledState, compileFailure, messaging } = inspection;
  const project = compiledState?.project ?? compileFailure?.project;
  const paths = compiledState?.paths ?? compileFailure?.paths;
  const summary = compiledState?.metadata.discovery.summary ?? compileFailure?.summary;
  return {
    appRoot: info.appRoot,
    agentRoot: project?.agentRoot ?? null,
    layout: project?.layout ?? null,
    status: compiledState?.metadata.status ?? (compileFailure ? "failed" : "unavailable"),
    diagnostics: summary
      ? {
          errors: summary.errors,
          warnings: summary.warnings,
        }
      : null,
    model: compiledState?.manifest.config.model?.id ?? null,
    instructions:
      compiledState === null || compiledState.manifest.instructions.length === 0
        ? null
        : formatInstructions(compiledState.manifest.instructions),
    skills: (compiledState?.manifest.skills ?? []).map((skill) => skill.name),
    tools: (compiledState?.manifest.tools ?? []).map((tool) => tool.name),
    toolInputSchemas: {
      root: modelInputSchemas(compiledState?.manifest.tools ?? []),
      subagents: subagentModelInputSchemas(compiledState?.manifest.subagents ?? []),
    },
    subagents: (compiledState?.manifest.subagents ?? []).map((subagent) => subagent.name),
    schedules: (compiledState?.manifest.schedules ?? []).map((schedule) => schedule.name),
    channels: (compiledState?.manifest.channelRoutes.effective ?? []).map((channel) => ({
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
    artifacts: paths
      ? {
          compiledManifest: paths.compiledManifestPath,
          discoveryManifest: paths.discoveryManifestPath,
          diagnostics: paths.diagnosticsPath,
          moduleMap: paths.moduleMapPath,
          metadata: paths.compileMetadataPath,
        }
      : null,
  };
}

function modelInputSchemas(tools: readonly CompiledToolDefinition[]): Record<string, JsonObject> {
  return Object.fromEntries(
    tools.flatMap((tool) =>
      tool.modelInputSchema === undefined ? [] : [[tool.name, tool.modelInputSchema]],
    ),
  );
}

function subagentModelInputSchemas(
  subagents: readonly CompiledSubagentNode[],
): Record<string, Record<string, JsonObject>> {
  const subagentsByNodeId = new Map(subagents.map((subagent) => [subagent.nodeId, subagent]));
  const pathOf = (subagent: CompiledSubagentNode): string => {
    const parent = subagentsByNodeId.get(subagent.parentNodeId);
    return parent === undefined ? subagent.name : `${pathOf(parent)}/${subagent.name}`;
  };
  return Object.fromEntries(
    subagents.map((subagent) => [pathOf(subagent), modelInputSchemas(subagent.agent.tools)]),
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
    if (inspection.compileFailure !== undefined) {
      logger.error?.(inspection.compileFailure.message);
      process.exitCode = 1;
    }
    return;
  }

  logger.log(renderApplicationInfo(inspection));
  if (inspection.compileFailure !== undefined) {
    process.exitCode = 1;
  }
}

export function renderApplicationInfo(inspection: ApplicationInspection): string {
  const compiledState = inspection.compiledState;
  const compileFailure = inspection.compileFailure;
  const info = inspection.application;
  const theme = createCliTheme();
  const applicationRows: CliRow[] = [
    {
      label: "App Root",
      value: info.appRoot,
    },
  ];
  const artifactRows: CliRow[] = [
    {
      label: "Workflow Build",
      value: info.workflowBuildDir,
    },
    {
      label: "Output",
      value: info.outputDir,
    },
  ];
  const instructionsRows: CliRow[] = [];

  if (compiledState !== null) {
    applicationRows.push(
      {
        label: "Agent Root",
        value: compiledState.project.agentRoot,
      },
      {
        label: "Layout",
        value: compiledState.project.layout,
      },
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
          compiledState.manifest.instructions.length === 0
            ? "none"
            : formatInstructions(compiledState.manifest.instructions),
      },
      {
        label: "Skills",
        value: pluralize(compiledState.manifest.skills.length, "skill"),
      },
      {
        label: "Tools",
        value: pluralize(compiledState.manifest.tools.length, "tool"),
      },
      {
        label: "Subagents",
        value: pluralize(compiledState.manifest.subagents.length, "subagent"),
      },
      {
        label: "Schedules",
        value: pluralize(compiledState.manifest.schedules.length, "schedule"),
      },
    );
    artifactRows.unshift(
      {
        label: "Compiled Manifest",
        value: compiledState.paths.compiledManifestPath,
      },
      {
        label: "Discovery Manifest",
        value: compiledState.paths.discoveryManifestPath,
      },
      {
        label: "Diagnostics",
        value: compiledState.paths.diagnosticsPath,
      },
      {
        label: "Module Map",
        value: compiledState.paths.moduleMapPath,
      },
      {
        label: "Metadata",
        value: compiledState.paths.compileMetadataPath,
      },
    );
    instructionsRows.push(
      compiledState.manifest.instructions.length === 0
        ? {
            label: "Instructions",
            value: "No instructions prompt discovered.",
          }
        : {
            label: "Instructions",
            value: formatInstructions(compiledState.manifest.instructions),
          },
    );
  } else if (compileFailure !== undefined) {
    applicationRows.push(
      {
        label: "Agent Root",
        value: compileFailure.project.agentRoot,
      },
      {
        label: "Layout",
        value: compileFailure.project.layout,
      },
      {
        label: "Compile",
        tone: "danger",
        value: "failed",
      },
      {
        label: "Diagnostics",
        tone: "danger",
        value: formatDiscoverySummary(
          compileFailure.summary.errors,
          compileFailure.summary.warnings,
        ),
      },
      {
        label: "Error",
        tone: "danger",
        value: compileFailure.message,
      },
    );
    artifactRows.unshift(
      {
        label: "Discovery Manifest",
        value: compileFailure.paths.discoveryManifestPath,
      },
      {
        label: "Diagnostics",
        value: compileFailure.paths.diagnosticsPath,
      },
    );
  } else {
    applicationRows.push({
      label: "Compile",
      tone: "warning",
      value: "unavailable",
    });
  }

  return [
    renderCliSection(theme, {
      rows: applicationRows,
      title: "Application",
    }),
    "",
    renderCliSection(theme, {
      rows: artifactRows,
      title: "Artifacts",
    }),
    ...(compiledState === null
      ? []
      : [
          "",
          renderCliSection(theme, {
            rows: instructionsRows,
            title: "Instructions",
          }),
        ]),
    "",
    renderCliSection(theme, {
      rows: [
        {
          label: "Workflow ID",
          value: info.workflowId,
        },
        {
          label: "Source Dir",
          value: info.workflowSourceDir,
        },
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
        {
          label: "Stream",
          tone: "info",
          value: `GET ${inspection.messaging.streamRoutePattern}`,
        },
      ],
      title: "Messaging",
    }),
  ].join("\n");
}

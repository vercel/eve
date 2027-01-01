import { type CliRow, createCliTheme, renderCliSection } from "#cli/ui/output.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { instructionEntriesOf, type RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import { configuredModelIdOf } from "#models/options.js";
import { resolveSchedulesFromConfig } from "#schedules/runtime/resolve-schedule.js";
import { type ApplicationInspection, inspectApplication } from "#services/inspect-application.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { HostNodeMetadata, HostSubagentMetadata } from "#shared/host-metadata.js";
import type { JsonObject } from "#shared/json.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { isDisabledToolSentinel } from "#tools/definition.js";
import { isWebSearchToolDefinition } from "#tools/provided/web-search.js";
import {
  serializeModelInputSchema,
  toInputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";

interface CliInfoLogger {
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
    agentEntry: string;
    discoveryManifest: string;
    diagnostics: string;
    metadata: string;
  } | null;
}

function summarizeInstructions(
  config: RuntimeAgentDefinition | undefined,
  rootMeta?: HostNodeMetadata,
): string | null {
  if (config?.instructions === undefined) return null;
  const bindings = Object.values(rootMeta?.bindings ?? {});
  const entries = instructionEntriesOf(config.instructions).flatMap(([key, entry], idx) => {
    if (isDynamicSentinel(entry)) return [];
    const fallback =
      key === undefined
        ? Array.isArray(config.instructions)
          ? `instructions/${idx}.md`
          : "instructions.md"
        : key === "instructions"
          ? "instructions.md"
          : `instructions/${key}.ts`;
    const prefix =
      key === undefined || key === "instructions" ? "instructions." : `instructions/${key}.`;
    const path =
      bindings.find(
        (b) =>
          b.logicalPath === fallback ||
          b.logicalPath.startsWith(prefix) ||
          (key !== undefined && b.logicalPath === `instructions/${key}`),
      )?.logicalPath ?? fallback;
    const role =
      typeof entry === "object" && entry !== null && "role" in entry && entry.role === "user"
        ? "user"
        : "system";
    return [`${path} (${role})`];
  });
  return entries.length === 0 ? null : entries.join(", ");
}

function staticToolNames(config: RuntimeAgentDefinition | undefined): string[] {
  if (config === undefined) return [];
  const flat = flattenAgentConfigExtensions(config);
  const disabled = new Set(flat.disabledTools ?? []);
  return Object.entries(flat.tools ?? {}).flatMap(([name, entry]) =>
    disabled.has(name) ||
    isDynamicSentinel(entry) ||
    isDisabledToolSentinel(entry) ||
    typeof entry !== "object" ||
    entry === null
      ? []
      : [name],
  );
}

function modelInputSchemas(config: RuntimeAgentDefinition | undefined): Record<string, JsonObject> {
  if (config === undefined) return {};
  const flat = flattenAgentConfigExtensions(config);
  const disabled = new Set(flat.disabledTools ?? []);
  const out: Record<string, JsonObject> = {};
  for (const [name, entry] of Object.entries(flat.tools ?? {})) {
    if (
      disabled.has(name) ||
      isDynamicSentinel(entry) ||
      isDisabledToolSentinel(entry) ||
      isWebSearchToolDefinition(entry) ||
      typeof entry !== "object" ||
      entry === null
    )
      continue;
    const raw = (entry as { readonly inputSchema?: unknown }).inputSchema;
    const schema = serializeModelInputSchema(
      toInputSchema((raw ?? null) as never) ?? UNSPECIFIED_INPUT_SCHEMA,
    );
    out[name] = schema;
  }
  return out;
}

function findSubagentConfig(
  root: RuntimeAgentDefinition,
  path: readonly string[],
): RuntimeAgentDefinition | undefined {
  let current = flattenAgentConfigExtensions(root);
  for (const segment of path) {
    const next = current.subagents?.[segment];
    if (next === undefined || isDynamicSentinel(next) || isRemoteAgentDefinition(next)) {
      return undefined;
    }
    current = flattenAgentConfigExtensions(next);
  }
  return current;
}

function subagentModelInputSchemas(
  rootConfig: RuntimeAgentDefinition,
  subagents: readonly HostSubagentMetadata[],
): Record<string, Record<string, JsonObject>> {
  const byNodeId = new Map(subagents.map((s) => [s.nodeId, s]));
  const segmentsOf = (sub: HostSubagentMetadata): string[] => {
    const parent = byNodeId.get(sub.parentNodeId);
    return parent === undefined ? [sub.name] : [...segmentsOf(parent), sub.name];
  };
  return Object.fromEntries(
    subagents.map((sub) => {
      const segs = segmentsOf(sub);
      return [segs.join("/"), modelInputSchemas(findSubagentConfig(rootConfig, segs))];
    }),
  );
}

export function buildApplicationInfoJson(inspection: ApplicationInspection): ApplicationInfoJson {
  const { application: info, compiledState, messaging } = inspection;
  const rootConfig =
    compiledState !== null ? flattenAgentConfigExtensions(compiledState.agentConfig) : undefined;
  const rootMeta = compiledState?.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  const modelId = configuredModelIdOf(rootConfig?.model) ?? null;
  const skills = Object.entries(rootConfig?.skills ?? {}).flatMap(([key, entry]) => {
    if (isDynamicSentinel(entry) || typeof entry !== "object" || entry === null) return [];
    const name = (entry as { readonly name?: unknown }).name;
    return [typeof name === "string" ? name : key];
  });
  const tools = staticToolNames(rootConfig);
  const schedules = resolveSchedulesFromConfig(
    rootConfig?.schedules,
    rootConfig?.name ?? "agent",
  ).map((s) => s.name);

  return {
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
    model: modelId,
    instructions: summarizeInstructions(rootConfig, rootMeta),
    skills,
    tools,
    toolInputSchemas: {
      root: modelInputSchemas(rootConfig),
      subagents:
        compiledState === null
          ? {}
          : subagentModelInputSchemas(
              compiledState.agentConfig,
              compiledState.hostMetadata.subagents,
            ),
    },
    subagents: (compiledState?.hostMetadata.subagents ?? []).map((subagent) => subagent.name),
    schedules,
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
    const json = buildApplicationInfoJson(inspection);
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
        value: json.instructions ?? "none",
      },
      { label: "Skills", value: pluralize(json.skills.length, "skill") },
      { label: "Tools", value: pluralize(json.tools.length, "tool") },
      {
        label: "Subagents",
        value: pluralize(compiledState.hostMetadata.subagents.length, "subagent"),
      },
      { label: "Schedules", value: pluralize(json.schedules.length, "schedule") },
    );
    artifactRows.unshift(
      { label: "Agent Entry", value: compiledState.paths.agentEntryPath },
      { label: "Discovery Manifest", value: compiledState.paths.discoveryManifestPath },
      { label: "Diagnostics", value: compiledState.paths.diagnosticsPath },
      { label: "Metadata", value: compiledState.paths.compileMetadataPath },
    );
    instructionsRows.push(
      json.instructions === null
        ? { label: "Instructions", value: "No instructions prompt discovered." }
        : { label: "Instructions", value: json.instructions },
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

import type { AgentInfoResult, AgentInfoSource } from "#client/agent-info-schema.js";
import type { AgentSourceOwner, CompiledModuleBinding } from "#compiler/source-graph.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { instructionEntriesOf, type RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import type { AgentInfoData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import {
  type GatewayCredentialPresence,
  resolveModelEndpointStatus,
} from "#internal/resolve-model-endpoint-status.js";
import { configuredModelIdOf } from "#models/options.js";
import type { ChatGptAuthState } from "#models/openai/chatgpt/token-broker.js";
import { isDynamicModelDefinition } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { HostBuildMetadata, HostNodeMetadata } from "#shared/host-metadata.js";
import type { JsonObject } from "#shared/json.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import {
  serializeInputSchema,
  serializeOutputSchema,
  toInputSchema,
  toOutputSchema,
} from "#tools/schema.js";
import { isDisabledToolSentinel } from "#tools/definition.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import { isWebSearchToolDefinition } from "#tools/provided/web-search.js";

export type AgentInfoResponse = AgentInfoResult;

function toChatGptEndpoint(state: ChatGptAuthState | undefined) {
  if (state === undefined) return undefined;
  const endpoint = { state: state.kind };
  if (state.kind === "ready" && state.accountLabel !== undefined) {
    return { ...endpoint, accountLabel: state.accountLabel };
  }
  return endpoint;
}

function defaultModuleSource(
  node: HostNodeMetadata,
  logicalPath: string,
  fallbackId: string,
): AgentInfoSource {
  const match = Object.entries(node.bindings).find(([, b]) => b.logicalPath === logicalPath);
  if (match !== undefined) {
    const [sourceId, binding] = match;
    return sourceProjection(
      { exportName: "default", logicalPath, sourceId, sourceKind: "module" },
      binding.owner,
      binding,
    );
  }
  return sourceProjection(
    { exportName: "default", logicalPath, sourceId: fallbackId, sourceKind: "module" },
    { kind: "application" },
    {
      backing: {
        externalDependencies: [],
        kind: "filesystem",
        sourcePath: `${node.agentRoot}/${logicalPath}`,
      },
      logicalPath,
      owner: { kind: "application" },
      usage: { compile: true, runtimeEntry: true },
    },
  );
}

function configForSubagent(
  root: RuntimeAgentDefinition,
  name: string,
): RuntimeAgentDefinition | undefined {
  const entry = flattenAgentConfigExtensions(root).subagents?.[name];
  if (entry === undefined || isDynamicSentinel(entry) || isRemoteAgentDefinition(entry)) {
    return undefined;
  }
  return flattenAgentConfigExtensions(entry);
}

export function buildAgentInfoResponse(
  data: AgentInfoData,
  input: {
    readonly mode: "development" | "production";
    readonly gatewayCredentials: GatewayCredentialPresence;
    readonly chatgptAuth?: ChatGptAuthState;
  },
): AgentInfoResponse {
  const { hostMetadata, schedules } = data;
  const rootConfig = flattenAgentConfigExtensions(data.agentConfig);
  const rootMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const agentName = rootConfig.name ?? hostMetadata.agentName;
  const configEntry = Object.entries(rootMeta.bindings).find(
    ([, b]) => b.logicalPath === "agent.ts" || b.logicalPath === "agent.js",
  );
  const configSource: AgentInfoSource =
    configEntry !== undefined
      ? sourceProjection(
          {
            exportName: "default",
            logicalPath: configEntry[1].logicalPath,
            sourceId: configEntry[0],
            sourceKind: "module",
          },
          configEntry[1].owner,
          configEntry[1],
        )
      : {
          binding: {
            backing: {
              externalDependencies: [],
              kind: "filesystem",
              sourcePath: `${rootMeta.agentRoot}/agent.ts`,
            },
            logicalPath: "agent.ts",
            owner: { kind: "application" },
          },
          exportName: "default",
          logicalPath: "agent.ts",
          owner: { kind: "application" },
          sourceId: "agent.ts",
          sourceKind: "module",
        };
  const composition = collectCompositionDiagnostics(hostMetadata);
  const remoteAgents = collectRemoteAgents(hostMetadata);
  const isDynamicModel = isDynamicModelDefinition(rootConfig.model);
  const canClassifyModel =
    rootConfig.model !== undefined && typeof rootConfig.model !== "function" && !isDynamicModel;
  const routing = isDynamicModel
    ? undefined
    : (rootMeta.modelRouting ??
      (canClassifyModel
        ? classifyModelRouting(rootConfig.model as never, rootConfig.modelOptions?.providerOptions)
        : undefined));
  const modelId = configuredModelIdOf(rootConfig.model) ?? "unknown";

  const connections = Object.entries(rootConfig.connections ?? {}).flatMap(
    ([connectionName, entry]) => {
      const resolved = resolveConnectionValue(
        {
          connectionName,
          exportName: "default",
          logicalPath: `connections/${connectionName}.ts`,
          sourceId: `inline:${agentName}:connection:${connectionName}`,
          sourceKind: "module",
        },
        entry,
        { kind: "application" },
      );
      if (resolved.kind !== "connection") return [];
      const c = resolved.definition;
      return [
        {
          ...defaultModuleSource(rootMeta, c.logicalPath, c.sourceId),
          connectionName: c.connectionName,
          description: c.description,
          hasApproval: false,
          hasAuthorization: c.vercelConnect !== undefined,
          hasHeaders: false,
          protocol: c.protocol,
          url: c.url,
        },
      ];
    },
  );

  const staticInstructions: AgentInfoResponse["instructions"]["static"][number][] = [];
  const dynamicInstructions: AgentInfoResponse["instructions"]["dynamic"][number][] = [];
  for (const [idx, [key, entry]] of instructionEntriesOf(rootConfig.instructions).entries()) {
    const prefix =
      key === undefined || key === "instructions" ? "instructions." : `instructions/${key}.`;
    const matchedEntry = Object.entries(rootMeta.bindings).find(
      ([, binding]) =>
        binding.logicalPath.startsWith(prefix) ||
        (key !== undefined && binding.logicalPath === `instructions/${key}`),
    );
    const defaultStaticPath =
      key === undefined
        ? Array.isArray(rootConfig.instructions)
          ? `instructions/${idx}.md`
          : "instructions.md"
        : key === "instructions"
          ? "instructions.md"
          : `instructions/${key}.md`;
    const defaultDynamicPath =
      key === undefined || key === "instructions" ? "instructions.ts" : `instructions/${key}.ts`;
    if (isDynamicSentinel(entry)) {
      dynamicInstructions.push({
        ...defaultModuleSource(
          rootMeta,
          matchedEntry?.[1].logicalPath ?? defaultDynamicPath,
          matchedEntry?.[0] ?? `instructions:${key ?? idx}`,
        ),
        slug: key ?? String(idx),
      });
    } else {
      const content =
        typeof entry === "string"
          ? entry
          : typeof entry === "object" && entry !== null && "content" in entry
            ? (entry as { readonly content: string }).content
            : undefined;
      if (content === undefined) continue;
      const role =
        typeof entry === "object" && entry !== null && "role" in entry && entry.role === "user"
          ? ("user" as const)
          : ("system" as const);
      staticInstructions.push({
        logicalPath: matchedEntry?.[1].logicalPath ?? defaultStaticPath,
        owner: matchedEntry?.[1].owner ?? { kind: "application" },
        sourceId: matchedEntry?.[0] ?? `instructions:${key ?? idx}`,
        sourceKind: "markdown",
        content,
        name: key ?? `instructions-${idx}`,
        role,
      });
    }
  }

  const staticTools: AgentInfoResponse["tools"]["static"][number][] = [];
  const dynamicTools: AgentInfoResponse["tools"]["dynamic"][number][] = [];
  for (const [name, entry] of Object.entries(rootConfig.tools ?? {})) {
    const src = defaultModuleSource(rootMeta, `tools/${name}.ts`, `tool:${name}`);
    if (isDynamicSentinel(entry)) {
      dynamicTools.push({ ...src, slug: name });
      continue;
    }
    if (typeof entry !== "object" || entry === null || isDisabledToolSentinel(entry)) continue;
    const rec = entry as {
      readonly approval?: unknown;
      readonly description?: string;
      readonly execute?: unknown;
      readonly inputSchema?: unknown;
      readonly outputSchema?: unknown;
      readonly toModelOutput?: unknown;
    };
    const serializedOutput = serializeOutputSchema(toOutputSchema(rec.outputSchema as never));
    staticTools.push({
      ...src,
      description: rec.description ?? "",
      hasAuth: false,
      hasExecute: typeof rec.execute === "function" || isWorkflowToolDefinition(rec),
      hasModelOutputProjection: typeof rec.toModelOutput === "function",
      hasOutputSchema: serializedOutput !== undefined,
      inputSchema: serializeInputSchema(toInputSchema((rec.inputSchema ?? null) as never)) ?? null,
      name,
      outputSchema: serializedOutput,
      requiresApproval: rec.approval !== undefined,
    });
  }

  const staticSkills: AgentInfoResponse["skills"]["static"][number][] = [];
  const dynamicSkills: AgentInfoResponse["skills"]["dynamic"][number][] = [];
  for (const [key, entry] of Object.entries(rootConfig.skills ?? {})) {
    if (isDynamicSentinel(entry)) {
      dynamicSkills.push({
        ...defaultModuleSource(rootMeta, `skills/${key}.ts`, `skill:${key}`),
        slug: key,
      });
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as {
      readonly content?: string;
      readonly description?: string;
      readonly license?: string;
      readonly metadata?: Readonly<Record<string, string>>;
      readonly name?: string;
    };
    const name = key;
    staticSkills.push({
      logicalPath: `skills/${name}.md`,
      owner: { kind: "application" },
      sourceId: `skill:${name}`,
      sourceKind: "markdown",
      description: rec.description ?? "",
      license: rec.license,
      markdown: rec.content ?? "",
      metadata: rec.metadata,
      name,
    });
  }

  return {
    agent: {
      agentRoot: rootMeta.agentRoot,
      appRoot: rootMeta.appRoot,
      config: { ...configSource, binding: configSource.binding! },
      description: rootConfig.description,
      model:
        !isDynamicModel && routing !== undefined
          ? {
              contextWindowTokens: rootConfig.modelContextWindowTokens ?? 128_000,
              endpoint: resolveModelEndpointStatus(
                routing,
                input.gatewayCredentials,
                toChatGptEndpoint(input.chatgptAuth),
              ),
              id: modelId,
              providerOptions: projectProviderOptionsForInfo(
                rootConfig.modelOptions?.providerOptions as Record<string, JsonObject> | undefined,
              ),
              reasoning: rootConfig.reasoning,
              routing,
            }
          : {
              reasoning: rootConfig.reasoning,
              routing: {
                kind: "dynamic",
                resolver: { ...configSource, slug: "model" },
              },
            },
      name: agentName,
      nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    },
    capabilities: { devRoutes: input.mode === "development" },
    channels: {
      routes: rootMeta.channelRoutes.effective.map((route) => ({
        ...toSource(rootMeta, route, false),
        adapterKind: route.adapterKind,
        method: route.method,
        name: route.name,
        urlPath: route.urlPath,
      })),
      shadowed: [...rootMeta.channelRoutes.shadowed],
    },
    composition,
    connections,
    diagnostics: {
      discoveryErrors: hostMetadata.diagnosticsSummary.errors,
      discoveryWarnings: hostMetadata.diagnosticsSummary.warnings,
    },
    hooks: Object.entries(
      (rootConfig.hooks as Record<string, Record<string, unknown>> | undefined) ?? {},
    ).map(([slug, hook]) => ({
      ...defaultModuleSource(rootMeta, `hooks/${slug}.ts`, `hook:${slug}`),
      eventNames: Object.keys(hook ?? {}),
      slug,
    })),
    instructions: {
      dynamic: dynamicInstructions,
      static: staticInstructions,
    },
    kernelEffects: [
      ...(rootConfig.tool !== false
        ? [
            {
              action: "subagent-call" as const,
              audience: ["root-session" as const],
              kind: "dispatch" as const,
              sourceId: "eve:root-defaults:tools/agent.ts",
            },
          ]
        : []),
      ...Object.entries(rootConfig.tools ?? {}).flatMap(([name, entry]) =>
        isWebSearchToolDefinition(entry)
          ? [
              {
                audience: [] as "root-session"[],
                kind: "provider-tool" as const,
                sourceId: `tools/${name}.ts`,
              },
            ]
          : [],
      ),
    ],
    kind: "eve-agent-info",
    memories: Object.entries(
      (rootConfig.memory as Record<string, { readonly description?: string }> | undefined) ?? {},
    ).map(([slot, mem]) => ({
      ...defaultModuleSource(rootMeta, `memory/${slot}.ts`, `memory:${slot}`),
      description: mem?.description ?? "",
      slot,
    })),
    mode: input.mode,
    remoteAgents: {
      entries: remoteAgents,
      total: remoteAgents.length,
    },
    sandbox: {
      ...defaultModuleSource(rootMeta, "sandbox.ts", "sandbox"),
      provider: rootMeta.sandboxProviderName ?? "default",
      revisionHash: rootMeta.sandboxRevisionHash ?? "static",
    },
    schedules: schedules.map((schedule) => ({
      ...(schedule.sourceKind === "module" && rootMeta.bindings[schedule.sourceId] === undefined
        ? defaultModuleSource(rootMeta, schedule.logicalPath, schedule.sourceId)
        : toSource(rootMeta, { ...schedule, owner: { kind: "application" } }, false)),
      cron: schedule.cron,
      ...(schedule.timezone !== undefined && { timezone: schedule.timezone }),
      hasRun: schedule.hasRun,
      markdown: schedule.markdown,
      name: schedule.name,
    })),
    skills: {
      dynamic: dynamicSkills,
      static: staticSkills,
    },
    subagents: {
      local: hostMetadata.subagents.map((subagent) => {
        const subMeta = hostMetadata.nodes[subagent.nodeId]!;
        const subCfg = configForSubagent(rootConfig, subagent.name);
        return {
          ...toSource(rootMeta, subagent, false),
          description: subagent.description,
          entryPath: subagent.entryPath,
          name: subagent.name,
          nodeId: subagent.nodeId,
          parentNodeId: subagent.parentNodeId,
          rootPath: subagent.rootPath,
          summary: {
            channels: subMeta?.channelRoutes.effective.length ?? 0,
            connections: Object.keys(subCfg?.connections ?? {}).length,
            hooks: Object.keys((subCfg?.hooks as Record<string, unknown>) ?? {}).length,
            instructions: Array.isArray(subCfg?.instructions)
              ? subCfg.instructions.length
              : subCfg?.instructions !== undefined
                ? 1
                : 0,
            memories: Object.keys((subCfg?.memory as Record<string, unknown>) ?? {}).length,
            schedules: Object.keys(subCfg?.schedules ?? {}).length,
            skills: Object.keys(subCfg?.skills ?? {}).length,
            tools: Object.keys(subCfg?.tools ?? {}).length,
          },
        };
      }),
      total: hostMetadata.subagents.length,
    },
    tools: {
      dynamic: dynamicTools,
      static: staticTools,
    },
    version: 5,
    workspace: {
      resourceRoot: rootMeta.workspaceResourceRoot,
      rootEntries: [...rootMeta.workspaceResourceRoot.rootEntries],
    },
  };
}

function projectProviderOptionsForInfo(
  providerOptions: Record<string, JsonObject> | undefined,
): Record<string, JsonObject> | undefined {
  if (providerOptions?.gateway?.serviceTier !== "priority") return undefined;
  return { gateway: { serviceTier: "priority" } };
}

function toSource(
  node: HostNodeMetadata,
  source: {
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly owner?: AgentSourceOwner;
    readonly sourceId: string;
    readonly sourceKind: string;
  },
  requireBinding = true,
): AgentInfoSource {
  const binding = node.bindings[source.sourceId];
  if (requireBinding && binding === undefined) {
    throw new Error(`Compiled source "${source.sourceId}" has no binding.`);
  }
  const owner = binding?.owner ?? source.owner ?? { kind: "application" as const };
  return sourceProjection(source, owner, binding);
}

function sourceProjection(
  source: {
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly sourceId: string;
    readonly sourceKind: string;
  },
  owner: AgentSourceOwner,
  binding?: CompiledModuleBinding,
): AgentInfoSource {
  const sourceKind =
    source.sourceKind === "markdown" ||
    source.sourceKind === "module" ||
    source.sourceKind === "skill-package"
      ? source.sourceKind
      : "module";
  return {
    ...(binding !== undefined && {
      binding: { backing: binding.backing, logicalPath: binding.logicalPath, owner: binding.owner },
    }),
    ...(source.exportName !== undefined && { exportName: source.exportName }),
    logicalPath: source.logicalPath,
    owner,
    sourceId: source.sourceId,
    sourceKind,
  };
}

function collectRemoteAgents(hostMetadata: HostBuildMetadata) {
  return Object.values(hostMetadata.nodes).flatMap((node) =>
    node.remoteAgents.map((remote) => ({
      ...sourceProjection(remote, remote.owner, remote.binding),
      description: remote.description,
      name: remote.name,
      nodeId: remote.nodeId,
      parentNodeId: remote.parentNodeId,
      url: remote.url,
    })),
  );
}

function collectCompositionDiagnostics(hostMetadata: HostBuildMetadata) {
  const entries = Object.values(hostMetadata.nodes).flatMap(
    (node) => node.sourceComposition.entries,
  );
  const projected = entries.map((entry) => {
    const diagnostic = {
      kind: entry.kind,
      logicalPath: entry.source.logicalPath,
      owner: entry.source.owner,
      sourceId: entry.source.sourceId,
    };
    if (entry.kind === "shadowed") {
      return { ...diagnostic, winnerSourceId: entry.winnerSourceId };
    }
    return diagnostic;
  });
  return {
    disabled: projected.filter((entry) => entry.kind === "disabled"),
    shadowed: projected.filter((entry) => entry.kind === "shadowed"),
  };
}

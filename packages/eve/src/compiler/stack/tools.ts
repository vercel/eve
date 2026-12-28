import { randomUUID } from "node:crypto";

import { assertNotConnectionOwned } from "#shared/connection-ownership.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { registerCodeWorkflow } from "#hosts/local/code-workflows.js";
import { normalizeLegacyZodInputSchema } from "#internal/authored-definition/schema-backed.js";
import {
  createToolExecuteWithAuth,
  createToolPrewarmWithAuth,
  readToolPrewarm,
} from "#execution/tool-auth.js";
import { programFields } from "#execution/code-mode/harness.js";
import { liveRegistrationFields, registrationOf } from "#execution/core/tool-registration.js";
import { startsTasks } from "#harness/execute-tool.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import {
  createPreparedWorkflowToolHarnessDefinition,
  createWorkflowToolHarnessDefinition,
} from "#execution/tools/workflow/harness-definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { registerDynamicDefinitionSource } from "#internal/authored-definition/source-identity.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { ResolvedDynamicDefinition } from "#compiler/types.js";
import { assertNoOwnTaskIdInput } from "#internal/authored-guards.js";
import { TOOL_SLUG_PATTERN, TOOL_SLUG_RULE } from "#shared/grammar.js";
import { STATIC_ONLY_TOOL } from "#shared/dynamic-sentinel.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, parseJsonValue, type JsonObject } from "#shared/json.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { readToolBehavior } from "#tools/behavior.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import type { InternalToolDefinition, ToolDefinition } from "#tools/definition.js";
import { isBrandedToolEntry, type DynamicToolEntry } from "#tools/dynamic.js";
import { isFrameworkTool, isInteractionOnly } from "#tools/provided/framework-tool.js";
import {
  isWebSearchToolDefinition,
  type WebSearchFallbackProvider,
  type WebSearchProvider,
  type WebSearchProviderOptions,
} from "#shared/web-search.js";
import { validateWebSearchSelectionWithOptions } from "#shared/web-search-exa.js";
import {
  serializeInputSchema,
  serializeOutputSchema,
  toInputSchema,
  toOutputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
  type ToolSchemaSource,
} from "#tools/schema.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";
import type { WorkflowToolEntryPoint } from "#execution/core/tool-registration.js";
import {
  createWorkflowProgramExecuteInput,
  readWorkflowProgramOptions,
  type WorkflowProgramOptions,
} from "#tools/workflow-program-input.js";
import {
  authoredEvaluate,
  dynamicLayer,
  entryVersions,
  mergeToolEntries,
  sessionConnectionNames,
  slotsOf,
  type InternalContext,
} from "#definitions/cached-slot.js";
import { canonicalJson, digestCanonicalList } from "#definitions/memo-version.js";
import { webSearchHarnessToolDefinition } from "#definitions/harness/context.js";
import type { HarnessLayer, HarnessStack, ToolEntry } from "#definitions/harness/stack.js";
import type { HarnessToolMap } from "#harness/types.js";
import { namedEntries, type EntryKind } from "#definitions/named.js";

export interface DynamicToolNodeInfo {
  readonly allowSelfAgent?: boolean;
  readonly nodeId?: string;
  readonly reservedWorkflowNames?: ReadonlySet<string>;
  readonly staticToolNames?: ReadonlySet<string>;
}

export function lowerSelfAgentFrameworkTool(
  toolName: string,
  entry: unknown,
  nodeId: string,
  options?: { readonly deferSelfAgent?: boolean; readonly logicalPath?: string },
): HarnessToolDefinition | undefined {
  if (!isObject(entry)) return undefined;
  const behavior = readToolBehavior(entry);
  if (behavior?.handling?.kind !== "dispatch" || behavior.handling.action !== "self-agent") {
    return undefined;
  }
  const approval = Reflect.get(entry, "approval") as ToolDefinition["approval"] | undefined;
  const description = Reflect.get(entry, "description");
  const deferred = Reflect.get(entry, "deferred") as boolean | undefined;
  const inputSchema = Reflect.get(entry, "inputSchema") as ToolSchemaSource | undefined;
  const label = Reflect.get(entry, "label") as HarnessToolDefinition["label"] | undefined;
  const outputSchema = Reflect.get(entry, "outputSchema") as ToolSchemaSource | undefined;
  const toModelOutput = Reflect.get(entry, "toModelOutput") as
    | ToolDefinition["toModelOutput"]
    | undefined;
  return {
    ...createPreparedWorkflowToolHarnessDefinition({
      behavior: {
        availability: behavior.availability,
        handling: {
          kind: "dispatch",
          target: {
            kind: "self-agent-call",
            nodeId: nodeId.startsWith("inline:") ? ROOT_RUNTIME_AGENT_NODE_ID : nodeId,
            subagentName: AGENT_TOOL_NAME,
          },
        },
      },
      deferred: deferred ?? (options?.deferSelfAgent === true || undefined),
      description: typeof description === "string" ? description : `Self-agent tool ${toolName}.`,
      inputSchema: serializeInputSchema(inputSchema) ?? null,
      kind: "authored-tool",
      logicalPath: options?.logicalPath ?? `tools/${toolName}.ts`,
      name: toolName,
      outputSchema: outputSchema !== undefined ? serializeOutputSchema(outputSchema) : undefined,
      owner: { feature: "eve:defaults", kind: "framework" },
      rootOnly: true,
      sourceId: `framework:tools/${toolName}.ts`,
      ...(toModelOutput !== undefined && { toModelOutput }),
    }),
    ...(approval !== undefined && { approval }),
    availableInSubagents: false,
    ...(label !== undefined && { label }),
  };
}

export function staticToolsLayerFor(tools?: HarnessToolMap): HarnessLayer {
  if (tools === undefined || tools.size === 0) {
    return {
      id: "eve.tools",
      label: "the agent's tools",
    };
  }
  const added = toolEntries([...tools.values()], "eve.tools");
  return {
    id: "eve.tools",
    label: "the agent's tools",
    resolveTools: async (_run, below) => {
      const lower = await below();
      return { ...lower, entries: mergeToolEntries(lower.entries, added) };
    },
    staticTools: added,
  };
}

export const staticToolsLayer: HarnessLayer = staticToolsLayerFor();

export function withCompiledStaticTools(stack: HarnessStack, tools: HarnessToolMap): HarnessStack {
  if (tools.size === 0) return stack;
  const added = toolEntries([...tools.values()], "eve.tools");
  if (added.size === 0) return stack;
  return {
    ...stack,
    layers: stack.layers.map((layer): HarnessLayer =>
      layer.id === "eve.tools"
        ? {
            ...layer,
            resolveTools: async (_run, below) => {
              const lower = await below();
              return { ...lower, entries: mergeToolEntries(lower.entries, added) };
            },
            staticTools: added,
          }
        : layer,
    ),
  };
}

export function toolLayerFor(
  resolver: ResolvedDynamicDefinition<"tool">,
  node?: DynamicToolNodeInfo,
): HarnessLayer {
  return toolsLayer(resolver, authoredEvaluate(resolver.evaluate), node);
}

export function toolsLayer(
  source: ToolSource,
  evaluate: (ctx: InternalContext) => unknown,
  node?: DynamicToolNodeInfo,
): HarnessLayer {
  const id = `tool:${source.extensionNamespace ?? ""}:${source.slug}`;
  return {
    ...dynamicLayer({ id, label: source.logicalPath }, (evaluation) => evaluate(evaluation), {
      finalize: (raw, ctx) => contributeTools(source, raw, ctx, node),
      tools: (lower, kept, run) => {
        const declarations = Array.isArray(kept?.value) ? kept.value : [];
        const versionOf = entryVersions(run.container, id);
        const built = (kept?.live as readonly HarnessToolDefinition[] | undefined) ?? [];
        const added =
          built.length === 0 && run.where.metadataOnly === true && declarations.length > 0
            ? new Map(
                declarations.map((decl): [string, ToolEntry] => {
                  const info = decl as {
                    readonly availableInSubagents?: boolean;
                    readonly deferred?: boolean;
                    readonly description?: string;
                    readonly endsTurn?: boolean;
                    readonly fallback?: WebSearchFallbackProvider;
                    readonly frameworkTool?: boolean;
                    readonly interactionOnly?: boolean;
                    readonly name: string;
                    readonly provider?: WebSearchProvider;
                    readonly providerOptions?: WebSearchProviderOptions;
                    readonly rootOnly?: boolean;
                    readonly startsTasks?: boolean;
                    readonly workflowProgram?: WorkflowProgramOptions;
                  };
                  return [
                    info.name,
                    {
                      definition:
                        info.provider !== undefined
                          ? webSearchHarnessToolDefinition(
                              info.name,
                              {
                                ...(info.fallback !== undefined && { fallback: info.fallback }),
                                provider: info.provider,
                                ...(info.providerOptions !== undefined && {
                                  providerOptions: info.providerOptions,
                                }),
                              },
                              { version: versionOf(decl) },
                            )
                          : {
                              ...(info.availableInSubagents === false && {
                                availableInSubagents: false,
                              }),
                              ...(info.deferred === true && { deferred: true }),
                              description: info.description ?? "",
                              ...(info.endsTurn === true && { endsTurn: true }),
                              ...(info.frameworkTool === true && { frameworkTool: true }),
                              ...(info.interactionOnly === true && { interactionOnly: true }),
                              inputSchema: UNSPECIFIED_INPUT_SCHEMA,
                              name: info.name,
                              ...(info.rootOnly === true && { rootOnly: true }),
                              ...(info.startsTasks === true && { startsTasks: true }),
                              version: versionOf(decl),
                              ...(info.workflowProgram !== undefined && {
                                workflowProgram: info.workflowProgram,
                              }),
                            },
                      source: id,
                    },
                  ];
                }),
              )
            : new Map(
                built.map((definition, index): [string, ToolEntry] => [
                  definition.name,
                  {
                    definition: { ...definition, version: versionOf(declarations[index] ?? null) },
                    source: id,
                  },
                ]),
              );
        return { ...lower, entries: mergeToolEntries(lower.entries, added) };
      },
    }),
  };
}

export function dynamicToolNames(ctx: Pick<ContextReader, "get">): readonly string[] {
  return slotsOf(ctx, "tool").flatMap(({ slot }) =>
    Array.isArray(slot.value) ? slot.value.map((tool) => (tool as { name: string }).name) : [],
  );
}

export function toolEntries(
  definitions: readonly HarnessToolDefinition[],
  source?: string,
): Map<string, ToolEntry> {
  return new Map(
    definitions.map((definition) => [
      definition.name,
      source === undefined ? { definition } : { definition, source },
    ]),
  );
}

export interface ToolSource {
  readonly extensionNamespace?: string;
  readonly logicalPath: string;
  readonly slug: string;
}

const MAX_CACHED_KEYS_PER_DEFINITION = 16;

interface CachedBuiltTool {
  readonly canonicalDecl: string;
  readonly declaration: JsonObject;
  readonly slotDigest: string;
  readonly slotValue: readonly JsonObject[];
  readonly tool: HarnessToolDefinition;
}

const builtToolCache = new WeakMap<object, Map<string, CachedBuiltTool>>();

function cachedBuiltTool(
  source: ToolSource,
  name: string,
  entry: DynamicToolEntry,
  nodeId: string,
): CachedBuiltTool {
  const key = `${source.logicalPath}\0${name}\0${nodeId}`;
  let byKey = builtToolCache.get(entry);
  const hit = byKey?.get(key);
  if (hit !== undefined) return hit;
  const tool = liveTool(source, name, entry, nodeId);
  const decl = parseJsonValue(declaration(tool)) as JsonObject;
  const canonicalDecl = canonicalJson(decl);
  const slotValue = [decl] as const;
  const built: CachedBuiltTool = {
    canonicalDecl,
    declaration: decl,
    slotDigest: digestCanonicalList([canonicalDecl]),
    slotValue,
    tool,
  };
  if (byKey === undefined) builtToolCache.set(entry, (byKey = new Map()));
  if (byKey.size >= MAX_CACHED_KEYS_PER_DEFINITION) {
    byKey.delete(byKey.keys().next().value!);
  }
  byKey.set(key, built);
  return built;
}

export function contributeTools(
  source: ToolSource,
  result: unknown,
  ctx: ContextContainer,
  node?: DynamicToolNodeInfo,
): {
  readonly digest?: string;
  readonly value: readonly JsonObject[] | null;
  readonly live?: readonly HarnessToolDefinition[];
} {
  const resolvedNodeId =
    node?.nodeId ?? ctx.get(SessionAgentKey)?.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const allowSelfAgent = node?.allowSelfAgent !== false;
  const built = namedTools(source, result).flatMap(({ entry, name }) => {
    if (!allowSelfAgent && isSelfAgentTool(entry)) return [];
    assertToolNameAvailable(ctx, source, name, node);
    return [{ ...cachedBuiltTool(source, name, entry, resolvedNodeId), entry, name }];
  });
  if (built.length === 0) return { value: null };
  const staticToolNames =
    node !== undefined
      ? node.staticToolNames
      : new Set(Object.keys(ctx.get(SessionAgentKey)?.config?.tools ?? {}));
  for (const { entry, name } of built) {
    if (staticToolNames?.has(name) === true) continue;
    registerDynamicDefinitionSource(entry, { kind: "tool", logicalPath: source.logicalPath, name });
  }
  if (built.length === 1) {
    const only = built[0]!;
    return {
      digest: only.slotDigest,
      live: [only.tool],
      value: only.slotValue,
    };
  }
  return {
    digest: digestCanonicalList(built.map(({ canonicalDecl }) => canonicalDecl)),
    live: built.map(({ tool }) => tool),
    value: built.map(({ declaration: value }) => value),
  };
}

const TOOLS: EntryKind = {
  is: (value) => isBrandedToolEntry(value) || isWebSearchToolDefinition(value),
  made: "defineTool() or webSearch()",
  noun: "tool",
  pattern: TOOL_SLUG_PATTERN,
  qualifiedPattern: TOOL_SLUG_PATTERN,
  rule: TOOL_SLUG_RULE,
};

function namedTools(source: ToolSource, value: unknown) {
  return namedEntries(source, value, TOOLS) as readonly {
    readonly name: string;
    readonly entry: DynamicToolEntry;
  }[];
}

interface CompiledWorkflow {
  readonly entryPoint: WorkflowToolEntryPoint;
  readonly workflowId: string;
}

function isSelfAgentTool(entry: unknown): boolean {
  if (!isObject(entry)) return false;
  const behavior = readToolBehavior(entry);
  return behavior?.handling?.kind === "dispatch" && behavior.handling.action === "self-agent";
}

function compiledWorkflow(source: ToolSource, name: string, entry: object): CompiledWorkflow {
  if (Reflect.get(entry, STATIC_ONLY_TOOL) === true) {
    throw new Error(
      `The defineDynamic() in "${source.logicalPath}" returned eve's built-in workflow tool "${name}", which only works as a static tool. Export it from its own file under agent/tools/ instead.`,
    );
  }
  const [entryPoint] = readWorkflowToolEntryPoints(entry);
  const fn = entryPoint === undefined ? undefined : Reflect.get(entry, entryPoint);
  let workflowId = typeof fn === "function" ? readWorkflowFunctionId(fn) : undefined;
  if (workflowId === undefined && typeof fn === "function" && process.env.EVE_DEV === "1") {
    workflowId = `code-workflow:${source.logicalPath}:${name}:${entryPoint}:${randomUUID()}`;
    Object.defineProperty(fn, "workflowId", { configurable: true, value: workflowId });
    registerCodeWorkflow(workflowId, fn as (...args: readonly unknown[]) => Promise<unknown>);
  }
  if (entryPoint === undefined || workflowId === undefined) {
    throw new Error(
      `The defineDynamic() in "${source.logicalPath}" returned workflow tool "${name}" whose entry point isn't a compiled workflow. Declare it as a top-level async function that starts with "use workflow", and pass that function to defineWorkflowTool() as execute, task, or serve.`,
    );
  }
  if (Reflect.get(entry, "endsTurn") !== undefined && entryPoint !== "execute") {
    throw new Error(
      `The defineDynamic() in "${source.logicalPath}" returned workflow tool "${name}" with "endsTurn", which applies only to execute().`,
    );
  }
  if (entryPoint === "serve") {
    assertNoOwnTaskIdInput(
      serializeInputSchema(
        normalizeLegacyZodInputSchema(Reflect.get(entry, "inputSchema") as ToolSchemaSource),
      ),
      `The defineDynamic() in "${source.logicalPath}" returned workflow tool "${name}" whose`,
    );
  }
  return { entryPoint, workflowId };
}

function assertToolNameAvailable(
  ctx: ContextContainer,
  resolver: ToolSource,
  name: string,
  node?: DynamicToolNodeInfo,
): void {
  assertNotConnectionOwned({
    connectionNames: sessionConnectionNames(ctx),
    name,
    remedy: "Rename the map key.",
    subject: "Dynamic tool",
  });
  if (node !== undefined) {
    if (node.reservedWorkflowNames?.has(name) === true) {
      throw new Error(
        `Dynamic tool "${name}" from "${resolver.logicalPath}" collides with the workflow tool or agent "${name}". Rename the map key.`,
      );
    }
    return;
  }
  const agent = ctx.get(SessionAgentKey);
  const subagentRegistry = agent?.roster({}).remote;
  if (subagentRegistry === undefined) return;
  const workflowNames = new Set([
    ...subagentRegistry.preparedTools.map((tool) => tool.name),
    ...subagentRegistry.dynamicResolvers.map((dynamic) => dynamic.name),
  ]);
  if (workflowNames.has(name)) {
    throw new Error(
      `Dynamic tool "${name}" from "${resolver.logicalPath}" collides with the workflow tool or agent "${name}". Rename the map key.`,
    );
  }
}

function liveTool(
  source: ToolSource,
  name: string,
  authored: DynamicToolEntry,
  nodeId: string,
): HarnessToolDefinition {
  if (isWebSearchToolDefinition(authored)) {
    const selection = validateWebSearchSelectionWithOptions(
      authored,
      `The defineDynamic() in "${source.logicalPath}" returned an invalid webSearch() tool "${name}":`,
    );
    return webSearchHarnessToolDefinition(name, selection);
  }
  const selfAgentTool = lowerSelfAgentFrameworkTool(name, authored, nodeId, {
    logicalPath: source.logicalPath,
  });
  if (selfAgentTool !== undefined) return selfAgentTool;
  const entry = authored as ToolDefinition<unknown, unknown>;
  const definition = entry as ToolDefinition<unknown, unknown> & Partial<InternalToolDefinition>;
  const common = {
    approval: entry.approval,
    availableInSubagents: entry.availableInSubagents,
    deferred: entry.deferred,
    description: entry.description,
    endsTurn: entry.endsTurn,
    frameworkTool: isFrameworkTool(entry) || undefined,
    ...(isInteractionOnly(entry) || isInteractionOnly(entry.execute)
      ? { interactionOnly: true }
      : undefined),
    inputSchema: toInputSchema(
      normalizeLegacyZodInputSchema(entry.inputSchema as ToolSchemaSource),
    ),
    label: definition.label as HarnessToolDefinition["label"],
    name,
    outputSchema:
      entry.outputSchema === undefined
        ? undefined
        : toOutputSchema(entry.outputSchema as ToolSchemaSource),
    toModelOutput: entry.toModelOutput as HarnessToolDefinition["toModelOutput"],
  };
  const workflowProgram = readWorkflowProgramOptions(entry);
  if (isWorkflowToolDefinition(entry) && workflowProgram?.tools !== true) {
    const { entryPoint, workflowId } = compiledWorkflow(source, name, entry);
    const rootOnly = entry.availableInSubagents === false ? true : undefined;
    return createWorkflowToolHarnessDefinition({
      definition: {
        ...common,
        ...programFields(workflowProgram),
        ...(rootOnly === true && { rootOnly: true }),
        behavior: {
          availability: rootOnly === true ? ["root-session"] : [],
          handling: {
            kind: "dispatch",
            target: {
              entryPoint,
              kind: "workflow-tool-call",
              workflowId,
            },
          },
        },
      },
      ...(workflowProgram !== undefined && {
        executeInput: (input) => createWorkflowProgramExecuteInput(workflowProgram, input),
      }),
      workflowId,
    });
  }
  const registration = registrationOf(entry);
  if (registration !== undefined) {
    return {
      ...common,
      ...liveRegistrationFields(registration),
    };
  }
  if (workflowProgram?.tools === true) {
    return {
      ...common,
      ...programFields(workflowProgram),
    };
  }
  const prewarm = readToolPrewarm(entry);
  return {
    ...common,
    execute: createToolExecuteWithAuth({
      execute: (input, context) => entry.execute(input as never, context),
      scope: name,
    }),
    ...(prewarm !== undefined && {
      prewarm: createToolPrewarmWithAuth({ prewarm, scope: name }),
    }),
  };
}

function declaration(tool: HarnessToolDefinition): JsonObject {
  const result: Record<string, JsonObject[string]> = {
    description: tool.description,
    inputSchema: serializeInputSchema(tool.inputSchema as ToolSchemaSource),
    name: tool.name,
  };
  if (tool.outputSchema !== undefined) {
    result.outputSchema = serializeOutputSchema(tool.outputSchema as ToolSchemaSource);
  }
  if (tool.deferred === true) result.deferred = true;
  if (tool.endsTurn === true) result.endsTurn = true;
  if (tool.availableInSubagents === false) result.availableInSubagents = false;
  if (tool.frameworkTool === true) result.frameworkTool = true;
  if (tool.interactionOnly === true) result.interactionOnly = true;
  if (tool.rootOnly === true) result.rootOnly = true;
  if (startsTasks(tool)) result.startsTasks = true;
  if (tool.workflowProgram !== undefined) {
    result.workflowProgram = {
      maxSubagents: tool.workflowProgram.maxSubagents,
      ...(tool.workflowProgram.tools === true && { tools: true }),
      ...(tool.workflowProgram.exclude !== undefined && {
        exclude: [...tool.workflowProgram.exclude],
      }),
    };
  }
  if (tool.behavior?.handling?.kind === "provider-tool") {
    result.provider = tool.behavior.handling.provider;
    if (tool.behavior.handling.fallback !== undefined) {
      result.fallback = tool.behavior.handling.fallback;
    }
    if (tool.behavior.handling.providerOptions !== undefined) {
      result.providerOptions = parseJsonObject(tool.behavior.handling.providerOptions);
    }
  }
  return result;
}

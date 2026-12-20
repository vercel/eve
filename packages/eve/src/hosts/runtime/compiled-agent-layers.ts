import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { agentPlanOf } from "#compiler/stack/compiled-agent.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import type { Runtime } from "#channel/types.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { SessionCallbackKey, ToolChannelKey } from "#context/keys.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import { channelOf } from "#definitions/frame.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import {
  liveRegistrationFields,
  registrationOf,
  type WorkflowToolEntryPoint,
} from "#execution/core/tool-registration.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { renderTaskReceipt, renderTaskSentReceipt } from "#execution/tasks/render.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { KernelConfig } from "#harness/types.js";
import {
  defineResumableTool,
  withStackResumableContinuation,
} from "#hosts/fenced/durable-tools.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { createAgentNodeBundle, type AgentGraph } from "#compiler/resolve/graph.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { PORTABLE_BUILTIN_TOOL } from "#tools/schema.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

import { markCompiledTaskSubagentAgent } from "./internal.js";
import { createRemoteSubagentResumableTool } from "./remote-subagent-tool.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";

export interface ToCompiledCoreAgentOptions {
  readonly compiledTaskSubagents?: boolean;
  readonly createChannelRuntime?: () => Runtime;
  readonly nodeId?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly sessionAgent?: () => SessionAgent;
}

const compiledSubagentInputSchema = builtinJsonSchema(
  objectSchema(
    {
      message: { description: "Self-contained instructions for the agent.", type: "string" },
      prompt: { type: "string" },
      taskId: { type: "string" },
    } as never,
    [],
  ),
);

function withDynamicSubagentConfig(
  target: CoreSubagentDefinition | undefined,
  dynamicAgentConfig: DynamicSubagentAgentConfig | undefined,
): CoreSubagentDefinition | undefined {
  if (target === undefined || dynamicAgentConfig === undefined) return target;
  const configLayer: HarnessLayer = {
    id: "eve.subagent.dynamic-config",
    label: "dynamic subagent configuration",
    resolveModel: async (run, below) => {
      const reference =
        run.where.model?.purpose === "compaction"
          ? dynamicAgentConfig.compaction?.model
          : dynamicAgentConfig.model;
      return reference !== undefined ? { reference } : await below();
    },
  };
  return {
    ...target,
    preLayers: [configLayer, ...(target.preLayers ?? [])],
  };
}

function createCompiledSubagentTool(
  target: string,
  description: string,
  delegation: { readonly targets: Readonly<Record<string, CoreSubagentDefinition>> },
  deferred?: boolean,
  dynamicAgentConfig?: DynamicSubagentAgentConfig,
) {
  return defineResumableTool<
    { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
    {
      readonly childSessionId?: string;
      readonly holdsTurn?: true;
      readonly keepTaskOpen: true;
      readonly name: string;
      readonly reuseTask?: true;
      readonly taskId: string;
      readonly taskKind: "agent";
    }
  >({
    ...(deferred === true && { visibility: "deferred" as const }),
    delegation,
    description,
    detaches: true,
    inputSchema: compiledSubagentInputSchema,
    onCancel: async (state, ctx) => {
      const name = state?.name ?? ctx.callId;
      await ctx.sessions?.cancel(name);
      await ctx.sessions?.close(name);
      return {
        isError: true,
        output: "The subagent call was cancelled before it finished.",
      };
    },
    onSteer: "keep",
    resume: (_state, ev) => {
      if (ev.kind === "child" && ev.childEvents.length > 0) {
        const first = ev.childEvents[0]!;
        if (first.kind === "settled") {
          return {
            done: first.output ?? "",
            ...(first.usage && { usage: first.usage }),
          };
        }
        return {
          done: first.error ?? "Subagent failed.",
          isError: true,
          ...(first.usage && { usage: first.usage }),
        };
      }
      return { done: "Subagent finished without a result." };
    },
    start: async ({ message, prompt, taskId }, ctx) => {
      const text = message ?? prompt;
      if (typeof text !== "string" || text.length === 0) {
        throw new Error(`Subagent "${target}" requires a non-empty message.`);
      }
      const sessions = ctx.sessions;
      if (!sessions) throw new Error(`Tool "${target}" requires ctx.sessions.`);
      const name = taskId ?? ctx.callId;
      const existing = taskId !== undefined ? (await sessions.status(taskId))[0] : undefined;
      const reuseTask = existing !== undefined && existing.state !== "closed";
      const targetDef = withDynamicSubagentConfig(delegation.targets[target], dynamicAgentConfig);
      const opened = await sessions.open(name, {
        agent: targetDef ?? target,
        onSettle: "manual",
        relayApprovals: "human",
        target,
      });
      await sessions.send(name, text);
      return {
        detach: {
          receipt: reuseTask
            ? renderTaskSentReceipt(name)
            : renderTaskReceipt({ id: name, resumable: true, tool: target }),
          state: {
            childSessionId: opened.childSessionId,
            holdsTurn: true,
            keepTaskOpen: true,
            name,
            ...(reuseTask && { reuseTask: true }),
            taskId: name,
            taskKind: "agent",
          },
          wait: { child: [name] },
        },
      };
    },
  });
}

function compiledSubagentTaskToolsHarness(
  staticSubagents: Readonly<Record<string, CoreSubagentDefinition>>,
  allSubagents: Readonly<Record<string, CoreSubagentDefinition>>,
): Harness {
  const delegation = { targets: allSubagents };
  const tools = Object.fromEntries(
    Object.entries(staticSubagents).map(([target, spec]) => [
      target,
      createCompiledSubagentTool(
        target,
        spec.description || `Delegate a task to the "${target}" subagent.`,
        delegation,
        spec.deferred,
      ),
    ]),
  );
  return defineHarness({ tools });
}

async function lowerCompiledNode(
  graph: AgentGraph,
  lifecycle: RuntimeStepLifecycle | undefined,
  options: ToCompiledCoreAgentOptions,
  description?: string,
  deferred?: boolean,
): Promise<CoreAgentInput | CoreSubagentDefinition> {
  const bundle = createAgentNodeBundle(graph, options.nodeId);
  const config = bundle.resolvedAgent.config;
  const label = config?.name ?? bundle.turnAgent.id;

  const enabledDynamic = bundle.subagentRegistry.dynamicResolvers.filter((r) => r.tool !== false);
  if (!options.compiledTaskSubagents && enabledDynamic.length) {
    const names = enabledDynamic.map((r) => `"${r.name}"`).join(", ");
    throw new Error(
      `Compiled agent "${label}" uses dynamic subagents (${names}), which is not supported by createRuntime().`,
    );
  }

  const subagentToolNames = new Set(bundle.subagentRegistry.preparedTools.map((t) => t.name));
  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  const staticRemoteSubagents: (readonly [
    string,
    { readonly deferred: boolean; readonly description: string; readonly nodeId: string },
  ])[] = [];
  const dynamicLocalSubagents: (readonly [string, CoreSubagentDefinition])[] = [];
  for (const [subName, { definition: def }] of bundle.subagentRegistry.subagentsByName) {
    if (def.tool === false || !subagentToolNames.has(subName)) continue;
    if (def.kind === "remote") {
      if (!options.compiledTaskSubagents) {
        throw new Error(
          `Compiled agent "${label}" uses remote subagent "${subName}", which is not supported by createRuntime().`,
        );
      }
      staticRemoteSubagents.push([
        subName,
        {
          deferred: def.tool === "deferred",
          description: def.description || `Delegate a task to the "${subName}" remote subagent.`,
          nodeId: def.nodeId,
        },
      ]);
      continue;
    }
    subagentEntries.push([
      subName,
      (await lowerCompiledNode(
        graph,
        lifecycle,
        { ...options, nodeId: def.nodeId },
        def.description,
        def.tool === "deferred",
      )) as CoreSubagentDefinition,
    ]);
  }
  const dynamicSubagentInfo = new Map<
    string,
    { readonly deferred: boolean; readonly hasLocalNode: boolean; readonly nodeId: string }
  >();
  if (options.compiledTaskSubagents === true) {
    for (const resolver of enabledDynamic) {
      const hasLocalNode = graph.nodesByNodeId.has(resolver.nodeId);
      dynamicSubagentInfo.set(resolver.name, {
        deferred: resolver.tool === "deferred",
        hasLocalNode,
        nodeId: resolver.nodeId,
      });
      if (hasLocalNode) {
        dynamicLocalSubagents.push([
          resolver.name,
          (await lowerCompiledNode(
            graph,
            lifecycle,
            { ...options, nodeId: resolver.nodeId },
            undefined,
            resolver.tool === "deferred",
          )) as CoreSubagentDefinition,
        ]);
      }
    }
  }
  const allSubagentsRecord = Object.fromEntries([...subagentEntries, ...dynamicLocalSubagents]);
  const allDelegation = { targets: allSubagentsRecord };

  const node = bundle.node ?? bundle.graph.root;
  const staticTools = new Map<string, HarnessToolDefinition>();
  let selfBound: CoreAgentInput | undefined;
  for (const [name, def] of createNodeHarnessTools({ node })) {
    if (subagentToolNames.has(name)) continue;
    const h = def.behavior?.handling;
    const resolvedNodeTool = node.agent.tools.find((t) => t.name === name);
    if (
      (h?.kind === "dispatch" && h.target.kind === "self-agent-call") ||
      resolvedNodeTool?.agentToolModels !== undefined
    ) {
      if (options.compiledTaskSubagents === true) {
        const selfResumable = defineResumableTool<
          {
            readonly message?: string;
            readonly model?: string;
            readonly prompt?: string;
            readonly taskId?: string;
          },
          {
            readonly holdsTurn?: true;
            readonly keepTaskOpen: true;
            readonly name: string;
            readonly reuseTask?: true;
            readonly taskId: string;
            readonly taskKind: "agent";
          }
        >({
          ...(def.deferred === true && { visibility: "deferred" as const }),
          description: def.description,
          detaches: true,
          inputSchema: compiledSubagentInputSchema,
          onCancel: async (state, ctx) => {
            const taskName = state?.name ?? ctx.callId;
            await ctx.sessions?.cancel(taskName);
            await ctx.sessions?.close(taskName);
            return {
              isError: true,
              output: "The subagent call was cancelled before it finished.",
            };
          },
          onSteer: "keep",
          resume: (_state, ev) => {
            if (ev.kind === "child" && ev.childEvents.length > 0) {
              const first = ev.childEvents[0]!;
              if (first.kind === "settled") {
                return {
                  done: first.output ?? "",
                  ...(first.usage && { usage: first.usage }),
                };
              }
              return {
                done: first.error ?? "Subagent failed.",
                isError: true,
                ...(first.usage && { usage: first.usage }),
              };
            }
            return { done: "Subagent finished without a result." };
          },
          start: async ({ message, model, prompt, taskId }, ctx) => {
            const text = message ?? prompt;
            if (typeof text !== "string" || text.length === 0) {
              throw new Error(`Subagent "${name}" requires a non-empty message.`);
            }
            const sessions = ctx.sessions;
            if (!sessions) throw new Error(`Tool "${name}" requires ctx.sessions.`);
            const taskName = taskId ?? ctx.callId;
            const existing = taskId !== undefined ? (await sessions.status(taskId))[0] : undefined;
            const reuseTask = existing !== undefined && existing.state !== "closed";
            const modelOverride =
              typeof model === "string" && model.trim().length > 0 ? model.trim() : undefined;
            const resolvedTool = node.agent.tools.find((t) => t.name === name);
            const staticModelOption =
              modelOverride !== undefined && resolvedTool?.agentToolModels?.kind === "static"
                ? resolvedTool.agentToolModels.options.get(modelOverride)
                : undefined;
            const modelOverrideLayer: HarnessLayer | undefined =
              staticModelOption !== undefined && resolvedTool !== undefined
                ? {
                    id: `eve.agent-model-override:${modelOverride}`,
                    label: `agent model override (${modelOverride})`,
                    resolveModel: () => {
                      const sel = staticModelOption.selection;
                      const selObj =
                        typeof sel === "object" && sel !== null && "model" in sel
                          ? (sel as {
                              readonly model?: unknown;
                              readonly modelContextWindowTokens?: number;
                            })
                          : undefined;
                      const rawModel = selObj !== undefined ? selObj.model : sel;
                      const ctxTokens = selObj?.modelContextWindowTokens;
                      const modelId =
                        typeof rawModel === "string"
                          ? rawModel
                          : typeof rawModel === "object" &&
                              rawModel !== null &&
                              "modelId" in rawModel &&
                              typeof rawModel.modelId === "string"
                            ? rawModel.modelId
                            : modelOverride!;
                      return {
                        ...(typeof rawModel !== "string" &&
                          rawModel !== undefined && { model: rawModel as never }),
                        reference: {
                          id: modelId,
                          ...(ctxTokens !== undefined && {
                            contextWindowTokens: ctxTokens,
                          }),
                          source: resolvedTool,
                          sourceModelOption: modelOverride,
                          sourceNodeId: bundle.nodeId,
                        },
                      };
                    },
                  }
                : undefined;
            const childAgent = bindCoreAgentStepLifecycle(
              {
                ...selfBound!,
                description: def.description,
                ...(modelOverrideLayer !== undefined
                  ? {
                      id: `${selfBound!.id ?? name}:${modelOverride}`,
                      preLayers: [modelOverrideLayer, ...(selfBound!.preLayers ?? [])],
                    }
                  : modelOverride !== undefined
                    ? {
                        id: `${selfBound!.id ?? name}:${modelOverride}`,
                        model: modelOverride,
                      }
                    : {}),
              },
              stepLifecycle,
            );
            await sessions.open(taskName, {
              agent: childAgent,
              onSettle: "manual",
              relayApprovals: "human",
              ...(modelOverride !== undefined && { target: `${name}:${modelOverride}` }),
            });
            await sessions.send(taskName, text);
            return {
              detach: {
                receipt: reuseTask
                  ? renderTaskSentReceipt(taskName)
                  : renderTaskReceipt({ id: taskName, resumable: true, tool: name }),
                state: {
                  holdsTurn: true,
                  keepTaskOpen: true,
                  name: taskName,
                  ...(reuseTask && { reuseTask: true }),
                  taskId: taskName,
                  taskKind: "agent",
                },
                wait: { child: [taskName] },
              },
            };
          },
        });
        const { behavior: _b, workflowId: _w, ...rest } = def;
        staticTools.set(name, {
          ...rest,
          ...liveRegistrationFields(registrationOf(selfResumable)),
        });
      }
      continue;
    }
    if (def.workflowId !== undefined) {
      const reg = node.toolRegistry.toolsByName.get(name)?.definition;
      const rawDef = reg?.workflowDefinition ?? reg;
      const portable = isObject(rawDef) ? Reflect.get(rawDef, PORTABLE_BUILTIN_TOOL) : undefined;
      const { workflowId: _w, ...rest } = def;
      if (portable === "ask_question" || portable === "sleep") {
        const builtin = portable === "ask_question" ? DEFAULT_ASK_QUESTION : DEFAULT_SLEEP;
        staticTools.set(name, {
          ...rest,
          ...liveRegistrationFields(registrationOf(builtin)),
          toModelOutput: builtin.toModelOutput,
        });
        continue;
      }
      const existingReg = registrationOf(def);
      if (existingReg?.kind === "durable" && existingReg.batch === true) {
        staticTools.set(name, rest);
        continue;
      }
      if (isObject(rawDef) && isWorkflowToolDefinition(rawDef)) {
        const ep: WorkflowToolEntryPoint | undefined = readWorkflowToolEntryPoints(rawDef)[0];
        const fn = ep ? Reflect.get(rawDef, ep) : undefined;
        if (ep && typeof fn === "function") {
          const { createLocalWorkflowToolSpec } = await import("#hosts/local/workflow-shim.js");
          staticTools.set(name, {
            ...rest,
            ...liveRegistrationFields({
              build: withStackResumableContinuation,
              ...(ep !== "execute" && { detaches: true }),
              kind: "durable",
              onSteer: ep === "execute" ? "cancel" : "keep",
              spec: createLocalWorkflowToolSpec(
                fn as (...args: readonly unknown[]) => unknown,
                ep,
                name,
              ),
            }),
          });
          continue;
        }
      }
    }
    staticTools.set(name, def);
  }
  const basePlan = await agentPlanOf(bundle);
  const { harness, postLayers, preLayers } = assembleAgentPlanLayers(
    {
      ...basePlan,
      subagents: options.compiledTaskSubagents === true ? basePlan.subagents : [],
      tools: {
        ...basePlan.tools,
        staticLayer: staticTools.size
          ? { ...staticToolsLayerFor(staticTools), id: "eve.compiled-tools" }
          : undefined,
      },
    },
    options.compiledTaskSubagents !== true && subagentEntries.length > 0
      ? { skipTaskTools: true }
      : undefined,
  );

  const resolvedNodeId = bundle.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const limits = definedFields({
    sessionTimeoutMs: config?.limits?.sessionTimeoutMs,
    sessionUsage:
      config?.limits?.sessionUsage ??
      graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.limits?.sessionUsage,
  });
  const compaction = definedFields({
    model: bundle.turnAgent.compactionModel,
    threshold: config?.compaction?.thresholdPercent,
  });
  const nodeAgent = node.agent;
  const connections =
    nodeAgent &&
    (nodeAgent.connections.length > 0 || nodeAgent.definitions.some((d) => d.kind === "connection"))
      ? nodeAgent.connections
      : undefined;

  const stepLifecycle = lifecycle?.bindNode(
    definedFields({
      agentId: bundle.turnAgent.id,
      agentName: config?.name,
      catalogScopeId: `${bundle.turnAgent.id}:${graph.id}`,
      connections: connections ? () => connections : undefined,
      defaultModelId: bundle.turnAgent.model?.id,
      nodeId: resolvedNodeId,
      sandbox: async () => ({
        registry: node.sandboxRegistry,
        template: definedFields({
          appRoot: graph.appRoot,
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          prepareSandboxes: graph.prepareSandboxes,
          preparedArtifacts: graph.sandboxPreparedArtifacts,
        }),
      }),
    }),
  );

  const disabledTools =
    node.disabledToolNames !== undefined && node.disabledToolNames.length > 0
      ? new Set(node.disabledToolNames)
      : undefined;
  const dynamicSubagentLayer: readonly HarnessLayer[] =
    options.compiledTaskSubagents === true && dynamicSubagentInfo.size > 0
      ? [
          {
            id: "eve.compiled-dynamic-subagents",
            label: "compiled dynamic subagents",
            resolveTools: async (run, below) => {
              const lower = await below();
              const entries = new Map(lower.entries);
              const selections = readDynamicSubagentSelections(run.container);
              let changed = false;
              for (const [subName, info] of dynamicSubagentInfo) {
                const entry = entries.get(subName);
                if (!entry) continue;
                const selection = selections[info.nodeId];
                const isRemote = selection?.kind === "remote" || !info.hasLocalNode;
                const tool = isRemote
                  ? createRemoteSubagentResumableTool({
                      deferred: entry.definition.deferred ?? info.deferred,
                      description: entry.definition.description,
                      dynamic: true,
                      name: subName,
                      nodeId: info.nodeId,
                      subagentRegistry: bundle.subagentRegistry,
                    })
                  : createCompiledSubagentTool(
                      subName,
                      entry.definition.description,
                      allDelegation,
                      entry.definition.deferred,
                      selection?.kind === "subagent" ? selection.agentConfig : undefined,
                    );
                const { behavior: _b, workflowId: _w, ...rest } = entry.definition;
                entries.set(subName, {
                  ...entry,
                  definition: {
                    ...rest,
                    ...liveRegistrationFields(registrationOf(tool)),
                  },
                });
                changed = true;
              }
              return changed ? { ...lower, entries } : lower;
            },
          } satisfies HarnessLayer,
        ]
      : [];
  const staticRemoteHarnessLayers: readonly HarnessLayer[] =
    options.compiledTaskSubagents === true && staticRemoteSubagents.length > 0
      ? stackOf([
          {
            harness: defineHarness({
              tools: Object.fromEntries(
                staticRemoteSubagents.map(([subName, info]) => [
                  subName,
                  createRemoteSubagentResumableTool({
                    deferred: info.deferred,
                    description: info.description,
                    name: subName,
                    nodeId: info.nodeId,
                    subagentRegistry: bundle.subagentRegistry,
                  }),
                ]),
              ),
            }),
            label: "subagent:compiled-remote",
          },
        ]).layers
      : [];
  const compiledTaskSubagentLayers: readonly HarnessLayer[] = [
    ...(options.compiledTaskSubagents === true && subagentEntries.length > 0
      ? stackOf([
          {
            harness: compiledSubagentTaskToolsHarness(
              Object.fromEntries(subagentEntries),
              allSubagentsRecord,
            ),
            label: "subagent:compiled",
          },
        ]).layers
      : []),
    ...staticRemoteHarnessLayers,
  ];
  const effectivePreLayers: HarnessLayer[] = [
    ...dynamicSubagentLayer,
    ...preLayers,
    ...(disabledTools !== undefined
      ? [
          {
            id: "eve.compiled-disabled-tools",
            label: "compiled disabled tools",
            resolveTools: async (_run, below) => {
              const lower = await below();
              const entries = new Map(
                [...lower.entries].filter(([name]) => !disabledTools.has(name)),
              );
              return entries.size === lower.entries.size
                ? lower
                : { ...lower, catalog: undefined, entries };
            },
          } satisfies HarnessLayer,
        ]
      : []),
  ];
  const effectivePostLayers: HarnessLayer[] = [...compiledTaskSubagentLayers, ...postLayers];

  const coreInput = definedFields<CoreAgentInput>({
    compaction: Object.keys(compaction).length ? compaction : undefined,
    defaultTools: config?.defaultTools,
    eagerToolExecution: config?.experimental?.eagerToolExecution === true ? true : undefined,
    harness,
    id: bundle.turnAgent.id,
    limits: Object.keys(limits).length ? limits : undefined,
    name: config?.name,
    nodeId: resolvedNodeId,
    postLayers: effectivePostLayers.length ? effectivePostLayers : undefined,
    preLayers: effectivePreLayers.length ? effectivePreLayers : undefined,
    reasoning: bundle.turnAgent.reasoning,
    resolveModel:
      options.resolveModel ??
      ((ref) => resolveRuntimeModelReference(ref, { graph: bundle.graph, nodeId: bundle.nodeId })),
    subagents:
      options.compiledTaskSubagents !== true && subagentEntries.length
        ? Object.fromEntries(subagentEntries)
        : undefined,
  });

  const wrappedStepLifecycle =
    options.sessionAgent !== undefined || options.createChannelRuntime !== undefined
      ? {
          ...stepLifecycle,
          openStep: async (
            stepArgs: Parameters<NonNullable<NonNullable<typeof stepLifecycle>["openStep"]>>[0],
          ) => {
            if (options.sessionAgent !== undefined) {
              stepArgs.ctx.setVirtualContext(SessionAgentKey, options.sessionAgent());
            }
            if (
              options.createChannelRuntime !== undefined &&
              options.sessionAgent !== undefined &&
              stepArgs.ctx.get(ToolChannelKey) === undefined
            ) {
              const createRuntime = options.createChannelRuntime;
              const loadAgent = options.sessionAgent;
              stepArgs.ctx.setVirtualContext(ToolChannelKey, {
                channel: channelOf(stepArgs.ctx),
                to: createToolChannelTo({
                  createRuntime,
                  delegated:
                    resolvedNodeId !== ROOT_RUNTIME_AGENT_NODE_ID ||
                    stepArgs.ctx.get(SessionCallbackKey) !== undefined ||
                    channelOf(stepArgs.ctx)?.kind === "subagent",
                  loadAgent,
                }),
              });
            }
            return stepLifecycle?.openStep !== undefined
              ? await stepLifecycle.openStep(stepArgs)
              : { session: stepArgs.session };
          },
        }
      : stepLifecycle;

  const bound = bindCoreAgentStepLifecycle(
    description === undefined
      ? coreInput
      : ({
          ...coreInput,
          ...(deferred === true && { deferred: true }),
          description,
        } as CoreSubagentDefinition),
    wrappedStepLifecycle,
  );
  selfBound = bound;
  if (options.compiledTaskSubagents === true) markCompiledTaskSubagentAgent(bound);
  return bound;
}

export const toCompiledCoreAgentInput = (
  graph: AgentGraph,
  lifecycle?: RuntimeStepLifecycle,
  options: ToCompiledCoreAgentOptions = {},
): Promise<CoreAgentInput> => lowerCompiledNode(graph, lifecycle, options);

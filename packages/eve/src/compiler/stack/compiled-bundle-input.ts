import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { agentPlanOf } from "#compiler/stack/compiled-agent.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import type { Runtime } from "#channel/types.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { SessionCallbackKey, ToolChannelKey } from "#context/keys.js";
import { channelOf } from "#definitions/frame.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import { stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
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
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { KernelConfig } from "#harness/types.js";
import { withStackResumableContinuation } from "#hosts/fenced/durable-tools.js";
import {
  compiledSubagentTaskToolsHarness,
  createSelfAgentResumableTool,
} from "#hosts/runtime/compiled-task-subagents.js";
import { markCompiledTaskSubagentAgent } from "#hosts/runtime/internal.js";
import type { RuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { createAgentNodeBundle, type AgentNodeBundle } from "#compiler/resolve/graph.js";
import { isObject } from "#shared/guards.js";
import { definedFields } from "#shared/objects.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { PORTABLE_BUILTIN_TOOL } from "#tools/schema.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

export interface CompiledBundleCoreAgentOptions {
  readonly compiledTaskSubagents?: boolean;
  readonly createChannelRuntime?: () => Runtime;
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly sessionAgent?: () => SessionAgent;
}

async function lowerBundleNode(
  bundle: AgentNodeBundle,
  lifecycle: RuntimeStepLifecycle | undefined,
  options: CompiledBundleCoreAgentOptions,
  description?: string,
  deferred?: boolean,
): Promise<CoreAgentInput | CoreSubagentDefinition> {
  const agentGraph = bundle.agentGraph;
  const graph = bundle.graph;
  const config = bundle.resolvedAgent.config;

  const subagentToolNames = new Set(bundle.subagentRegistry.preparedTools.map((t) => t.name));
  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  for (const [subName, { definition: def }] of bundle.subagentRegistry.subagentsByName) {
    if (def.tool === false || !subagentToolNames.has(subName)) continue;
    if (def.kind === "remote") continue;
    const childNode = graph.nodesByNodeId.get(def.nodeId);
    const childBundle: AgentNodeBundle | undefined =
      agentGraph !== undefined
        ? createAgentNodeBundle(agentGraph, def.nodeId)
        : childNode !== undefined
          ? {
              ...bundle,
              graph: { nodesByNodeId: graph.nodesByNodeId, root: childNode },
              node: childNode,
              nodeId: def.nodeId,
              resolvedAgent: childNode.agent,
              subagentRegistry: childNode.subagentRegistry,
              toolRegistry: childNode.toolRegistry,
              turnAgent: childNode.turnAgent,
            }
          : undefined;
    if (childBundle === undefined) continue;
    subagentEntries.push([
      subName,
      (await lowerBundleNode(
        childBundle,
        lifecycle,
        options,
        def.description,
        def.tool === "deferred",
      )) as CoreSubagentDefinition,
    ]);
  }

  const node = bundle.node ?? bundle.graph.root;
  const staticTools = new Map<string, HarnessToolDefinition>();
  let selfBound: CoreAgentInput | undefined;
  let hasSelfAgentTool = false;
  for (const [name, def] of createNodeHarnessTools({ node })) {
    if (subagentToolNames.has(name)) {
      const subEntry = bundle.subagentRegistry.subagentsByName.get(name)?.definition;
      if (subEntry?.kind !== "remote") continue;
    }
    const h = def.behavior?.handling;
    if (h?.kind === "dispatch" && h.target.kind === "self-agent-call") {
      if (options.compiledTaskSubagents === true) {
        hasSelfAgentTool = true;
        const selfResumable = createSelfAgentResumableTool({
          ...(def.deferred === true && { deferred: true }),
          description: def.description,
          name,
          resolveTarget: () =>
            bindCoreAgentStepLifecycle(
              { ...selfBound!, description: def.description },
              stepLifecycle,
            ) as CoreSubagentDefinition,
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
      catalogScopeId: `${bundle.turnAgent.id}:${agentGraph?.id ?? bundle.turnAgent.id}`,
      channels: bundle.graph.root.channels.length > 0 ? bundle.graph.root.channels : undefined,
      connections: connections ? () => connections : undefined,
      defaultModelId: bundle.turnAgent.model?.id,
      nodeId: resolvedNodeId,
      sandbox: async () => ({
        registry: node.sandboxRegistry,
        template: definedFields({
          appRoot: agentGraph?.appRoot ?? bundle.appRoot,
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          prepareSandboxes: agentGraph?.prepareSandboxes ?? bundle.prepareSandboxes,
          preparedArtifacts:
            agentGraph?.sandboxPreparedArtifacts ?? bundle.sandboxPreparedArtifacts,
        }),
      }),
    }),
  );

  const disabledTools =
    node.disabledToolNames !== undefined && node.disabledToolNames.length > 0
      ? new Set(node.disabledToolNames)
      : undefined;
  const compiledTaskSubagentLayers: readonly HarnessLayer[] =
    options.compiledTaskSubagents === true && (subagentEntries.length > 0 || hasSelfAgentTool)
      ? stackOf([
          {
            harness: compiledSubagentTaskToolsHarness(Object.fromEntries(subagentEntries)),
            label: "subagent:compiled",
          },
        ]).layers
      : [];
  const effectivePreLayers: HarnessLayer[] = [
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

export const compiledBundleToCoreAgentInput = (
  bundle: AgentNodeBundle,
  lifecycle?: RuntimeStepLifecycle,
  options: CompiledBundleCoreAgentOptions = {},
): Promise<CoreAgentInput> => lowerBundleNode(bundle, lifecycle, options);

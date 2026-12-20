import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { agentPlanOf } from "#compiler/stack/compiled-agent.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
import { CORE_TASK_CANCEL_TOOL_NAME, CORE_TASK_WAIT_TOOL_NAME } from "#embed/bare-core-agent.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import type * as SP from "#execution/core/sessions-port.js";
import {
  liveRegistrationFields,
  registrationOf,
  type WorkflowToolEntryPoint,
} from "#execution/core/tool-registration.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { renderTaskReceipt, renderTaskResults, TASK_RESULT_TAG } from "#execution/tasks/render.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { KernelConfig } from "#harness/types.js";
import {
  defineResumableTool,
  withStackResumableContinuation,
} from "#hosts/fenced/durable-tools.js";
import * as TT from "#protocol/task-tools.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { createAgentNodeBundle, type AgentGraph } from "#runtime/graph.js";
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
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";

export interface ToCompiledCoreAgentOptions {
  readonly compiledTaskSubagents?: boolean;
  readonly nodeId?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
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

const compiledTaskWaitInputSchema = builtinJsonSchema(
  objectSchema(
    {
      timeoutSeconds: {
        description: TT.TASK_WAIT_TIMEOUT_DESCRIPTION,
        minimum: 1,
        type: "integer",
      },
    } as never,
    [],
  ),
);

const compiledTaskCancelInputSchema = builtinJsonSchema(
  objectSchema(
    {
      taskId: {
        description: TT.TASK_CANCEL_TASK_ID_DESCRIPTION,
        minLength: 1,
        type: "string",
      },
    } as never,
    ["taskId"],
  ),
);

function compiledSubagentTaskToolsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
): Harness {
  const entries = Object.entries(subagents);
  const delegation = { targets: subagents };
  const tools: Record<
    string,
    ReturnType<typeof defineResumableTool<any, any>>
  > = Object.fromEntries(
    entries.map(([target, spec]) => [
      target,
      defineResumableTool<
        { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
        { readonly name: string }
      >({
        ...(spec.deferred === true && { visibility: "deferred" as const }),
        delegation,
        description: spec.description || `Delegate a task to the "${target}" subagent.`,
        inputSchema: compiledSubagentInputSchema,
        onCancel: async (state, ctx) => {
          await ctx.sessions?.cancel(state?.name ?? ctx.callId);
          return {
            isError: true,
            output: "The subagent call was cancelled before it finished.",
          };
        },
        onSteer: "cancel",
        resume: () => ({ done: "" }),
        start: async ({ message, prompt, taskId }, ctx) => {
          const text = message ?? prompt;
          if (typeof text !== "string" || text.length === 0) {
            throw new Error(`Subagent "${target}" requires a non-empty message.`);
          }
          const sessions = ctx.sessions;
          if (!sessions) throw new Error(`Tool "${target}" requires ctx.sessions.`);
          const name = taskId ?? ctx.callId;
          await sessions.open(name, {
            agent: target,
            onSettle: "deliver",
            relayApprovals: "human",
          });
          await sessions.send(name, text);
          return { done: renderTaskReceipt({ id: name, resumable: true, tool: target }) };
        },
      }),
    ]),
  );

  const taskResultFromEvent = (ev: SP.ChildSessionEvent) => ({
    body:
      ev.kind === "settled"
        ? typeof ev.output === "string"
          ? ev.output
          : ev.output !== undefined
            ? JSON.stringify(ev.output)
            : ""
        : (ev.error ?? "Subagent failed."),
    status: (ev.kind === "settled" ? "completed" : "failed") as "completed" | "failed",
    taskId: ev.name,
    tool: ev.target,
  });

  return defineHarness({
    async request(_ctx, below) {
      const req = await below();
      const nextMessages: (typeof req.messages)[number][] = [];
      let changed = false;
      for (const msg of req.messages) {
        if (msg.role === "tool" && Array.isArray(msg.content)) {
          const xmlParts: string[] = [];
          const nextContent = msg.content.map((part) => {
            if (part.type !== "tool-result" || part.toolName !== CORE_TASK_WAIT_TOOL_NAME) {
              return part;
            }
            const value = typeof part.output === "string" ? part.output : undefined;
            if (value === undefined || !value.startsWith(`${TASK_RESULT_TAG} `)) return part;
            xmlParts.push(value);
            changed = true;
            return {
              ...part,
              output: "Background task settled.",
              outputKind: "text" as const,
            };
          });
          if (xmlParts.length > 0) {
            nextMessages.push({ ...msg, content: nextContent });
            nextMessages.push({ content: xmlParts.join("\n"), role: "user" });
            continue;
          }
        }
        nextMessages.push(msg);
      }
      return changed ? { ...req, messages: nextMessages } : req;
    },
    tools: {
      ...tools,
      [CORE_TASK_WAIT_TOOL_NAME]: defineResumableTool<
        { readonly timeoutSeconds?: number },
        { readonly names: readonly string[]; readonly waitSeconds: number }
      >({
        delegation,
        description: TT.TASK_WAIT_DESCRIPTION,
        inputSchema: compiledTaskWaitInputSchema,
        onSteer: "cancel",
        resume: ({ names, waitSeconds }, ev) => {
          if (ev.kind === "child" && ev.timedOut) {
            return { done: `Still running after ${waitSeconds}s: ${names.join(", ")}.` };
          }
          if (ev.kind === "child" && ev.childEvents.length > 0) {
            const first = ev.childEvents[0]!;
            return {
              done: renderTaskResults(ev.childEvents.map(taskResultFromEvent)),
              ...(first.usage && { usage: first.usage }),
            };
          }
          return { done: "No background tasks are running." };
        },
        start: async ({ timeoutSeconds }, ctx) => {
          const waitSeconds = timeoutSeconds ?? 1_800;
          const sessions = ctx.sessions;
          if (!sessions)
            throw new Error(`Tool "${CORE_TASK_WAIT_TOOL_NAME}" requires ctx.sessions.`);
          const names = (await sessions.status())
            .filter((s) => s.state !== "closed")
            .map((s) => s.name);
          return !names.length
            ? { done: "No background tasks are running." }
            : {
                state: { names, waitSeconds },
                wait: { child: names, wakeAt: ctx.now() + waitSeconds * 1_000 },
              };
        },
      }),
      [CORE_TASK_CANCEL_TOOL_NAME]: defineResumableTool<{ readonly taskId: string }, null>({
        delegation,
        description: TT.TASK_CANCEL_DESCRIPTION,
        inputSchema: compiledTaskCancelInputSchema,
        onSteer: "cancel",
        resume: () => ({ done: "" }),
        start: async ({ taskId }, ctx) => {
          const sessions = ctx.sessions;
          if (!sessions) {
            throw new Error(`Tool "${CORE_TASK_CANCEL_TOOL_NAME}" requires ctx.sessions.`);
          }
          if (!(await sessions.status(taskId)).length) {
            return { done: `Unknown task "${taskId}".`, isError: true };
          }
          await sessions.cancel(taskId);
          return { done: `Cancelled task ${taskId}.` };
        },
      }),
    },
  });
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
  for (const [subName, { definition: def }] of bundle.subagentRegistry.subagentsByName) {
    if (def.tool === false || !subagentToolNames.has(subName)) continue;
    if (def.kind === "remote") {
      if (!options.compiledTaskSubagents) {
        throw new Error(
          `Compiled agent "${label}" uses remote subagent "${subName}", which is not supported by createRuntime().`,
        );
      }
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

  const node = bundle.node ?? bundle.graph.root;
  const staticTools = new Map<string, HarnessToolDefinition>();
  let selfBound: CoreAgentInput | undefined;
  let hasSelfAgentTool = false;
  for (const [name, def] of createNodeHarnessTools({ node })) {
    if (subagentToolNames.has(name)) continue;
    const h = def.behavior?.handling;
    if (h?.kind === "dispatch" && h.target.kind === "self-agent-call") {
      if (options.compiledTaskSubagents === true) {
        hasSelfAgentTool = true;
        const selfResumable = defineResumableTool<
          { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
          { readonly name: string }
        >({
          ...(def.deferred === true && { visibility: "deferred" as const }),
          description: def.description,
          inputSchema: compiledSubagentInputSchema,
          onCancel: async (state, ctx) => {
            await ctx.sessions?.cancel(state?.name ?? ctx.callId);
            return {
              isError: true,
              output: "The subagent call was cancelled before it finished.",
            };
          },
          onSteer: "cancel",
          resume: () => ({ done: "" }),
          start: async ({ message, prompt, taskId }, ctx) => {
            const text = message ?? prompt;
            if (typeof text !== "string" || text.length === 0) {
              throw new Error(`Subagent "${name}" requires a non-empty message.`);
            }
            const sessions = ctx.sessions;
            if (!sessions) throw new Error(`Tool "${name}" requires ctx.sessions.`);
            const taskName = taskId ?? ctx.callId;
            await sessions.open(taskName, {
              agent: bindCoreAgentStepLifecycle(
                { ...selfBound!, description: def.description },
                stepLifecycle,
              ),
              onSettle: "deliver",
              relayApprovals: "human",
            });
            await sessions.send(taskName, text);
            return { done: renderTaskReceipt({ id: taskName, resumable: true, tool: name }) };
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
      subagents: [],
      tools: {
        ...basePlan.tools,
        staticLayer: staticTools.size
          ? { ...staticToolsLayerFor(staticTools), id: "eve.compiled-tools" }
          : undefined,
      },
    },
    subagentEntries.length > 0 || (options.compiledTaskSubagents === true && hasSelfAgentTool)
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

  const bound = bindCoreAgentStepLifecycle(
    description === undefined
      ? coreInput
      : ({
          ...coreInput,
          ...(deferred === true && { deferred: true }),
          description,
        } as CoreSubagentDefinition),
    stepLifecycle,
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

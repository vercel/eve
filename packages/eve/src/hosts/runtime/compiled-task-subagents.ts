import type { HarnessLayer } from "#definitions/harness/stack.js";
import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import type { CoreSubagentDefinition } from "#embed/core-agent.js";
import { renderTaskReceipt, renderTaskSentReceipt } from "#execution/tasks/render.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { AgentToolModelsConfig } from "#tools/agent-models.js";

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

const compiledSelfAgentWithModelInputSchema = builtinJsonSchema(
  objectSchema(
    {
      message: { description: "Self-contained instructions for the agent.", type: "string" },
      model: { description: "Model option key to run this agent with.", type: "string" },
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

export function createCompiledSubagentResumableTool(input: {
  readonly deferred?: boolean;
  readonly delegation: { readonly targets: Readonly<Record<string, CoreSubagentDefinition>> };
  readonly description: string;
  readonly dynamicAgentConfig?: DynamicSubagentAgentConfig;
  readonly target: string;
}) {
  const { deferred, delegation, description, dynamicAgentConfig, target } = input;
  return defineResumableTool<
    { readonly message?: string; readonly prompt?: string; readonly taskId?: string },
    {
      readonly childSessionId?: string;
      readonly holdsTurn: true;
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

export function createSelfAgentResumableTool(input: {
  readonly agentToolModels?: AgentToolModelsConfig;
  readonly deferred?: boolean;
  readonly description: string;
  readonly name: string;
  readonly resolveTarget: (modelOverride?: {
    readonly key: string;
    readonly layer?: HarnessLayer;
    readonly rawModel?: unknown;
  }) => CoreSubagentDefinition;
}) {
  const exposesModel = input.agentToolModels !== undefined;
  return defineResumableTool<
    {
      readonly message?: string;
      readonly model?: string;
      readonly prompt?: string;
      readonly taskId?: string;
    },
    {
      readonly childSessionId?: string;
      readonly holdsTurn: true;
      readonly keepTaskOpen: true;
      readonly name: string;
      readonly reuseTask?: true;
      readonly taskId: string;
      readonly taskKind: "agent";
    }
  >({
    ...(input.deferred === true && { visibility: "deferred" as const }),
    description: input.description,
    detaches: true,
    inputSchema: exposesModel ? compiledSelfAgentWithModelInputSchema : compiledSubagentInputSchema,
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
        throw new Error(`Subagent "${input.name}" requires a non-empty message.`);
      }
      const sessions = ctx.sessions;
      if (!sessions) throw new Error(`Tool "${input.name}" requires ctx.sessions.`);
      const taskName = taskId ?? ctx.callId;
      const existing = taskId !== undefined ? (await sessions.status(taskId))[0] : undefined;
      const reuseTask = existing !== undefined && existing.state !== "closed";
      const modelKey =
        typeof model === "string" && model.trim().length > 0 ? model.trim() : undefined;
      const staticOpt =
        modelKey !== undefined && input.agentToolModels?.kind === "static"
          ? input.agentToolModels.options.get(modelKey)
          : undefined;
      let modelOverride:
        | { readonly key: string; readonly layer?: HarnessLayer; readonly rawModel?: unknown }
        | undefined;
      if (modelKey !== undefined) {
        if (staticOpt !== undefined) {
          const sel = staticOpt.selection;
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
                : modelKey;
          modelOverride = {
            key: modelKey,
            layer: {
              id: `eve.agent-model-override:${modelKey}`,
              label: `agent model override (${modelKey})`,
              resolveModel: () => ({
                ...(typeof rawModel !== "string" &&
                  rawModel !== undefined && { model: rawModel as never }),
                reference: {
                  id: modelId,
                  ...(ctxTokens !== undefined && { contextWindowTokens: ctxTokens }),
                },
              }),
            },
            rawModel,
          };
        } else {
          modelOverride = { key: modelKey, rawModel: modelKey };
        }
      }
      const opened = await sessions.open(taskName, {
        agent: input.resolveTarget(modelOverride),
        onSettle: "manual",
        relayApprovals: "human",
        ...(modelKey !== undefined && { target: `${input.name}:${modelKey}` }),
      });
      await sessions.send(taskName, text);
      return {
        detach: {
          receipt: reuseTask
            ? renderTaskSentReceipt(taskName)
            : renderTaskReceipt({ id: taskName, resumable: true, tool: input.name }),
          state: {
            childSessionId: opened.childSessionId,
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
}

export function compiledSubagentTaskToolsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
): Harness {
  const entries = Object.entries(subagents);
  const delegation = { targets: subagents };
  const tools = Object.fromEntries(
    entries.map(([target, spec]) => [
      target,
      createCompiledSubagentResumableTool({
        deferred: spec.deferred,
        delegation,
        description: spec.description || `Delegate a task to the "${target}" subagent.`,
        target,
      }),
    ]),
  );
  return defineHarness({ tools });
}

import type { ModelMetadata } from "#compiler/model-catalog.js";
import { activeAlsContext } from "#context/container.js";
import {
  captureDynamicSlotBinding,
  serializeDynamicSlotBinding,
} from "#definitions/restore-dynamic.js";
import type { ResumableToolContext } from "#execution/core/tool-registration.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { renderTaskReceipt, renderUnknownTaskError } from "#execution/tasks/render.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import { resolveOpenAgentModel } from "#models/gateway-model-resolution.js";
import { selectionModel } from "#models/options.js";
import {
  InvalidRuntimeModelSelectionError,
  registerLiveRuntimeModel,
  resolveRuntimeModelSelection,
} from "#models/resolve-model.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import {
  EXPLICIT_REASONING_LEVELS,
  type AgentReasoningDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import {
  attachAgentToolModels,
  readAgentToolOrigin,
  readAgentToolStaticSource,
  type AgentToolModelsConfig,
} from "#tools/agent-models.js";
import type { ToolDefinition } from "#tools/definition.js";
import {
  AGENT_TOOL_DESCRIPTION,
  AGENT_TOOL_INPUT_SCHEMA,
  AGENT_TOOL_NAME,
  type AgentModelsToolInput,
  type AgentToolInput,
} from "#tools/framework/agent-contract.js";
import { frameworkTool } from "#tools/provided/framework-tool.js";
import { defineJsonSchema } from "#tools/schema.js";

const VALID_REASONING_LIST = ["provider-default", ...EXPLICIT_REASONING_LEVELS]
  .map((level) => JSON.stringify(level))
  .join(", ");

const EMPTY_MODEL_METADATA: () => Promise<ModelMetadata> = async () => ({
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
});

type AgentToolState = {
  readonly programCall?: true;
  readonly taskId: string;
  readonly toolName: string;
};

async function resolveModelOverride(
  toolRef: object,
  models: AgentToolModelsConfig | undefined,
  toolName: string,
  model: string | undefined,
  reasoning: AgentReasoningDefinition | undefined,
): Promise<{
  readonly model?: RuntimeModelReference;
  readonly reasoning?: AgentReasoningDefinition;
}> {
  if (reasoning !== undefined && !isAgentReasoningDefinition(reasoning)) {
    throw new Error(
      `Invalid reasoning effort ${JSON.stringify(reasoning)}. Expected one of ${VALID_REASONING_LIST}.`,
    );
  }
  if (models === undefined || model === undefined) {
    return reasoning === undefined ? {} : { reasoning };
  }
  const als = activeAlsContext();
  const modelMetadata = als?.get(SessionAgentKey)?.modelMetadata ?? EMPTY_MODEL_METADATA;

  if (models.kind === "static") {
    const option = models.options.get(model);
    if (option === undefined) {
      throw new Error(
        `The "${toolName}" tool has no model ${JSON.stringify(model)}. Use one of its agent({ models }) keys, or omit model to use the current model.`,
      );
    }
    let reference: RuntimeModelReference;
    let resolvedLiveModel: Awaited<ReturnType<typeof resolveRuntimeModelSelection>>["model"];
    try {
      ({ model: resolvedLiveModel, reference } = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata,
        selection: option.selection,
      }));
    } catch (error) {
      if (error instanceof InvalidRuntimeModelSelectionError) {
        throw new Error(
          `The "${toolName}" tool could not resolve its model "${option.key}": ${toErrorMessage(error)}`,
        );
      }
      throw error;
    }
    const referenceWithLive: RuntimeModelReference =
      resolvedLiveModel !== undefined && typeof resolvedLiveModel !== "string"
        ? { ...reference, liveModelId: registerLiveRuntimeModel(resolvedLiveModel) }
        : reference;
    if (typeof selectionModel(option.selection) === "string") {
      return { model: referenceWithLive, ...(reasoning !== undefined && { reasoning }) };
    }
    const origin = readAgentToolOrigin(toolRef);
    if (origin !== undefined && als !== undefined) {
      const dynamicBinding = serializeDynamicSlotBinding(
        captureDynamicSlotBinding(als, origin.slotScope),
      );
      return {
        model: {
          ...referenceWithLive,
          dynamicBinding,
          dynamicSlotScope: origin.slotScope,
          dynamicToolName: origin.toolName,
          source: {
            exportName: origin.exportName ?? "default",
            logicalPath: origin.logicalPath,
            sourceId: origin.sourceId,
            sourceKind: "module",
          },
          sourceModelOption: option.key,
        },
        ...(reasoning !== undefined && { reasoning }),
      };
    }
    const staticSource = readAgentToolStaticSource(toolRef);
    return {
      model: {
        ...referenceWithLive,
        ...(staticSource !== undefined && { source: staticSource }),
        sourceModelOption: option.key,
      },
      ...(reasoning !== undefined && { reasoning }),
    };
  }

  const resolved = await resolveOpenAgentModel({
    model,
    modelMetadata,
    reasoning,
    toolName,
  });
  if (models.kind === "any") {
    return { model: resolved };
  }
  const origin = readAgentToolOrigin(toolRef);
  if (origin !== undefined && als !== undefined) {
    const dynamicBinding = serializeDynamicSlotBinding(
      captureDynamicSlotBinding(als, origin.slotScope),
    );
    return {
      model: {
        ...resolved,
        dynamicBinding,
        dynamicSlotScope: origin.slotScope,
        dynamicToolName: origin.toolName,
        source: {
          exportName: origin.exportName ?? "default",
          logicalPath: origin.logicalPath,
          sourceId: origin.sourceId,
          sourceKind: "module",
        },
        sourceModelResolver: true,
      },
    };
  }
  const staticSource = readAgentToolStaticSource(toolRef);
  return {
    model: {
      ...resolved,
      ...(staticSource !== undefined && { source: staticSource }),
      sourceModelResolver: true,
    },
  };
}

function buildModelsInputSchema(models: AgentToolModelsConfig) {
  const isStatic = models.kind === "static";
  const properties: Record<string, JsonObject> = {
    message: {
      type: "string",
      description: "The message to send to the agent, with everything it needs to do the work.",
    },
    model: isStatic
      ? {
          type: "string",
          enum: [...models.options.keys()],
          description: `Model for a new task. Omit it to use your current model. When continuing a task, omit it or use the task's original model. Models:\n${[
            ...models.options.values(),
          ]
            .map((option) => `${JSON.stringify(option.key)}: ${option.description}`)
            .join("\n")}`,
        }
      : {
          type: "string",
          description:
            'AI Gateway model ID or model name for a new task (for example, "anthropic/claude-opus-5.5" or "opus 5.5"). Omit it to use your current model. Omit it when continuing a task.',
        },
    [TASK_ID_INPUT]: {
      type: "string",
      minLength: 1,
      description:
        "Task id from an earlier call's receipt to continue or steer that task instead of starting a new one.",
    },
  };
  if (!isStatic) {
    properties.reasoning = {
      type: "string",
      enum: [...EXPLICIT_REASONING_LEVELS],
      description:
        "Reasoning effort for a new task. Omit it for the default reasoning effort. Omit it when continuing a task.",
    };
  }
  return defineJsonSchema<AgentModelsToolInput>({
    type: "object",
    properties,
    required: ["message"],
    additionalProperties: false,
  });
}

function buildDescription(models: AgentToolModelsConfig | undefined): string {
  if (models === undefined) return AGENT_TOOL_DESCRIPTION;
  const isStatic = models.kind === "static";
  return [
    `Delegate an independent, self-contained subtask to a copy of yourself, optionally on another model${isStatic ? "" : " or reasoning effort"}.`,
    "Prefer doing routine file reads, targeted edits, and test runs directly; delegate only when isolated exploration, a different model, or genuinely independent work saves effort.",
    `A task keeps the model${isStatic ? "" : " and reasoning effort"} it started with.`,
    "Specify the goal, expected output, and whether it may edit files (if so, give it a non-overlapping scope).",
  ].join(" ");
}

export function createAgentResumableTool(
  models?: undefined,
): ToolDefinition<AgentToolInput, JsonValue>;
export function createAgentResumableTool(
  models: AgentToolModelsConfig,
): ToolDefinition<AgentModelsToolInput, JsonValue>;
export function createAgentResumableTool(
  models?: AgentToolModelsConfig,
): ToolDefinition<AgentToolInput, JsonValue> | ToolDefinition<AgentModelsToolInput, JsonValue> {
  const inputSchema =
    models === undefined ? AGENT_TOOL_INPUT_SCHEMA : buildModelsInputSchema(models);
  const description = buildDescription(models);

  const ref: { tool?: object } = {};

  const created = frameworkTool(
    defineResumableTool<AgentModelsToolInput, AgentToolState, JsonValue>({
      availableInSubagents: false,
      builtinId: "eve:agent",
      description,
      detaches: true,
      inputSchema,
      onCancel: async (state, ctx) => {
        const taskId = state?.taskId;
        if (taskId !== undefined && ctx.sessions !== undefined) {
          await ctx.sessions.cancel(taskId);
          await ctx.sessions.close(taskId);
        }
      },
      onSteer: "keep",
      resume: async (state, ev, ctx) => {
        const childEv = ev.kind === "child" ? ev.childEvents[0] : undefined;
        if (childEv === undefined || childEv.kind === "failed") {
          await ctx.sessions?.close(state.taskId);
          return {
            done: `The agent's turn failed: ${childEv?.error ?? "Subagent failed."}\nThis task has ended; to retry, call ${state.toolName} without taskId.`,
            isError: true,
          };
        }
        if (childEv.kind === "cancelled") {
          await ctx.sessions?.close(state.taskId);
          return {
            done: `The agent's turn was cancelled before it finished, so it has no result.\nThis task has ended; to retry, call ${state.toolName} without taskId.`,
            isError: true,
          };
        }
        if (state.programCall === true) {
          await ctx.sessions?.close(state.taskId);
        }
        return { done: childEv.output ?? "" };
      },
      start: async (input, ctx: ResumableToolContext) => {
        const toolName = ctx.toolName ?? AGENT_TOOL_NAME;
        const sessions = ctx.sessions;
        if (sessions === undefined) {
          throw new Error(`Tool "${toolName}" requires ctx.sessions.`);
        }
        if (input.taskId !== undefined) {
          const targetTaskId = input.taskId;
          const [existing] = await sessions.status(targetTaskId);
          if (
            existing === undefined ||
            existing.state === "closed" ||
            existing.state === "failed" ||
            existing.state === "cancelled"
          ) {
            return {
              done: renderUnknownTaskError(targetTaskId, toolName),
              isError: true,
            };
          }
          const lockedModel =
            typeof existing.metadata?.model === "string" ? existing.metadata.model : undefined;
          const lockedReasoning =
            typeof existing.metadata?.reasoning === "string"
              ? existing.metadata.reasoning
              : undefined;
          const isIdle = existing.state === "idle" || existing.state === "completed";
          if (input.model !== undefined && input.model !== lockedModel) {
            if (isIdle) {
              await sessions.close(targetTaskId);
              return {
                done: "An agent task keeps the model it started with. This task has ended; start a new task to use another model.",
                isError: true,
              };
            }
            return {
              done: "An agent task keeps the model it started with. Wait for the task to finish or start a new task to use another model.",
              isError: true,
            };
          }
          if (input.reasoning !== undefined && input.reasoning !== lockedReasoning) {
            if (isIdle) {
              await sessions.close(targetTaskId);
              return {
                done: "An agent task keeps the reasoning effort it started with. This task has ended; start a new task to use another reasoning effort.",
                isError: true,
              };
            }
            return {
              done: "An agent task keeps the reasoning effort it started with. Wait for the task to finish or start a new task to use another reasoning effort.",
              isError: true,
            };
          }
          if (!isIdle) {
            try {
              await sessions.send(targetTaskId, input.message);
            } catch (error) {
              return { done: toErrorMessage(error), isError: true };
            }
            return {
              done: `Sent steering message to running task ${targetTaskId}. Its result will be delivered when the task finishes.`,
            };
          }
          await sessions.send(targetTaskId, input.message);
          if (ctx.programCall === true) {
            return { state: { taskId: targetTaskId, toolName }, wait: { child: [targetTaskId] } };
          }
          return {
            detach: {
              keepTaskOpen: true,
              receipt: renderTaskReceipt({
                id: targetTaskId,
                resumable: true,
                tool: toolName,
              }),
              state: { taskId: targetTaskId, toolName },
              taskId: targetTaskId,
              taskKind: "agent",
              wait: { child: [targetTaskId] },
            },
          };
        }

        const taskId = `${toolName}-${ctx.callId}`;
        let override: {
          readonly model?: RuntimeModelReference;
          readonly reasoning?: AgentReasoningDefinition;
        };
        try {
          override = await resolveModelOverride(
            ref.tool ?? created,
            models,
            toolName,
            input.model,
            input.reasoning,
          );
        } catch (error) {
          return { done: toErrorMessage(error), isError: true };
        }
        const metadata: JsonObject = {
          ...(input.model !== undefined && { model: input.model }),
          ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
        };
        await sessions.open(taskId, {
          agent: AGENT_TOOL_NAME,
          ...(Object.keys(metadata).length > 0 && { metadata }),
          ...(override.model !== undefined && { model: override.model }),
          onSettle: "deliver",
          ...(override.reasoning !== undefined && { reasoning: override.reasoning }),
          relayApprovals: "human",
          resumable: ctx.programCall !== true,
          toolName,
        });
        await sessions.send(taskId, input.message);
        if (ctx.programCall === true) {
          return {
            state: { programCall: true, taskId, toolName },
            wait: { child: [taskId] },
          };
        }
        return {
          detach: {
            keepTaskOpen: true,
            receipt: renderTaskReceipt({
              id: taskId,
              resumable: true,
              tool: toolName,
            }),
            state: { taskId, toolName },
            taskId,
            taskKind: "agent",
            wait: { child: [taskId] },
          },
        };
      },
    }),
  );

  ref.tool = created;
  return models === undefined ? created : attachAgentToolModels(created, models);
}

/**
 * The framework `agent` tool, which lets the agent delegate a focused subtask to a copy of itself
 * running as a child session. Only root sessions receive it.
 */
export const agent: ToolDefinition<AgentToolInput, JsonValue> = createAgentResumableTool();

export default agent;

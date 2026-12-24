import { activeAlsContext, type AlsContext } from "#context/container.js";
import {
  captureDynamicSlotBinding,
  serializeDynamicSlotBinding,
} from "#definitions/restore-dynamic.js";
import type { ChildSessionsPort } from "#execution/core/sessions-port.js";
import type { ResumableToolContext, ToolTransition } from "#execution/core/tool-registration.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import {
  AGENT_SERVE_TOOL_DESCRIPTION,
  renderTaskReceipt,
  renderUnknownTaskError,
  TASK_ID_INPUT_DESCRIPTION,
} from "#execution/tasks/render.js";
import { agentCallLabel } from "#execution/tasks/task-id-input.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import { registerLiveRuntimeModel } from "#models/resolve-model.js";
import { TASK_ID_INPUT, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import {
  EXPLICIT_REASONING_LEVELS,
  type AgentReasoningDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import {
  attachAgentToolModels,
  EMPTY_AGENT_MODEL_METADATA,
  readAgentToolOrigin,
  readAgentToolStaticSource,
  resolveAgentToolModelsOverride,
  type AgentToolModelsConfig,
} from "#tools/agent-models.js";
import type { ToolDefinition } from "#tools/definition.js";
import {
  AGENT_TOOL_DESCRIPTION,
  AGENT_TOOL_INPUT_SCHEMA,
  AGENT_TOOL_NAME,
  programCallOutputSchema,
  type AgentModelsToolInput,
  type AgentToolInput,
} from "#tools/framework/agent-contract.js";
import { frameworkTool } from "#tools/provided/framework-tool.js";
import { defineJsonSchema } from "#tools/schema.js";

const VALID_REASONING_LIST = ["provider-default", ...EXPLICIT_REASONING_LEVELS]
  .map((level) => JSON.stringify(level))
  .join(", ");

const TASK_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

function deterministicTaskId(toolName: string, callId: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < callId.length; i += 1) {
    const code = callId.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  let suffix = "";
  let bits = (BigInt(h1) << 32n) | BigInt(h2);
  for (let i = 0; i < 8; i += 1) {
    suffix += TASK_ID_ALPHABET[Number(bits & 31n)]!;
    bits >>= 5n;
  }
  return `${toolName}-${suffix}`;
}

type AgentToolState = {
  readonly programCall?: true;
  readonly taskId: string;
  readonly toolName: string;
};

function attachAgentModelSource(
  toolRef: object,
  als: AlsContext | undefined,
  reference: RuntimeModelReference,
  marker: { readonly sourceModelOption: string } | { readonly sourceModelResolver: true },
): RuntimeModelReference {
  const origin = readAgentToolOrigin(toolRef);
  if (origin !== undefined && als !== undefined) {
    const dynamicBinding = serializeDynamicSlotBinding(
      captureDynamicSlotBinding(als, origin.slotScope),
    );
    return {
      ...reference,
      dynamicBinding,
      dynamicSlotScope: origin.slotScope,
      dynamicToolName: origin.toolName,
      source: {
        exportName: origin.exportName ?? "default",
        logicalPath: origin.logicalPath,
        sourceId: origin.sourceId,
        sourceKind: "module",
      },
      ...marker,
    };
  }
  const staticSource = readAgentToolStaticSource(toolRef);
  return {
    ...reference,
    ...(staticSource !== undefined && { source: staticSource }),
    ...marker,
  };
}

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
  const modelMetadata = als?.get(SessionAgentKey)?.modelMetadata ?? EMPTY_AGENT_MODEL_METADATA;
  return await resolveAgentToolModelsOverride({
    attachSource: (reference, marker) => attachAgentModelSource(toolRef, als, reference, marker),
    model,
    modelMetadata,
    models,
    reasoning,
    registerLiveModel: registerLiveRuntimeModel,
    toolName,
  });
}

async function rejectLockedField(
  sessions: ChildSessionsPort,
  taskId: string,
  isIdle: boolean,
  label: string,
): Promise<ToolTransition<AgentToolState, JsonValue>> {
  if (isIdle) {
    await sessions.close(taskId);
    return {
      done: `An agent task keeps the ${label} it started with. This task has ended; start a new task to use another ${label}.`,
      isError: true,
    };
  }
  return {
    done: `An agent task keeps the ${label} it started with. Wait for the task to finish or start a new task to use another ${label}.`,
    isError: true,
  };
}

function handoffAgentTask(
  taskId: string,
  toolName: string,
  programCall: boolean,
  closeOnSettle: boolean,
): ToolTransition<AgentToolState, JsonValue> {
  const state: AgentToolState = {
    ...(closeOnSettle && { programCall: true as const }),
    taskId,
    toolName,
  };
  if (programCall) {
    return { state, wait: { child: [taskId] } };
  }
  return {
    detach: {
      keepTaskOpen: true,
      receipt: renderTaskReceipt({ id: taskId, resumable: true, tool: toolName }),
      state,
      taskId,
      taskKind: "agent",
      wait: { child: [taskId] },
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
      description: TASK_ID_INPUT_DESCRIPTION,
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
  const base =
    models === undefined
      ? AGENT_TOOL_DESCRIPTION
      : [
          `Delegate an independent, self-contained subtask to a copy of yourself, optionally on another model${models.kind === "static" ? "" : " or reasoning effort"}.`,
          "Prefer doing routine file reads, targeted edits, and test runs directly; delegate only when isolated exploration, a different model, or genuinely independent work saves effort.",
          `A task keeps the model${models.kind === "static" ? "" : " and reasoning effort"} it started with.`,
          "Specify the goal, expected output, and whether it may edit files (if so, give it a non-overlapping scope).",
        ].join(" ");
  return `${base} ${AGENT_SERVE_TOOL_DESCRIPTION}`;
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
      label: { start: (input) => agentCallLabel(AGENT_TOOL_NAME, input) },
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
          const ownedByTool =
            existing !== undefined &&
            existing.target === AGENT_TOOL_NAME &&
            existing.resumable === true &&
            (existing.toolName === undefined || existing.toolName === toolName);
          if (
            !ownedByTool ||
            existing.state === "closed" ||
            existing.state === "failed" ||
            existing.state === "cancelled"
          ) {
            return {
              done: {
                code: UNKNOWN_TASK_CODE,
                message: renderUnknownTaskError(targetTaskId, toolName),
              },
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
            return await rejectLockedField(sessions, targetTaskId, isIdle, "model");
          }
          if (input.reasoning !== undefined && input.reasoning !== lockedReasoning) {
            return await rejectLockedField(sessions, targetTaskId, isIdle, "reasoning effort");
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
          return handoffAgentTask(targetTaskId, toolName, ctx.programCall === true, false);
        }

        const taskId = deterministicTaskId(toolName, ctx.callId);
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
        const outputSchema = programCallOutputSchema(ctx.programCall, input);
        await sessions.open(taskId, {
          agent: AGENT_TOOL_NAME,
          ...(Object.keys(metadata).length > 0 && { metadata }),
          ...(override.model !== undefined && { model: override.model }),
          onSettle: "deliver",
          ...(outputSchema !== undefined && { outputSchema }),
          ...(override.reasoning !== undefined && { reasoning: override.reasoning }),
          relayApprovals: "human",
          resumable: ctx.programCall !== true,
          toolName,
        });
        await sessions.send(taskId, input.message);
        return handoffAgentTask(
          taskId,
          toolName,
          ctx.programCall === true,
          ctx.programCall === true,
        );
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

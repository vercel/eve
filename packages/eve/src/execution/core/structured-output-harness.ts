import { coreToolDefinition } from "#definitions/harness/context.js";
import type { HarnessLayer, HarnessStack } from "#definitions/harness/stack.js";
import { defineTool } from "#embed/bare-core-agent.js";
import type { BackgroundTasksPort, HarnessSession } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import {
  defineHarness,
  HARNESS_STAGE,
  MODEL_ONLY_NEXT_STAGE,
  type Harness,
  type HarnessDefinition,
} from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { defineJsonSchema } from "#tools/schema.js";

const DEFAULT_TOOL_NAME = "structured_reply";
const DEFAULT_MAX_RETRIES = 2;
const FRAMEWORK_TOOL = Symbol.for("eve.framework-tool");
const REPLY_TOOL_DESCRIPTION =
  "Reply with your final answer in the required structure by calling this tool. Call it when you are done, as your final step; do not answer in prose.";

export interface StructuredOutputHarnessOptions {
  readonly maxRetries?: number;
  readonly toolName?: string;
}

export const OUTPUT_SCHEMA_NOT_FULFILLED = {
  code: "OUTPUT_SCHEMA_NOT_FULFILLED",
  message: "The agent could not produce a result matching the requested schema.",
} as const;

export function missingStructuredOutputNotice(toolName: string): string {
  return `Your reply wasn't delivered because text doesn't reach the caller on this turn. Call ${toolName} with your final answer in the required structure. Do not repeat completed work and do not mention this notice.`;
}

function structuredReplyTool(
  schema: JsonObject,
  options?: {
    readonly backgroundTasks?: BackgroundTasksPort;
    readonly checkWorkingTasks?: () => readonly string[];
    readonly framework?: boolean;
  },
) {
  const toolSchema = defineJsonSchema(schema);
  const tool = defineTool({
    description: REPLY_TOOL_DESCRIPTION,
    endsTurn: true,
    execute: async (value) => {
      const working = options?.checkWorkingTasks?.() ?? [];
      if (working.length > 0) {
        throw new Error(
          options?.backgroundTasks?.workingError(working) ??
            `Cannot give final reply while tasks are still working: ${working.join(", ")}.`,
        );
      }
      return value as JsonValue;
    },
    inputSchema: toolSchema,
    label: false,
    outputSchema: toolSchema,
  });
  if (options?.framework === true) {
    Object.defineProperty(tool, FRAMEWORK_TOOL, { enumerable: true, value: true });
  }
  return tool;
}

function structuredOutputNext(
  toolName: string,
  maxRetries: number,
): NonNullable<HarnessDefinition["next"]> {
  const missingNotice = missingStructuredOutputNotice(toolName);
  return Object.assign(
    async (
      ctx: Parameters<NonNullable<HarnessDefinition["next"]>>[0],
      below: Parameters<NonNullable<HarnessDefinition["next"]>>[1],
    ) => {
      const action = await below();
      if (ctx.reason !== "model") return action;
      const replyCalls = (ctx.lastStep?.toolCalls ?? []).filter((call) => call.tool === toolName);
      const replyCallIds = new Set(
        replyCalls.flatMap((call) => (call.callId !== undefined ? [call.callId] : [])),
      );
      const delivered =
        replyCallIds.size > 0
          ? [...ctx.calls]
              .reverse()
              .find(
                (call) =>
                  call.tool === toolName &&
                  call.status === "completed" &&
                  replyCallIds.has(call.callId),
              )
          : undefined;
      if (delivered !== undefined && !("wait" in action) && !("fail" in action)) {
        return { settle: { value: delivered.output as JsonValue } };
      }
      if (!("settle" in action)) return action;
      if (ctx.lastStep?.finishReason !== "length" && ctx.continuations < maxRetries) {
        return {
          model: {
            message: {
              content: missingNotice,
              kind: "execution.retry" as const,
              ...(ctx.turn?.id !== undefined && { metadata: { "eve.turn": ctx.turn.id } }),
              role: "user" as const,
            },
          },
        };
      }
      return { fail: OUTPUT_SCHEMA_NOT_FULFILLED };
    },
    { [MODEL_ONLY_NEXT_STAGE]: true as const },
  );
}

export function structuredOutputHarness(
  schema: JsonObject,
  options?: StructuredOutputHarnessOptions,
): Harness {
  const toolName = options?.toolName ?? DEFAULT_TOOL_NAME;
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  return defineHarness({
    next: structuredOutputNext(toolName, maxRetries),
    provideTools: {
      [toolName]: structuredReplyTool(schema),
    },
  });
}

const dynamicOutputStacks = new WeakMap<HarnessStack, WeakMap<JsonObject, HarnessStack>>();

function outputSchemaLayer(
  schema: JsonObject,
  backgroundTasks?: BackgroundTasksPort,
): HarnessLayer {
  return {
    definition: {
      next: structuredOutputNext(REPLY_TOOL_NAME, DEFAULT_MAX_RETRIES),
    },
    id: "eve.output-schema",
    label: "structured output",
    resolveTools: async (run, below) => {
      const lower = await below();
      const entries = new Map(lower.entries);
      entries.set(REPLY_TOOL_NAME, {
        definition: coreToolDefinition(
          REPLY_TOOL_NAME,
          structuredReplyTool(schema, {
            backgroundTasks,
            checkWorkingTasks: () => {
              const session = run.where.step?.session;
              return session?.state === undefined
                ? []
                : (backgroundTasks?.workingTaskIds(session as HarnessSession) ?? []);
            },
            framework: true,
          }),
        ),
        source: "eve.output-schema",
      });
      return { ...lower, entries };
    },
  };
}

export function withOutputSchemaLayer(
  stack: HarnessStack,
  schema: JsonObject | undefined,
  backgroundTasks?: BackgroundTasksPort,
): HarnessStack {
  if (schema === undefined) return stack;
  let bySchema = dynamicOutputStacks.get(stack);
  if (bySchema === undefined) {
    bySchema = new WeakMap();
    dynamicOutputStacks.set(stack, bySchema);
  }
  const cached = backgroundTasks === undefined ? bySchema.get(schema) : undefined;
  if (cached !== undefined) return cached;
  const catalogIndex = stack.layers.findIndex(
    (layer) => layer.id === "eve.catalog" || layer.id === "eve.tools.runtime",
  );
  const insertAt = catalogIndex === -1 ? 0 : catalogIndex + 1;
  const layers = [
    ...stack.layers.slice(0, insertAt),
    outputSchemaLayer(schema, backgroundTasks),
    ...stack.layers.slice(insertAt),
  ];
  const next: HarnessStack = {
    ...stack,
    activeStages: stack.activeStages | HARNESS_STAGE.next,
    layers,
  };
  if (backgroundTasks === undefined) bySchema.set(schema, next);
  return next;
}

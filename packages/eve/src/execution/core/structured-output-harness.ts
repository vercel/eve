import { structuredReplyTool } from "#definitions/harness/context.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { defineHarness, type Harness, type HarnessDefinition } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { validateJsonSchema } from "#tools/json-schema-validator.js";

const DEFAULT_TOOL_NAME = "structured_reply";
const DEFAULT_MAX_RETRIES = 2;

/** Options for {@link createStructuredOutputHarness}. */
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

function structuredOutputNext(
  toolName: string,
  maxRetries: number,
  perTurn: boolean,
  fixedSchema?: JsonObject,
): NonNullable<HarnessDefinition["next"]> {
  const missingNotice = missingStructuredOutputNotice(toolName);
  return async (ctx, below) => {
    const action = await below();
    const activeSchema = perTurn ? ctx.turn?.outputSchema : fixedSchema;
    if (
      ctx.reason === "input" &&
      activeSchema !== undefined &&
      !("fail" in action) &&
      !("cancel" in action) &&
      validateJsonSchema(activeSchema) !== undefined
    ) {
      return { fail: OUTPUT_SCHEMA_NOT_FULFILLED };
    }
    if (
      (ctx.reason !== "model" && ctx.reason !== "tasks") ||
      (perTurn && ctx.turn?.outputSchema === undefined)
    ) {
      return action;
    }
    const replyCalls = (ctx.lastStep?.toolCalls ?? []).filter((call) => call.tool === toolName);
    const replyCallIds = new Set(
      replyCalls.flatMap((call) => (call.callId !== undefined ? [call.callId] : [])),
    );
    const delivered =
      ctx.lastStep === undefined
        ? [...ctx.calls]
            .reverse()
            .find((call) => call.tool === toolName && call.status === "completed")
        : replyCallIds.size > 0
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
  };
}

/** Default structured-output harness included in {@link defaultCoreHarness}. */
export const defaultStructuredOutputHarness: Harness = /*#__PURE__*/ defineHarness({
  next: structuredOutputNext(REPLY_TOOL_NAME, DEFAULT_MAX_RETRIES, true),
});

/** Creates a harness that enforces final structured output delivery via a dedicated tool. */
export function createStructuredOutputHarness(
  schema: JsonObject,
  options?: StructuredOutputHarnessOptions,
): Harness {
  const toolName = options?.toolName ?? DEFAULT_TOOL_NAME;
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  return defineHarness({
    next: structuredOutputNext(toolName, maxRetries, false, schema),
    tools: {
      [toolName]: structuredReplyTool(schema),
    },
  });
}

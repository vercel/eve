import { builtinJsonSchema } from "#embed/builtin-schema.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import {
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
  ASK_QUESTION_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  PORTABLE_BUILTIN_TOOL,
  SLEEP_OUTPUT_SCHEMA_DATA,
  SLEEP_SCHEMA,
  SLEEP_TOOL_DESCRIPTION,
  sleepDurationMs,
  toInterruptibleToolModelOutput,
} from "#tools/schema.js";
import type { ToolDefinition } from "#tools/definition.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

export { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";

export const DEFAULT_ASK_QUESTION = /*#__PURE__*/ defineBuiltinDurableTool<{
  readonly question: string;
  readonly options?: readonly {
    readonly id?: string;
    readonly label: string;
    readonly description: string;
  }[];
}>({
  description: ASK_QUESTION_TOOL_DESCRIPTION,
  inputSchema: /*#__PURE__*/ builtinJsonSchema(ASK_QUESTION_SCHEMA, (value) => {
    if (!isObject(value) || !Array.isArray(value.options)) return undefined;
    const labels = value.options.map((o) => (isObject(o) ? o.label : undefined));
    if (new Set(labels).size !== labels.length) return "Option labels must be unique.";
    const ids = value.options.map((o) =>
      isObject(o) ? (typeof o.id === "string" ? o.id : o.label) : undefined,
    );
    return new Set(ids).size !== ids.length ? "Option ids must be unique." : undefined;
  }),
  onSteer: "cancel",
  outputSchema: /*#__PURE__*/ builtinJsonSchema(ASK_QUESTION_OUTPUT_SCHEMA_DATA),
  run: async ({ options, question }, ctx): Promise<JsonValue> => {
    const a = await ctx.ask({
      allowFreeform: true,
      ...(options && {
        options: options.map((o) => ({
          description: o.description,
          id: o.id ?? o.label,
          label: o.label,
        })),
      }),
      prompt: question,
    });
    if (a.unavailable === true) return { status: "unavailable" };
    if (a.expired === true) return { status: "expired" };
    const chosen = options?.find((o) => (o.id ?? o.label) === a.optionId);
    return {
      answer: a.text ?? (chosen !== undefined ? (chosen.id ?? chosen.label) : a.optionId) ?? "",
      status: "answered",
    };
  },
  toModelOutput: toInterruptibleToolModelOutput,
});

export const DEFAULT_SLEEP = /*#__PURE__*/ defineBuiltinDurableTool<{ readonly seconds: number }>({
  description: SLEEP_TOOL_DESCRIPTION,
  inputSchema: /*#__PURE__*/ builtinJsonSchema(SLEEP_SCHEMA, (value) =>
    isObject(value) && typeof value.seconds === "number" && Number.isFinite(value.seconds)
      ? undefined
      : "Expected finite number",
  ),
  onSteer: "cancel",
  outputSchema: /*#__PURE__*/ builtinJsonSchema(SLEEP_OUTPUT_SCHEMA_DATA),
  run: async ({ seconds }, ctx) => {
    await ctx.sleep(sleepDurationMs(seconds));
    return { waitedSeconds: seconds };
  },
  toModelOutput: toInterruptibleToolModelOutput,
});

export const DEFAULT_CORE_TOOLS = {
  ask_question: DEFAULT_ASK_QUESTION,
  sleep: DEFAULT_SLEEP,
} as const;

export function lowerPortableTool(
  toolName: string,
  entry: unknown,
): ToolDefinition<any, any> | undefined {
  if (isObject(entry)) {
    const marker = Reflect.get(entry, PORTABLE_BUILTIN_TOOL);
    if (marker === "ask_question") return DEFAULT_ASK_QUESTION;
    if (marker === "sleep") return DEFAULT_SLEEP;
  }
  if (isWorkflowToolDefinition(entry)) {
    throw new Error(
      `Tool "${toolName}" uses defineWorkflowTool(), which requires the Workflow runtime (eve dev / eve start). In createAgent(), define ordinary tools with defineTool().`,
    );
  }
  return undefined;
}

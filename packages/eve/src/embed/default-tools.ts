import { builtinJsonSchema } from "#embed/builtin-schema.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import {
  ASK_QUESTION_BASE_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  SLEEP_BASE_SCHEMA,
  SLEEP_TOOL_DESCRIPTION,
  sleepDurationMs,
  toInterruptibleToolModelOutput,
} from "#tools/schema.js";

export { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";

export const DEFAULT_ASK_QUESTION = /*#__PURE__*/ defineBuiltinDurableTool<{
  readonly question: string;
  readonly options?: readonly { readonly label: string; readonly description?: string }[];
}>({
  description: ASK_QUESTION_TOOL_DESCRIPTION,
  inputSchema: /*#__PURE__*/ builtinJsonSchema(ASK_QUESTION_BASE_SCHEMA),
  onSteer: "cancel",
  run: async ({ options, question }, ctx): Promise<JsonValue> => {
    const a = await ctx.ask({
      allowFreeform: true,
      ...(options && {
        options: options.map((o, i) => ({
          id: `opt_${i}`,
          label: o.label,
          ...(o.description && { description: o.description }),
        })),
      }),
      prompt: question,
    });
    if (a.unavailable === true) return { status: "unavailable" };
    const chosen = options?.find((_o, i) => `opt_${i}` === a.optionId);
    return { answer: a.text ?? chosen?.label ?? a.optionId ?? "", status: "answered" };
  },
  toModelOutput: toInterruptibleToolModelOutput,
});

export const DEFAULT_SLEEP = /*#__PURE__*/ defineBuiltinDurableTool<{ readonly seconds: number }>({
  description: SLEEP_TOOL_DESCRIPTION,
  inputSchema: /*#__PURE__*/ builtinJsonSchema(SLEEP_BASE_SCHEMA, (value) =>
    isObject(value) && typeof value.seconds === "number" && Number.isFinite(value.seconds)
      ? undefined
      : "Expected finite number",
  ),
  onSteer: "cancel",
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

export const defaultToolsHarness: Harness = /*#__PURE__*/ defineHarness({
  provideTools: DEFAULT_CORE_TOOLS,
});

export const defaultToolsExcluding = (
  excluded: ReadonlySet<string>,
): readonly (readonly [string, ToolDefinition<any, any>])[] =>
  Object.entries(DEFAULT_CORE_TOOLS).filter(([name]) => !excluded.has(name));

export function defaultToolsHarnessExcluding(excluded: ReadonlySet<string>): Harness | undefined {
  const remaining = defaultToolsExcluding(excluded);
  return remaining.length === 0
    ? undefined
    : remaining.length === 2
      ? defaultToolsHarness
      : defineHarness({ provideTools: Object.fromEntries(remaining) });
}

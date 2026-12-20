import { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";

export { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";

const ASK_QUESTION_DESCRIPTION = [
  "Ask the user a question and wait for the answer. Use this only when you cannot make good progress without the user's input: to choose between materially different approaches, fill in a missing requirement, or confirm something risky or irreversible. Do not ask for information you can find with your other tools, and do not ask the user to confirm routine steps.",
  "",
  "Usage:",
  "- Ask one focused question that includes the context needed to answer it.",
  '- For a decision, offer 2-3 mutually exclusive options. Put the option you recommend first and end its label with "(Recommended)".',
  '- Do not add an "Other" option; the user can always type their own answer.',
  "- The result's `answer` is the chosen option's label or the user's own words.",
  "- If the question stopped early because a new message arrived, respond to that message instead.",
  '- If the status is "unavailable", no one can answer in this session; continue with your best judgment and state the assumption you made.',
].join("\n");

const INTERRUPTED_MODEL_TEXT =
  "Interrupted: the user sent a new message. Respond to that message instead.";

function toInterruptibleModelOutput(output: JsonValue) {
  return isObject(output) && output.interrupted === true
    ? { type: "text" as const, value: INTERRUPTED_MODEL_TEXT }
    : { type: "json" as const, value: output };
}

export const DEFAULT_ASK_QUESTION = /*#__PURE__*/ defineBuiltinDurableTool<{
  readonly question: string;
  readonly options?: readonly { readonly label: string; readonly description?: string }[];
}>({
  description: ASK_QUESTION_DESCRIPTION,
  inputSchema: /*#__PURE__*/ builtinJsonSchema(
    objectSchema(
      {
        options: {
          items: objectSchema(
            { description: { type: "string" }, label: { minLength: 1, type: "string" } },
            ["label"],
          ),
          maxItems: 3,
          minItems: 2,
          type: "array",
        },
        question: { minLength: 1, type: "string" },
      },
      ["question"],
    ),
  ),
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
  toModelOutput: toInterruptibleModelOutput,
});

export const DEFAULT_SLEEP = /*#__PURE__*/ defineBuiltinDurableTool<{ readonly seconds: number }>({
  description: "Wait for a number of seconds before continuing.",
  inputSchema: /*#__PURE__*/ builtinJsonSchema(
    objectSchema({ seconds: { exclusiveMinimum: 0, type: "number" } }, ["seconds"]),
    (value) =>
      isObject(value) && typeof value.seconds === "number" && Number.isFinite(value.seconds)
        ? undefined
        : "Expected finite number",
  ),
  onSteer: "cancel",
  run: async ({ seconds }, ctx) => {
    await ctx.sleep(Math.round(seconds * 1000));
    return { waitedSeconds: seconds };
  },
  toModelOutput: toInterruptibleModelOutput,
});

export const DEFAULT_CORE_TOOLS = {
  ask_question: DEFAULT_ASK_QUESTION,
  sleep: DEFAULT_SLEEP,
} as const;

export const defaultToolsHarness: Harness = /*#__PURE__*/ defineHarness({
  provideTools: DEFAULT_CORE_TOOLS,
});

export function defaultToolsExcluding(
  excluded: ReadonlySet<string>,
): readonly (readonly [string, ToolDefinition<any, any>])[] {
  return Object.entries(DEFAULT_CORE_TOOLS).filter(([name]) => !excluded.has(name));
}

export function defaultToolsHarnessExcluding(excluded: ReadonlySet<string>): Harness | undefined {
  const remaining = defaultToolsExcluding(excluded);
  if (remaining.length === 0) return undefined;
  return remaining.length === Object.keys(DEFAULT_CORE_TOOLS).length
    ? defaultToolsHarness
    : defineHarness({ provideTools: Object.fromEntries(remaining) });
}

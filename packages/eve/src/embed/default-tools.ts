import {
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import { defineJsonSchema, type ToolSchema } from "#tools/schema.js";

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

export function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { properties, required: [...required], type: "object" };
}

function projectKnown(schema: unknown, value: unknown): unknown {
  if (Array.isArray(value) && isObject(schema) && isObject(schema.items)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return value;
    return value.map((item) => projectKnown(schema.items, item));
  }
  if (!isObject(value) || !isObject(schema) || !isObject(schema.properties)) return value;
  const projected: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      projected[key] = projectKnown(prop, value[key]);
    }
  }
  return projected;
}

function restoreUndefined(schema: unknown, source: unknown, target: unknown): unknown {
  if (
    Array.isArray(source) &&
    Array.isArray(target) &&
    isObject(schema) &&
    isObject(schema.items)
  ) {
    return target.map((item, index) => restoreUndefined(schema.items, source[index], item));
  }
  if (!isObject(source) || !isObject(target) || !isObject(schema) || !isObject(schema.properties)) {
    return target;
  }
  const restored: Record<string, unknown> = { ...target };
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (Object.hasOwn(restored, key)) {
      restored[key] = restoreUndefined(prop, source[key], restored[key]);
    } else if (Object.hasOwn(source, key) && source[key] === undefined) {
      restored[key] = undefined;
    }
  }
  return restored;
}

export function builtinJsonSchema(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
): ToolSchema {
  const base = defineJsonSchema(schema, check);
  const emit = (): Record<string, unknown> => ({ ...structuredClone(schema) });
  return {
    "~standard": {
      jsonSchema: { input: emit, output: emit },
      validate: (value) => {
        const result = base["~standard"].validate(projectKnown(schema, value));
        if (result instanceof Promise) {
          return result.then((resolved) =>
            resolved.issues === undefined
              ? { value: restoreUndefined(schema, value, resolved.value) }
              : resolved,
          );
        }
        return result.issues === undefined
          ? { value: restoreUndefined(schema, value, result.value) }
          : result;
      },
      vendor: "eve",
      version: 1,
    },
  };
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
    try {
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
      const chosen = options?.find((_o, i) => `opt_${i}` === a.optionId);
      return { answer: a.text ?? chosen?.label ?? a.optionId ?? "", status: "answered" };
    } catch (e) {
      if (String(e).includes("request input")) return { status: "unavailable" };
      throw e;
    }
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

const CORE_SUBAGENT_TOOL = Symbol.for("eve:core-subagent-tool");

export function resolveSubagentTools(
  id: string,
  subagents: Readonly<Record<string, CoreSubagentDefinition>> | undefined,
  existingTools: ReadonlyMap<string, unknown>,
): readonly (readonly [
  string,
  { readonly description: string; readonly inputSchema: ToolSchema },
])[] {
  const targets = Object.keys(subagents ?? {});
  if (targets.length === 0) return [];
  const catalog = targets.map((name) => `- ${name}: ${subagents![name]!.description}`).join("\n");
  const taskInput = builtinJsonSchema(objectSchema({ taskId: { type: "string" } }, ["taskId"]));
  const subagentEntry = {
    [CORE_SUBAGENT_TOOL]: true,
    description: `Delegate to a subagent. Set background to start it as a task and keep working.\n${catalog}`,
    inputSchema: builtinJsonSchema(
      objectSchema(
        {
          background: { type: "boolean" },
          prompt: { type: "string" },
          target: { enum: [...targets], type: "string" },
        },
        ["prompt", "target"],
      ),
    ),
  };
  const entries = [
    [CORE_SUBAGENT_TOOL_NAME, subagentEntry],
    [
      CORE_TASK_WAIT_TOOL_NAME,
      { description: "Wait for a background task and return its result.", inputSchema: taskInput },
    ],
    [
      CORE_TASK_CANCEL_TOOL_NAME,
      { description: "Cancel a background task.", inputSchema: taskInput },
    ],
  ] as const;
  for (const [name] of entries) {
    if (existingTools.has(name)) {
      throw new Error(`Core agent "${id}" cannot define both tool "${name}" and subagents.`);
    }
  }
  return entries;
}

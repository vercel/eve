import { builtinJsonSchema } from "#embed/builtin-schema.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import {
  ASK_QUESTION_SPEC,
  SLEEP_SPEC,
  type CoreAskQuestionInput,
} from "#tools/core-default-specs.js";
import {
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
  ASK_QUESTION_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  createSleepDescription,
  createSleepSchema,
  MAX_SLEEP_SECONDS,
  PORTABLE_BUILTIN_TOOL,
  PORTABLE_SLEEP_MAX_SECONDS,
  SLEEP_OUTPUT_SCHEMA_DATA,
  SLEEP_TOOL_DESCRIPTION,
  toInterruptibleToolModelOutput,
  validateMaxSleepSeconds,
} from "#tools/schema.js";
import { FRAMEWORK_TOOL, INTERACTION_ONLY } from "#execution/core/tool-registration.js";
import type { ToolDefinition } from "#tools/definition.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

export { builtinJsonSchema, objectSchema } from "#embed/builtin-schema.js";
export { ASK_QUESTION_SPEC, SLEEP_SPEC, type CoreAskQuestionInput };

export const DEFAULT_ASK_QUESTION = /*#__PURE__*/ Object.assign(
  /*#__PURE__*/ defineResumableTool({
    ...ASK_QUESTION_SPEC,
    builtinId: "eve:ask_question",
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
    outputSchema: /*#__PURE__*/ builtinJsonSchema(ASK_QUESTION_OUTPUT_SCHEMA_DATA),
    toModelOutput: toInterruptibleToolModelOutput,
  }),
  { [FRAMEWORK_TOOL]: true, [INTERACTION_ONLY]: true },
);

function createCoreSleepTool(maxSeconds?: number) {
  const bound = maxSeconds === undefined ? MAX_SLEEP_SECONDS : validateMaxSleepSeconds(maxSeconds);
  const schema = createSleepSchema(bound);
  const description =
    maxSeconds === undefined ? SLEEP_TOOL_DESCRIPTION : createSleepDescription(bound);
  return Object.assign(
    defineResumableTool({
      ...SLEEP_SPEC,
      builtinId: "eve:sleep",
      description,
      inputSchema: builtinJsonSchema(schema, (value) => {
        if (
          !isObject(value) ||
          typeof value.seconds !== "number" ||
          !Number.isFinite(value.seconds)
        ) {
          return "Expected finite number";
        }
        if (value.seconds <= 0) return "Expected seconds > 0";
        if (value.seconds > bound) return `Expected seconds <= ${bound}`;
        return undefined;
      }),
      outputSchema: builtinJsonSchema(SLEEP_OUTPUT_SCHEMA_DATA),
      toModelOutput: toInterruptibleToolModelOutput,
    }),
    { [FRAMEWORK_TOOL]: true, [INTERACTION_ONLY]: true },
  );
}

export const DEFAULT_SLEEP = /*#__PURE__*/ createCoreSleepTool();

export const DEFAULT_CORE_TOOLS = {
  ask_question: DEFAULT_ASK_QUESTION,
  sleep: DEFAULT_SLEEP,
} as const;

export function lowerPortableTool(
  toolName: string,
  entry: unknown,
  allowWorkflowTools = false,
): ToolDefinition<any, any> | undefined {
  if (isObject(entry)) {
    const marker = Reflect.get(entry, PORTABLE_BUILTIN_TOOL);
    if (marker === "ask_question") return DEFAULT_ASK_QUESTION;
    if (marker === "sleep") {
      const maxSeconds = Reflect.get(entry, PORTABLE_SLEEP_MAX_SECONDS);
      return typeof maxSeconds === "number" ? createCoreSleepTool(maxSeconds) : DEFAULT_SLEEP;
    }
  }
  if (!allowWorkflowTools && isWorkflowToolDefinition(entry)) {
    throw new Error(
      `Tool "${toolName}" uses defineWorkflowTool(), which requires the Workflow runtime (eve dev / eve start). In createAgent(), define ordinary tools with defineTool().`,
    );
  }
  return undefined;
}

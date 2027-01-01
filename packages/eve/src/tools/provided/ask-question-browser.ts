import type { AskQuestionInput, AskQuestionOutput } from "#tools/provided/ask-question.js";
import { frameworkTool, interactionOnly } from "#tools/provided/framework-tool.js";
import { toInterruptibleModelOutput } from "#tools/provided/interrupted.js";
import {
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
  ASK_QUESTION_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
} from "#tools/schema.js";
import { defineWorkflowTool, type WorkflowExecuteToolDefinition } from "#public/tools/index.js";

export type { AskQuestionInput, AskQuestionOutput };

const ASK_QUESTION_INPUT_SCHEMA = defineJsonSchema<AskQuestionInput>(ASK_QUESTION_SCHEMA, (input) =>
  input.options !== undefined &&
  new Set(input.options.map((option) => option.label)).size !== input.options.length
    ? "Option labels must be unique."
    : undefined,
);

const ASK_QUESTION_OUTPUT_SCHEMA = defineJsonSchema<AskQuestionOutput>(
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
);

const browserAskQuestionExecute = interactionOnly(async (): Promise<AskQuestionOutput> => {
  throw new Error(
    'The "ask_question" workflow executor requires the eve Workflow runtime; pass askQuestion to createAgent() in browser bundles.',
  );
});

export const askQuestion: WorkflowExecuteToolDefinition<AskQuestionInput, AskQuestionOutput> =
  Object.assign(
    frameworkTool(
      defineWorkflowTool({
        description: ASK_QUESTION_TOOL_DESCRIPTION,
        execute: browserAskQuestionExecute,
        inputSchema: ASK_QUESTION_INPUT_SCHEMA,
        outputSchema: ASK_QUESTION_OUTPUT_SCHEMA,
        toModelOutput: toInterruptibleModelOutput,
      }),
    ),
    { [PORTABLE_BUILTIN_TOOL]: "ask_question" as const },
  );

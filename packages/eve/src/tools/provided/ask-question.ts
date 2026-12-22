import { providedWorkflowTools } from "#hosts/runtime/provided-workflow-tools.js";
import { defineWorkflowTool, type WorkflowExecuteToolDefinition } from "#public/tools/index.js";
import { toInterruptibleModelOutput, type InterruptedOutput } from "#tools/provided/interrupted.js";
import {
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
  ASK_QUESTION_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
} from "#tools/schema.js";
import { frameworkTool, interactionOnly } from "./framework-tool.js";

export { ASK_QUESTION_TOOL_DESCRIPTION };

/**
 * Input to the `ask_question` tool: the question and, for a decision, the options to choose from.
 */
export interface AskQuestionInput {
  options?: { description: string; id?: string; label: string }[];
  question: string;
}

/**
 * Result of the `ask_question` tool: the answer, an interruption when a new message arrived first,
 * `expired` when `limits.interactionTimeoutMs` elapsed without an answer, or `unavailable` when no
 * one can answer in the session.
 */
export type AskQuestionOutput =
  | { answer: string; status: "answered" }
  | InterruptedOutput
  | { status: "expired" }
  | { status: "unavailable" };

export const ASK_QUESTION_INPUT_SCHEMA = defineJsonSchema<AskQuestionInput>(
  ASK_QUESTION_SCHEMA,
  (input) => {
    if (input.options === undefined) return undefined;
    if (new Set(input.options.map((option) => option.label)).size !== input.options.length) {
      return "Option labels must be unique.";
    }
    if (
      new Set(input.options.map((option) => option.id ?? option.label)).size !==
      input.options.length
    ) {
      return "Option ids must be unique.";
    }
    return undefined;
  },
);

const ASK_QUESTION_OUTPUT_SCHEMA = defineJsonSchema<AskQuestionOutput>(
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
);

/**
 * Defines the opt-in `ask_question` tool.
 *
 * Export it from `agent/tools/ask_question.ts`:
 *
 * ```ts
 * import { askQuestion } from "eve/tools/ask_question";
 *
 * export default askQuestion;
 * ```
 *
 * Each call runs as a durable workflow that asks through `ctx.ask()`, so the
 * turn waits for the answer without holding an application runtime open. A new
 * message that does not answer the question withdraws it.
 */
export const askQuestion: WorkflowExecuteToolDefinition<AskQuestionInput, AskQuestionOutput> =
  Object.assign(
    frameworkTool(
      defineWorkflowTool({
        description: ASK_QUESTION_TOOL_DESCRIPTION,
        execute: interactionOnly(providedWorkflowTools.askQuestion),
        inputSchema: ASK_QUESTION_INPUT_SCHEMA,
        outputSchema: ASK_QUESTION_OUTPUT_SCHEMA,
        toModelOutput: toInterruptibleModelOutput,
      }),
    ),
    { [PORTABLE_BUILTIN_TOOL]: "ask_question" as const },
  );

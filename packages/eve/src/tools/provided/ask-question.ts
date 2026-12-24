import { ASK_QUESTION_SPEC, defineResumableTool } from "#public/internal/index.js";
import {
  toAskQuestionOutput,
  toAskQuestionRequest,
} from "#hosts/runtime/provided-workflow-tools.js";
import type { ToolDefinition } from "#public/tools/index.js";
import { toInterruptibleModelOutput, type InterruptedOutput } from "#tools/provided/interrupted.js";
import {
  ASK_QUESTION_OUTPUT_SCHEMA_DATA,
  ASK_QUESTION_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
} from "#tools/schema.js";
import { frameworkTool, interactionOnly } from "./framework-tool.js";

export { ASK_QUESTION_TOOL_DESCRIPTION, toAskQuestionOutput, toAskQuestionRequest };

/**
 * Input to the `ask_question` tool: the question and, for a decision, the options to choose from.
 */
export interface AskQuestionInput {
  options?: { description: string; id?: string; label: string }[];
  question: string;
}

/**
 * Result of the `ask_question` tool: the answer, an interruption when a new message arrived first,
 * `expired` when the question timed out unanswered, or `unavailable` when no one can answer in the
 * session.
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
 * Each call runs as a resumable tool that asks through `ctx.ask()`, so the
 * turn waits for the answer without holding an application runtime open. A new
 * message that does not answer the question withdraws it.
 */
export const askQuestion: ToolDefinition<AskQuestionInput, AskQuestionOutput> = Object.assign(
  frameworkTool(
    defineResumableTool<
      AskQuestionInput,
      { readonly options?: readonly { readonly description: string; readonly label: string }[] },
      AskQuestionOutput
    >({
      builtinId: "eve:ask_question",
      description: ASK_QUESTION_TOOL_DESCRIPTION,
      inputSchema: ASK_QUESTION_INPUT_SCHEMA,
      onSteer: "cancel",
      outputSchema: ASK_QUESTION_OUTPUT_SCHEMA,
      toModelOutput: toInterruptibleModelOutput,
      ...ASK_QUESTION_SPEC,
    }),
  ),
  {
    execute: interactionOnly(async (): Promise<AskQuestionOutput> => {
      throw new Error('The "ask_question" tool requires the eve runtime.');
    }),
    [PORTABLE_BUILTIN_TOOL]: "ask_question" as const,
  },
);

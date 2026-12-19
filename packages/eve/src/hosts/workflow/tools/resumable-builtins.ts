import { runResumableToolWorkflow } from "#hosts/workflow/resumable-runner.js";
import { ASK_QUESTION_SPEC, SLEEP_SPEC } from "#tools/core-default-specs.js";
import type { AskQuestionInput, AskQuestionOutput } from "#tools/provided/ask-question.js";
import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";

export async function executeAskQuestionTool(
  input: AskQuestionInput,
  ctx: WorkflowToolContext,
): Promise<AskQuestionOutput> {
  "use workflow";
  return (await runResumableToolWorkflow(ASK_QUESTION_SPEC, input, ctx)) as AskQuestionOutput;
}

export async function executeSleepTool(
  input: SleepToolInput,
  ctx: WorkflowToolContext,
): Promise<SleepToolOutput> {
  "use workflow";
  return (await runResumableToolWorkflow(SLEEP_SPEC, input, ctx)) as SleepToolOutput;
}

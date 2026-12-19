import {
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { agentModelsServeWorkflow } from "#hosts/workflow/subagents/workflow.js";
import { runAgentRouterTask } from "#hosts/workflow/tools/agent-router-workflow.js";
import {
  executeAskQuestionTool,
  executeSleepTool,
} from "#hosts/workflow/tools/resumable-builtins.js";
import { ASK_QUESTION_SPEC } from "#tools/core-default-tools.js";
import type { ToolAnswer, ToolQuestion } from "#tools/definition.js";
import type { AskQuestionInput, AskQuestionOutput } from "#tools/provided/ask-question.js";

export function toAskQuestionRequest(input: AskQuestionInput): ToolQuestion {
  const tr = ASK_QUESTION_SPEC.start(input, {} as never);
  if ("wait" in tr && "ask" in tr.wait) return tr.wait.ask;
  throw new Error("Expected ask transition from ASK_QUESTION_SPEC.");
}

export function toAskQuestionOutput(answer: ToolAnswer): AskQuestionOutput {
  if (answer.status === "cancelled") return { interrupted: true };
  const tr = ASK_QUESTION_SPEC.resume(
    {},
    {
      answer:
        answer.status === "unavailable"
          ? { unavailable: true }
          : { optionId: answer.optionId, text: answer.text },
      kind: "answer",
    },
    {} as never,
  );
  if ("done" in tr) return tr.done as AskQuestionOutput;
  throw new Error("Expected done transition from ASK_QUESTION_SPEC.");
}

export const providedWorkflowTools = {
  agentModelsServe: agentModelsServeWorkflow,
  agentRouterTask: runAgentRouterTask,
  askQuestion: executeAskQuestionTool,
  sleep: executeSleepTool,
  workflowExecute: runWorkflowProgramExecute,
  workflowTask: runWorkflowProgramTask,
};

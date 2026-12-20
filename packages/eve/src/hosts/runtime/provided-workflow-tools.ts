import {
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { agentModelsServeWorkflow } from "#hosts/workflow/subagents/workflow.js";
import { runAgentRouterTask } from "#hosts/workflow/tools/agent-router-workflow.js";
import { executeAskQuestionTool } from "#hosts/workflow/tools/provided/ask-question-workflow.js";
import { executeSleepTool } from "#hosts/workflow/tools/provided/sleep-workflow.js";

export const providedWorkflowTools = {
  agentModelsServe: agentModelsServeWorkflow,
  agentRouterTask: runAgentRouterTask,
  askQuestion: executeAskQuestionTool,
  sleep: executeSleepTool,
  workflowExecute: runWorkflowProgramExecute,
  workflowTask: runWorkflowProgramTask,
};

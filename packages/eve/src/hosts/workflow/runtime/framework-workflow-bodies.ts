import { programAgentCallWorkflowReference } from "#execution/code-mode/agent-call-reference.js";
import { callProgramAgent } from "#execution/code-mode/agent-call.js";
import {
  runWorkflowProgram,
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { serveAgentTool } from "#hosts/workflow/subagents/workflow.js";
import { agentToolServeWorkflowReference } from "#runtime/subagents/workflow-reference.js";
import { workflowBodyOf, type WorkflowBody } from "#tools/workflow-body.js";

export const FRAMEWORK_WORKFLOW_BODIES: readonly WorkflowBody[] = [
  { body: serveAgentTool, workflowId: agentToolServeWorkflowReference.workflowId },
  { body: callProgramAgent, workflowId: programAgentCallWorkflowReference.workflowId },
  workflowBodyOf(runWorkflowProgramTask, runWorkflowProgram),
  workflowBodyOf(runWorkflowProgramExecute, runWorkflowProgram),
].filter((body) => body !== undefined);

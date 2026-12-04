import { collectProgramWorkflowCalls, withOwnOutputs } from "#execution/code-mode/program-calls.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import { executeToolCall } from "#execution/tool-port/call-executor.js";
import {
  collectPromotedTasks,
  collectWorkflowCalls,
  forgetFinishedRuns,
  runtimeResultCalls,
} from "#execution/tool-port/coordination.js";
import type { ToolPort } from "#harness/ports.js";

export function createExecutionToolPort(): ToolPort {
  return {
    collectProgramWorkflowCalls,
    collectPromotedTasks,
    collectWorkflowCalls,
    executeToolCall,
    forgetFinishedRuns,
    runProgramStep,
    runtimeResultCalls,
    stopProgram,
    withOwnOutputs,
  };
}

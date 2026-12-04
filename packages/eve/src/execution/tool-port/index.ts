import type { ToolPort } from "#harness/ports.js";
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import { executeToolCall } from "#execution/tool-port/call-executor.js";

export function createExecutionToolPort(): ToolPort {
  return {
    executeToolCall,
    runProgramStep,
    stopProgram,
  };
}

import {
  collectProgramWorkflowCalls,
  isAgentModelsWorkflowId,
  type ProgramWorkflowCall,
} from "#execution/core/background-tasks.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { entryPointOf, isAgentTool } from "#execution/tasks/tool-entry-point.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

export { collectProgramWorkflowCalls, type ProgramWorkflowCall };

export type ProgramCallKind = "inline" | "workflow" | "agent" | "serve" | "program";

export function programCallKind(definition: HarnessToolDefinition): ProgramCallKind {
  if (definition.execute !== undefined) return "inline";
  if (
    isAgentTool(definition) ||
    isAgentModelsWorkflowId(definition.workflowId) ||
    registrationOf(definition)?.kind === "delegate"
  ) {
    return "agent";
  }
  if (isWorkflowProgramTool(definition)) return "program";
  return entryPointOf(definition) === "serve" ? "serve" : "workflow";
}

function isWorkflowProgramTool(definition: HarnessToolDefinition): boolean {
  return definition.workflowProgram !== undefined;
}

export function splitProgramAgentInput(
  toolName: string,
  input: unknown,
): { readonly input: unknown; readonly outputSchema?: JsonObject } | { readonly issue: string } {
  if (!isObject(input)) return { input };
  const { outputSchema, ...rest } = input;
  if (rest[TASK_ID_INPUT] !== undefined) {
    return {
      issue: `"${toolName}" starts a new agent session on every call from a program, so it takes no ${TASK_ID_INPUT}. Put everything the agent needs in message.`,
    };
  }
  if (outputSchema === undefined) return { input: rest };
  if (!isObject(outputSchema)) {
    return { issue: `"${toolName}" takes outputSchema as a JSON Schema object.` };
  }
  return { input: rest, outputSchema: outputSchema as JsonObject };
}

import { isAgentModelsWorkflowId } from "#execution/tools/workflow/continuation-state.js";
import { isDelegateRegistration, registrationOf } from "#execution/core/tool-registration.js";
import { entryPointOf, isAgentTool } from "#execution/tasks/tool-entry-point.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

export type ProgramCallKind = "inline" | "workflow" | "agent" | "serve" | "program";

export function programCallKind(definition: HarnessToolDefinition): ProgramCallKind {
  const reg = registrationOf(definition);
  if (
    isAgentTool(definition) ||
    isAgentModelsWorkflowId(definition.workflowId) ||
    isDelegateRegistration(reg) ||
    (reg?.kind === "durable" &&
      (reg.builtinId === "eve:agent" || reg.builtinId === "eve:agent_router"))
  ) {
    return "agent";
  }
  if (definition.execute !== undefined) return "inline";
  if (definition.workflowProgram !== undefined) return "program";
  return entryPointOf(definition) === "serve" ? "serve" : "workflow";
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

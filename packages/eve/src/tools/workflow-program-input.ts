import { programOf, registrationOf } from "#execution/core/tool-registration.js";
import {
  DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
  type WorkflowProgramOptions,
} from "#execution/dynamic-workflow/schema.js";
import type { JsonObject } from "#shared/json.js";

export type { WorkflowProgramOptions } from "#execution/dynamic-workflow/schema.js";

type WorkflowProgramOptionsCarrier = {
  readonly workflowProgram?: WorkflowProgramOptions;
};

export function attachWorkflowProgramOptions<TDefinition extends object>(
  definition: TDefinition,
  options: WorkflowProgramOptions,
): TDefinition {
  Object.defineProperty(definition, "workflowProgram", {
    configurable: false,
    enumerable: false,
    value: options,
    writable: false,
  });
  return definition;
}

export function readWorkflowProgramOptions(value: unknown): WorkflowProgramOptions | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return (
    programOf(registrationOf(value)) ?? (value as WorkflowProgramOptionsCarrier).workflowProgram
  );
}

export function createWorkflowProgramExecuteInput(
  options: WorkflowProgramOptions,
  input: unknown,
): JsonObject {
  const js = (input as { readonly js?: unknown } | null)?.js;
  if (typeof js !== "string") throw new TypeError('workflow requires a "js" string.');
  return {
    js,
    maxSubagents: options.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
  };
}

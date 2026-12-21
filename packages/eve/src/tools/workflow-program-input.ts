import { programOf, registrationOf } from "#execution/core/tool-registration.js";
import type { WorkflowProgramOptions } from "#execution/dynamic-workflow/schema.js";
import type { JsonObject } from "#shared/json.js";

export type { WorkflowProgramOptions } from "#execution/dynamic-workflow/schema.js";

export const WORKFLOW_PROGRAM_OPTIONS_SYMBOL = Symbol.for("eve.workflow-program-options");

type WorkflowProgramOptionsCarrier = {
  readonly [WORKFLOW_PROGRAM_OPTIONS_SYMBOL]?: WorkflowProgramOptions;
  readonly workflowProgram?: WorkflowProgramOptions;
};

export function attachWorkflowProgramOptions<TDefinition extends object>(
  definition: TDefinition,
  options: WorkflowProgramOptions,
): TDefinition {
  Object.defineProperty(definition, WORKFLOW_PROGRAM_OPTIONS_SYMBOL, {
    configurable: false,
    enumerable: true,
    value: options,
    writable: false,
  });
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
  const carrier = value as WorkflowProgramOptionsCarrier;
  return (
    programOf(registrationOf(value)) ??
    carrier[WORKFLOW_PROGRAM_OPTIONS_SYMBOL] ??
    carrier.workflowProgram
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
    maxSubagents: options.maxSubagents,
  };
}

import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolLookup } from "#harness/types.js";
import type { PreparedDispatchTarget } from "#tools/behavior.js";
import type { WorkflowToolEntryPoint } from "#execution/core/workflow-entry-point.js";

export function entryPointOf(
  definition: HarnessToolDefinition | undefined,
): WorkflowToolEntryPoint {
  const target = dispatchTargetOf(definition);
  if (target === undefined) return "execute";
  if (target.kind === "workflow-tool-call") return target.entryPoint;
  return "serve";
}

export function isTaskTool(definition: HarnessToolDefinition | undefined): boolean {
  return (
    definition?.frameworkAction === "task-wait" || definition?.frameworkAction === "task-cancel"
  );
}

export function isWorkflowTool(definition: HarnessToolDefinition | undefined): boolean {
  return definition?.workflowId !== undefined || isTaskTool(definition);
}

export function startsTasks(definition: HarnessToolDefinition | undefined): boolean {
  return entryPointOf(definition) !== "execute";
}

export function isAgentTool(definition: HarnessToolDefinition | undefined): boolean {
  const target = dispatchTargetOf(definition);
  return target !== undefined && target.kind !== "workflow-tool-call";
}

export function isProgramTool(definition: HarnessToolDefinition | undefined): boolean {
  return definition?.workflowProgram?.tools === true;
}

export function withoutModelOutput<T extends HarnessToolDefinition>(definition: T): T {
  if (definition.toModelOutput === undefined) return definition;
  const { toModelOutput: _projection, ...own } = definition;
  return own as T;
}

export function withOwnOutputs(tools: HarnessToolLookup): HarnessToolLookup {
  return {
    get: (name) => {
      const definition = tools.get(name);
      return definition === undefined ? undefined : withoutModelOutput(definition);
    },
  };
}

function dispatchTargetOf(
  definition: HarnessToolDefinition | undefined,
): PreparedDispatchTarget | undefined {
  const handling = definition?.behavior?.handling;
  if (handling?.kind !== "dispatch") return undefined;
  return handling.target;
}

import type { DurableEngine } from "#execution/durable.js";
import { workflowEngineBuild } from "#execution/workflow-host/build.js";
import type { AgentWorkflowWorldDefinition } from "#shared/agent-definition.js";

/** The options of {@link workflowEngine}. */
export interface WorkflowEngineOptions {
  /** The Workflow World, as in `experimental.workflow.world` of `agent.ts`. */
  readonly world?: AgentWorkflowWorldDefinition;
}

export function workflowEngine(options: WorkflowEngineOptions = {}): DurableEngine<unknown> {
  return {
    build: workflowEngineBuild(options.world),
    start() {
      throw new Error(
        "eve starts the Workflow engine from the module its build generates. Return workflowEngine() from the durable field of definePlatform(), and do not call its start() yourself.",
      );
    },
  };
}

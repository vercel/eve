import type { FlexibleSchema } from "ai";

import type { Approval } from "#approval/definition.js";
import type { AlsContext } from "#context/container.js";
import type {
  InternalToolDefinition,
  InternalToolLabelDefinition,
  ToolExecuteOptions,
  ToolModelOutputContext,
} from "#tools/definition.js";
import type { JsonValue } from "#shared/json.js";
import type { PreparedToolBehavior } from "#tools/behavior.js";
import type { ToolRegistration } from "#execution/core/tool-registration.js";
import type { WorkflowProgramOptions } from "#execution/core/workflow-entry-point.js";

export interface HarnessToolDefinition {
  readonly agentApprovalIncluded?: boolean;
  readonly availableInSubagents?: boolean;
  readonly label?: InternalToolLabelDefinition | false;
  readonly behavior?: PreparedToolBehavior;
  readonly deferred?: boolean;
  readonly description: string;
  readonly endsTurn?: InternalToolDefinition["endsTurn"];
  readonly execute?: (input: any, options: ToolExecuteOptions) => any;
  readonly executeInput?: (input: unknown) => JsonValue;
  readonly frameworkTool?: boolean;
  readonly frameworkAction?: "task-cancel" | "task-wait";
  readonly interactionOnly?: boolean;
  readonly promotesToTask?: boolean;
  readonly inputSchema: FlexibleSchema;
  readonly name: string;
  readonly approval?: Approval;
  readonly outputSchema?: FlexibleSchema;
  readonly prewarm?: (options: {
    readonly abortSignal: AbortSignal;
    readonly ctx?: AlsContext;
  }) => void | Promise<void>;
  readonly prewarmKey?: string;
  readonly registration?: ToolRegistration;
  readonly rootOnly?: boolean;
  readonly source?: string;
  readonly toModelOutput?: (output: unknown, ctx: ToolModelOutputContext) => unknown;
  readonly version?: string;
  readonly workflowId?: string;
  readonly workflowProgram?: WorkflowProgramOptions;
}

export function isRootOnlyTool(
  tool: Pick<HarnessToolDefinition, "rootOnly" | "availableInSubagents" | "behavior">,
): boolean {
  return (
    tool.rootOnly === true ||
    tool.availableInSubagents === false ||
    tool.behavior?.availability.includes("root-session") === true
  );
}

export function isWorkflowTool(definition: HarnessToolDefinition | undefined): boolean {
  return (
    definition?.workflowId !== undefined ||
    definition?.frameworkAction === "task-wait" ||
    definition?.frameworkAction === "task-cancel"
  );
}

export function isProgramTool(definition: HarnessToolDefinition | undefined): boolean {
  return definition?.workflowProgram?.tools === true;
}

export function startsTasks(definition: HarnessToolDefinition | undefined): boolean {
  const handling = definition?.behavior?.handling;
  if (handling?.kind !== "dispatch") return false;
  return handling.target.kind !== "workflow-tool-call" || handling.target.entryPoint !== "execute";
}

export async function cancelPromotedTasks(
  tasks: readonly { readonly onCancel?: () => Promise<void> | void }[],
): Promise<void> {
  await Promise.allSettled(tasks.map((task) => task.onCancel?.()));
}

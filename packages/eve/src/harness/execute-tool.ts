import type { FlexibleSchema } from "ai";

import type { Approval } from "#approval/definition.js";
import type { AlsContext } from "#context/container.js";
import type { ToolRegistration } from "#execution/core/tool-registration.js";
import type { WorkflowProgramOptions } from "#execution/core/tool-registration.js";
import type { JsonValue } from "#shared/json.js";
import type { SkillLoadProvenance } from "#shared/step-catalog.js";
import type { PreparedToolBehavior } from "#tools/behavior.js";
import type {
  InternalToolDefinition,
  InternalToolLabelDefinition,
  ToolExecuteOptions,
  ToolModelOutputContext,
} from "#tools/definition.js";

export interface HarnessToolDefinition {
  readonly approval?: Approval;
  readonly availableInSubagents?: boolean;
  readonly behavior?: PreparedToolBehavior;
  readonly composeAgentApproval?: (agentApproval: Approval) => {
    readonly approval?: Approval;
    readonly execute?: HarnessToolDefinition["execute"];
  };
  readonly deferred?: boolean;
  readonly description: string;
  readonly endsTurn?: InternalToolDefinition["endsTurn"];
  readonly execute?: (input: any, options: ToolExecuteOptions) => any;
  readonly executeInput?: (input: unknown) => JsonValue;
  readonly frameworkAction?: "task-cancel" | "task-wait";
  readonly frameworkTool?: boolean;
  readonly inputSchema: FlexibleSchema;
  readonly interactionOnly?: boolean;
  readonly label?: InternalToolLabelDefinition | false;
  readonly name: string;
  readonly outputSchema?: FlexibleSchema;
  readonly prewarm?: (options: {
    readonly abortSignal: AbortSignal;
    readonly ctx?: AlsContext;
  }) => void | Promise<void>;
  readonly prewarmKey?: string;
  readonly registration?: ToolRegistration;
  readonly rootOnly?: boolean;
  readonly skillLoad?: (input: unknown) => SkillLoadProvenance | undefined;
  readonly source?: string;
  readonly toModelOutput?: (output: unknown, ctx: ToolModelOutputContext) => unknown;
  readonly version?: string;
  readonly workflowId?: string;
  readonly workflowProgram?: WorkflowProgramOptions;
}

export const isRootOnlyTool = (
  tool: Pick<HarnessToolDefinition, "rootOnly" | "availableInSubagents" | "behavior">,
): boolean =>
  tool.rootOnly === true ||
  tool.availableInSubagents === false ||
  tool.behavior?.availability.includes("root-session") === true;

export const isWorkflowTool = (d: HarnessToolDefinition | undefined): boolean =>
  d?.workflowId !== undefined ||
  d?.frameworkAction === "task-wait" ||
  d?.frameworkAction === "task-cancel";

export const isProgramTool = (d: HarnessToolDefinition | undefined): boolean =>
  d?.workflowProgram?.tools === true;

export const isDetachingResumable = (d: HarnessToolDefinition | undefined): boolean =>
  d?.registration?.kind === "durable" && d.registration.detaches === true;

export const startsTasks = (d: HarnessToolDefinition | undefined): boolean => {
  if (isDetachingResumable(d)) return true;
  const h = d?.behavior?.handling;
  return (
    h?.kind === "dispatch" &&
    (h.target.kind !== "workflow-tool-call" || h.target.entryPoint !== "execute")
  );
};

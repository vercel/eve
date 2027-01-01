import type { ChannelFrom } from "#channel/channel-operations.js";
import type { RouteSessionCreator } from "#channel/route-context.js";
import type { SessionAuthContext } from "#channel/types.js";
import type {
  AgentInvocation,
  AgentInvocationMutationResult,
} from "#execution/invocation/agent-invocation.js";
import { INVOCATION_TOKEN_ATTRIBUTE } from "#execution/invocation/metadata.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { Answer } from "#shared/input.js";
import type { MessageContent } from "#shared/message-content.js";
import type { WorkflowRunRecord } from "#hosts/runtime/workflow-run-reader.js";
import { getWorldDeploymentId, workflowStorage } from "#hosts/runtime/workflow-storage.js";

export { subagentAdapter } from "#hosts/runtime/subagent-adapter.js";
export { workflowCallbacks } from "#hosts/runtime/workflow-callbacks.js";
export { workflowStorage };
export type { WorkflowRunRecord } from "#hosts/runtime/workflow-run-reader.js";

export interface OwnedWorkflowRunRecord extends WorkflowRunRecord {
  readonly attributes: Readonly<Record<string, string | undefined>>;
}

export interface AgentInvocationExecutionInput {
  readonly createSession: RouteSessionCreator;
  readonly from: ChannelFrom;
  readonly request: Request;
}

export interface AgentInvocationExecution {
  create(input: {
    readonly auth: SessionAuthContext | null;
    readonly message: MessageContent;
  }): Promise<AgentInvocation>;
  read(input: {
    readonly auth: SessionAuthContext | null;
    readonly invocationId: string;
  }): Promise<AgentInvocation | undefined>;
  update(input: {
    readonly auth: SessionAuthContext | null;
    readonly invocationId: string;
    readonly responses: readonly Answer[];
  }): Promise<AgentInvocationMutationResult>;
  cancel(input: {
    readonly auth: SessionAuthContext | null;
    readonly invocationId: string;
  }): Promise<AgentInvocation | undefined>;
}

const loadOwnedRun = () => import("#hosts/workflow/invocation/owned-run.js");

export const workflowRuns = {
  async createAgentInvocationExecution(
    input: AgentInvocationExecutionInput,
  ): Promise<AgentInvocationExecution> {
    const { WorkflowAgentInvocationExecution } =
      await import("#hosts/workflow/invocation/workflow-execution.js");
    return new WorkflowAgentInvocationExecution(input);
  },
  getWorldDeploymentId,
  async loadCreateRuntime(): Promise<CreateRuntime> {
    return (await import("#hosts/workflow/runtime.js")).createWorkflowRuntime;
  },
  async readOwnedInvocationRun(
    sessionId: string,
    auth: SessionAuthContext | null,
    request: Request,
  ): Promise<OwnedWorkflowRunRecord | undefined> {
    return await (await loadOwnedRun()).readOwnedInvocationRun(sessionId, auth, request);
  },
  async readWorldRun(
    sessionId: string,
    params?: { readonly resolveData: "none" },
  ): Promise<WorkflowRunRecord | undefined> {
    return await (await loadOwnedRun()).readWorldRun(sessionId, params);
  },
  async retireSubscriptionOwner(bindingId: string): Promise<void> {
    const { retireSubscriptionOwner } = await import("#hosts/workflow/subscriptions/owner.js");
    await retireSubscriptionOwner(bindingId);
  },
};

export function invocationContinuationToken(run: OwnedWorkflowRunRecord): string | undefined {
  return run.attributes[INVOCATION_TOKEN_ATTRIBUTE];
}

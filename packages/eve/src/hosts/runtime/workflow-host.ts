import type { ChannelAdapter } from "#channel/adapter.js";
import type { ChannelFrom } from "#channel/channel-operations.js";
import type { RouteSessionCreator } from "#channel/route-context.js";
import type { SessionAuthContext, TurnCaller } from "#channel/types.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import type {
  AgentInvocation,
  AgentInvocationMutationResult,
} from "#execution/invocation/agent-invocation.js";
import { INVOCATION_TOKEN_ATTRIBUTE } from "#execution/invocation/metadata.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import type {
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
} from "#shared/agent-definition.js";
import type { AgentTurnOutcome } from "#shared/agent-turn-outcome.js";
import type { Answer } from "#shared/input.js";
import type { MessageContent } from "#shared/message-content.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";

export interface WorkflowRunRecord {
  readonly attributes?: Readonly<Record<string, string | undefined>>;
  readonly createdAt: Date;
  readonly expiredAt?: Date;
  readonly runId: string;
  readonly status: string;
  readonly workflowName?: string;
}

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
const loadRunStorage = () => import("#hosts/workflow/run-storage.js");
const loadSessionInboxOwner = () => import("#hosts/workflow/session-inbox/owner.js");
const loadSubagentAdapter = async () =>
  (await import("#hosts/workflow/subagents/adapter.js")).SUBAGENT_ADAPTER;

export const workflowRuns = {
  async acquireDefaultWorld() {
    return await (await import("#hosts/workflow/runtime.js")).acquireDefaultWorld();
  },
  async createAgentInvocationExecution(
    input: AgentInvocationExecutionInput,
  ): Promise<AgentInvocationExecution> {
    const { WorkflowAgentInvocationExecution } =
      await import("#hosts/workflow/invocation/workflow-execution.js");
    return new WorkflowAgentInvocationExecution(input);
  },
  async getInstalledWorld() {
    return await (await import("#hosts/workflow/runtime.js")).getWorld();
  },
  async installWorkflowVm(vm: AgentWorkflowVmDefinition | undefined): Promise<void> {
    const mod = await import("#hosts/workflow/runtime.js");
    if (mod.configuredWorkflowVm() === undefined) mod.installWorkflowVm(vm);
  },
  async loadCreateDualHostedRuntime() {
    const mod = await import("#hosts/workflow/runtime.js");
    mod.installWorkflowHost();
    return mod.createDualHostedRuntime;
  },
  async loadCreateRuntime(): Promise<CreateRuntime> {
    const mod = await import("#hosts/workflow/runtime.js");
    mod.installWorkflowHost();
    return mod.createDualHostedRuntime;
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
  async startWorkflowToolRun(
    input: Parameters<StartWorkflowToolRun>[0],
    options?: { readonly retention?: AgentWorkflowRetentionDefinition },
  ) {
    return await (await import("#hosts/workflow/runtime.js")).startWorkflowToolRun(input, options);
  },
};

export const workflowCallbacks = {
  async assertRunnableSessionInbox(token: string): Promise<void> {
    const { assertRunnableSessionInbox, StrandedSessionOwnerError } = await loadSessionInboxOwner();
    try {
      await assertRunnableSessionInbox(token);
    } catch (error) {
      if (error instanceof StrandedSessionOwnerError) {
        throw new SessionStrandedError({ eveVersion: error.eveVersion });
      }
      throw error;
    }
  },
  async handleSessionCallbackRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleSessionCallbackRequest } = await import("#hosts/workflow/subagent-callback.js");
    return await handleSessionCallbackRequest(request, ctx);
  },
  async handleWorkflowWebhookRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleWorkflowWebhookRequest } = await import("#hosts/workflow/webhook-route.js");
    return await handleWorkflowWebhookRequest(request, ctx);
  },
  async notifyCancelledTaskCaller(input: {
    readonly caller: TurnCaller;
    readonly lifecycle?: AgentTurnOutcome["kind"];
    readonly sessionId: string;
    readonly usage?: TokenUsage;
  }): Promise<void> {
    const { deliverCancelledTaskCallerReply } = await import("#hosts/workflow/runtime.js");
    await deliverCancelledTaskCallerReply(input);
  },
  async notifyTurnCaller(input: {
    readonly caller: TurnCaller | undefined;
    readonly lifecycle: AgentTurnOutcome["kind"];
    readonly sessionId: string;
    readonly settled: {
      readonly isError?: boolean;
      readonly output: unknown;
      readonly usage?: TokenUsage;
    };
  }): Promise<void> {
    const { deliverTurnCallerReply } = await import("#hosts/workflow/runtime.js");
    await deliverTurnCallerReply(input);
  },
  async resumeRunnableHook(token: string, payload: unknown): Promise<void> {
    const { resumeRunnableHook } = await loadSessionInboxOwner();
    await resumeRunnableHook(token, payload);
  },
};

export const workflowStorage = {
  async readFirstRunNamespaceValue(runId: string, namespace: string): Promise<unknown> {
    return await (await loadRunStorage()).readFirstRunNamespaceValue(runId, namespace);
  },
  async writeRunNamespaceValue(runId: string, namespace: string, value: unknown): Promise<void> {
    await (await loadRunStorage()).writeRunNamespaceValue(runId, namespace, value);
  },
};

export const subagentAdapter: ChannelAdapter = {
  kind: SUBAGENT_ADAPTER_KIND,
  async "interaction.opened"(event, ctx) {
    await (await loadSubagentAdapter())["interaction.opened"]?.(event, ctx);
  },
  async "interaction.settled"(event, ctx) {
    await (await loadSubagentAdapter())["interaction.settled"]?.(event, ctx);
  },
  async "response.admitted"(event, ctx) {
    await (await loadSubagentAdapter())["response.admitted"]?.(event, ctx);
  },
  async "response.settled"(event, ctx) {
    await (await loadSubagentAdapter())["response.settled"]?.(event, ctx);
  },
};

export function invocationContinuationToken(run: OwnedWorkflowRunRecord): string | undefined {
  return run.attributes[INVOCATION_TOKEN_ATTRIBUTE];
}

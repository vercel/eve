import type { ChannelAdapter } from "#channel/adapter.js";
import type { ChannelFrom } from "#channel/channel-operations.js";
import type { RouteSessionCreator } from "#channel/route-context.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import type {
  AgentInvocation,
  AgentInvocationMutationResult,
} from "#execution/invocation/agent-invocation.js";
import { INVOCATION_TOKEN_ATTRIBUTE } from "#execution/invocation/metadata.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { Answer } from "#shared/input.js";
import type { MessageContent } from "#shared/message-content.js";
import { SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";

export interface WorkflowRunRecord {
  readonly attributes?: Readonly<Record<string, string | undefined>>;
  readonly createdAt: Date;
  readonly expiredAt?: Date;
  readonly runId: string;
  readonly status: string;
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
const loadSubagentAdapter = async () =>
  (await import("#hosts/workflow/subagents/adapter.js")).SUBAGENT_ADAPTER;

export async function dispatchInProcessWebhook(token: string, request: Request) {
  const { dispatchInProcessWebhook: dispatch } = await import("#hosts/workflow/webhook-route.js");
  return dispatch(token, request);
}

export async function runWithInProcessWorkflowHost<T>(
  host: import("#execution/run-host.js").RunHost,
  fn: () => Promise<T>,
): Promise<T> {
  const { runWithInProcessWorkflowHost: run } = await import("#hosts/workflow/webhook-route.js");
  return run(host, fn);
}

export interface InProcessWorkflowAgentTurnResult {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly interactions?: readonly import("#channel/types.js").RelayedInteractionEvent[];
  readonly reply?: string;
  readonly status: string;
  readonly usage?: import("#shared/token-usage.js").TokenUsage;
}

export interface InProcessWorkflowAgentRuntime {
  readonly agents?: Readonly<Record<string, { readonly description: string }>>;
  send(
    sessionId: string,
    message: MessageContent,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly model?: import("#tools/workflow-definition.js").AgentSessionModelSelection;
      readonly name?: string;
      readonly outputSchema?: import("#shared/json.js").JsonObject;
    },
  ): Promise<InProcessWorkflowAgentTurnResult>;
  respond?(
    sessionId: string,
    answers: readonly {
      readonly interactionId: string;
      readonly optionId?: string;
      readonly text?: string;
    }[],
    options?: { readonly auth?: SessionAuthContext | null },
  ): Promise<InProcessWorkflowAgentTurnResult>;
  cancel(sessionId: string, name?: string): Promise<void>;
  end(sessionId: string, name?: string): Promise<void>;
}

export async function createInProcessWorkflowRunsPort(options: {
  readonly agentRuntime?: InProcessWorkflowAgentRuntime;
  readonly onWake: (
    sessionId: string,
    wake: import("#kernel/continuation.js").ContinuationWakePayload,
  ) => Promise<void> | void;
}) {
  const { createInProcessWorkflowRunsPort: create } =
    await import("#hosts/workflow/webhook-route.js");
  return create(options);
}

export const workflowRuns = {
  async createAgentInvocationExecution(
    input: AgentInvocationExecutionInput,
  ): Promise<AgentInvocationExecution> {
    const { WorkflowAgentInvocationExecution } =
      await import("#hosts/workflow/invocation/workflow-execution.js");
    return new WorkflowAgentInvocationExecution(input);
  },
  async getWorldDeploymentId(): Promise<string> {
    return await (await loadRunStorage()).getWorldDeploymentId();
  },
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

export const workflowCallbacks = {
  async handleSessionCallbackRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleSessionCallbackRequest } = await import("#hosts/workflow/subagent-callback.js");
    return await handleSessionCallbackRequest(request, ctx);
  },
  async handleWorkflowWebhookRequest(request: Request, ctx: RouteContext): Promise<Response> {
    const { handleWorkflowWebhookRequest } = await import("#hosts/workflow/webhook-route.js");
    return await handleWorkflowWebhookRequest(request, ctx);
  },
  async resumeRunnableHook(token: string, payload: unknown): Promise<void> {
    const { resumeRunnableHook } = await import("#hosts/workflow/session-inbox/owner.js");
    await resumeRunnableHook(token, payload);
  },
};

export const workflowStorage = {
  async assertSessionAnchorKeyAvailable(sessionId: string): Promise<void> {
    await (await loadRunStorage()).assertSessionAnchorKeyAvailable(sessionId);
  },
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

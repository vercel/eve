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

export { subagentAdapter } from "#hosts/runtime/subagent-adapter.js";
export { workflowCallbacks } from "#hosts/runtime/workflow-callbacks.js";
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
const loadRunStorage = () => import("#hosts/workflow/run-storage.js");
const loadInProcessShim = () => import("#hosts/workflow/tools/in-process-shim.js");

export async function readRemoteChildBinding(sessionId: string, childSessionId: string) {
  const { readRemoteChildBinding: read } = await import("#hosts/workflow/runtime/child-binding.js");
  return read(sessionId, childSessionId);
}

export async function dispatchInProcessWebhook(token: string, request: Request) {
  const { dispatchInProcessWebhook: dispatch } = await loadInProcessShim();
  return dispatch(token, request);
}

export async function runWithInProcessWorkflowHost<T>(
  host: import("#execution/run-host.js").RunHost,
  fn: () => Promise<T>,
): Promise<T> {
  const { runWithInProcessWorkflowHost: run } = await loadInProcessShim();
  return run(host, fn);
}

export interface InProcessWorkflowAgentTurnResult {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly interactions?: readonly import("#channel/types.js").RelayedInteractionEvent[];
  readonly nextStreamIndex?: number;
  readonly reply?: string;
  readonly status: string;
  readonly usage?: import("#shared/token-usage.js").TokenUsage;
}

export interface InProcessWorkflowAgentRuntime {
  readonly agentNodeId?: string;
  readonly agentReference?: (
    sessionId?: string,
  ) => import("#execution/session/session-agent.js").SessionAgentReference | undefined;
  readonly agents?: Readonly<Record<string, { readonly description: string }>>;
  readonly agentsFor?: (
    sessionId: string,
  ) => Promise<Readonly<Record<string, { readonly description: string }>>>;
  readonly callbackBaseUrl?: () => string | undefined;
  readonly captureDynamicRemotes?: (
    sessionId?: string,
  ) => Readonly<
    Record<
      string,
      Omit<
        Pick<
          import("#compiler/types.js").ResolvedRuntimeRemoteAgentNode,
          | "auth"
          | "description"
          | "forwardPrincipal"
          | "headers"
          | "name"
          | "path"
          | "resolveUrl"
          | "url"
        >,
        "path"
      > & { readonly path?: string }
    >
  >;
  readonly delegated?: boolean;
  readonly readSandboxState?: (
    sessionId: string,
  ) => Promise<import("#sandbox/state.js").SandboxState | undefined>;
  readonly readToolStubs?: (
    sessionId: string,
  ) => Promise<import("#tool-stubs/types.js").StubScope | undefined>;
  readonly remoteAgents?: Readonly<
    Record<
      string,
      Omit<
        Pick<
          import("#compiler/types.js").ResolvedRuntimeRemoteAgentNode,
          | "auth"
          | "description"
          | "forwardPrincipal"
          | "headers"
          | "name"
          | "path"
          | "resolveUrl"
          | "url"
        >,
        "path"
      > & { readonly path?: string }
    >
  >;
  readonly remoteAgentsFor?: (
    sessionId: string,
  ) => Promise<
    Readonly<
      Record<
        string,
        Omit<
          Pick<
            import("#compiler/types.js").ResolvedRuntimeRemoteAgentNode,
            | "auth"
            | "description"
            | "forwardPrincipal"
            | "headers"
            | "name"
            | "path"
            | "resolveUrl"
            | "url"
          >,
          "path"
        > & { readonly path?: string }
      >
    >
  >;
  readonly rootSessionIdFor?: (sessionId: string) => string | undefined;
  readonly toolStubsHost?: import("#execution/tool-stub-host.js").ToolStubHost;
  send(
    sessionId: string,
    message: MessageContent,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly initiator?: SessionAuthContext | null;
      readonly model?: import("#tools/workflow-definition.js").AgentSessionModelSelection;
      readonly name?: string;
      readonly outputSchema?: import("#shared/json.js").JsonObject;
      readonly parent?: import("#shared/session-types.js").SessionParent;
      readonly parentSandboxSessionId?: string;
      readonly parentSessionId?: string;
      readonly steeredBy?: readonly SessionAuthContext[];
      readonly toolStubs?: import("#tool-stubs/types.js").StubScope;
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
  waitForResume?(sessionId: string, startIndex: number): Promise<InProcessWorkflowAgentTurnResult>;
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
    await import("#hosts/workflow/tools/in-process-runs.js");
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

export const workflowStorage = {
  async assertSessionAnchorKeyAvailable(sessionId: string): Promise<void> {
    await (await loadRunStorage()).assertSessionAnchorKeyAvailable(sessionId);
  },
  async readFirstRunNamespaceValue(runId: string, namespace: string): Promise<unknown> {
    return await (await loadRunStorage()).readFirstRunNamespaceValue(runId, namespace);
  },
  async readLatestRunNamespaceValue(runId: string, namespace: string): Promise<unknown> {
    return await (await loadRunStorage()).readLatestRunNamespaceValue(runId, namespace);
  },
  async writeRunNamespaceValue(runId: string, namespace: string, value: unknown): Promise<void> {
    await (await loadRunStorage()).writeRunNamespaceValue(runId, namespace, value);
  },
};

export function invocationContinuationToken(run: OwnedWorkflowRunRecord): string | undefined {
  return run.attributes[INVOCATION_TOKEN_ATTRIBUTE];
}

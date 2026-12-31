import type {
  RelayedInteractionEvent,
  RuntimeActionResultHookPayload,
  SubagentInteractionHookPayload,
} from "#channel/types.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import { withoutActiveContextScope } from "#context/container.js";
import type { WorkflowRunAddress, WorkflowRunsPort } from "#context/core-host.js";
import { createLogger, logError } from "#context/logging.js";
import {
  cancelRemoteAgentTurn,
  continueRemoteAgentSession,
  RemoteAgentSessionGoneError,
  resetRemoteAgentSession,
  resolveRemoteNodeUrl,
  respondToRemoteAgentSession,
  startRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import { holdForwardedCaller } from "#execution/agent-sessions/remote-session.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { childStreamPath, remoteChildBindingFrom } from "#execution/child-binding.js";
import { registerHost, registerInProcessRemoteBinding } from "#execution/hosts.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgentReference,
} from "#execution/session/session-agent.js";
import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import type { ToolStubHost } from "#execution/tool-stub-host.js";
import { createEveCallbackRoutePath, EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import type { SandboxState } from "#sandbox/state.js";
import type { StubScope } from "#tool-stubs/types.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
import type { RunHost, RunHook } from "#execution/run-host.js";
import { lookupCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { toContinuationWake } from "#execution/tools/workflow/continuation-state.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { FRAMEWORK_WORKFLOW_BODIES } from "#hosts/workflow/runtime/framework-workflow-bodies.js";
import { runWithInProcessWorkflowHost } from "#hosts/workflow/tools/in-process-shim.js";
import { runWorkflowToolRun } from "#hosts/workflow/tools/run.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext, SessionParent } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import { createUlid } from "#shared/ulid.js";

const ZERO_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

export interface InProcessWorkflowAgentTurnResult {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly interactions?: readonly RelayedInteractionEvent[];
  readonly nextStreamIndex?: number;
  readonly reply?: string;
  readonly status: string;
  readonly usage?: TokenUsage;
}

export type InProcessRemoteAgentNode = Omit<
  Pick<
    ResolvedRuntimeRemoteAgentNode,
    "auth" | "description" | "forwardPrincipal" | "headers" | "name" | "path" | "resolveUrl" | "url"
  >,
  "path"
> & { readonly path?: string };

export interface InProcessWorkflowAgentRuntime {
  readonly agentNodeId?: string;
  readonly agentReference?: (sessionId?: string) => SessionAgentReference | undefined;
  readonly agents?: Readonly<Record<string, { readonly description: string }>>;
  readonly agentsFor?: (
    sessionId: string,
  ) => Promise<Readonly<Record<string, { readonly description: string }>>>;
  readonly callbackBaseUrl?: () => string | undefined;
  readonly captureDynamicRemotes?: (
    sessionId?: string,
  ) => Readonly<Record<string, InProcessRemoteAgentNode>>;
  readonly delegated?: boolean;
  readonly readSandboxState?: (sessionId: string) => Promise<SandboxState | undefined>;
  readonly readToolStubs?: (sessionId: string) => Promise<StubScope | undefined>;
  readonly remoteAgents?: Readonly<Record<string, InProcessRemoteAgentNode>>;
  readonly remoteAgentsFor?: (
    sessionId: string,
  ) => Promise<Readonly<Record<string, InProcessRemoteAgentNode>>>;
  readonly rootSessionIdFor?: (sessionId: string) => string | undefined;
  readonly toolStubsHost?: ToolStubHost;
  send(
    sessionId: string,
    message: MessageContent,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly initiator?: SessionAuthContext | null;
      readonly model?: AgentSessionModelSelection;
      readonly name?: string;
      readonly outputSchema?: JsonObject;
      readonly parent?: SessionParent;
      readonly parentSandboxSessionId?: string;
      readonly parentSessionId?: string;
      readonly steeredBy?: readonly SessionAuthContext[];
      readonly toolStubs?: StubScope;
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

const log = createLogger("hosts.workflow.in-process-runs");
const OWNER_INBOX_PREFIX = "eve:fenced-workflow:";
const FRAMEWORK_BODIES = new Map(
  FRAMEWORK_WORKFLOW_BODIES.map(({ body, workflowId }) => [workflowId, body]),
);

interface HookChannel<T> {
  readonly queue: T[];
  readonly waiters: Array<(result: IteratorResult<T, undefined>) => void>;
  claimed: boolean;
  closed: boolean;
}

function createHookBroker() {
  const channels = new Map<string, HookChannel<unknown>>();

  const ensure = (token: string): HookChannel<unknown> => {
    let channel = channels.get(token);
    if (channel === undefined) {
      channel = { claimed: false, closed: false, queue: [], waiters: [] };
      channels.set(token, channel);
    }
    return channel;
  };

  return {
    open<T>(token: string): RunHook<T> {
      const channel = ensure(token) as HookChannel<T>;
      let claimedByThisHandle = false;
      const close = () => {
        if (channel.claimed && !claimedByThisHandle) return;
        channel.closed = true;
        for (const resolve of channel.waiters.splice(0)) {
          resolve({ done: true, value: undefined });
        }
        channels.delete(token);
      };
      const iterator: AsyncIterator<T> = {
        next() {
          if (channel.queue.length > 0) {
            return Promise.resolve({ done: false, value: channel.queue.shift()! });
          }
          if (channel.closed) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve) => {
            channel.waiters.push(resolve);
          });
        },
        return() {
          close();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
      return {
        token,
        claim: async () => {
          if (channel.closed) return false;
          if (claimedByThisHandle) return true;
          if (channel.claimed) return false;
          channel.claimed = true;
          claimedByThisHandle = true;
          return true;
        },
        dispose: async () => close(),
        [Symbol.asyncIterator]: () => iterator,
      };
    },
    deliver(token: string, payload: unknown): boolean {
      const channel = channels.get(token);
      if (channel === undefined || channel.closed) return false;
      const waiter = channel.waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value: payload });
      else channel.queue.push(payload);
      return true;
    },
    closeAll() {
      for (const channel of channels.values()) {
        channel.closed = true;
        for (const resolve of channel.waiters.splice(0)) {
          resolve({ done: true, value: undefined });
        }
      }
      channels.clear();
    },
  };
}

type WorkflowOwnerTarget =
  | { readonly agent: Extract<SessionAgentReference, { readonly kind: "runtime" }> }
  | {
      readonly bundle: {
        readonly nodeId?: string;
        readonly source: Extract<SessionAgentReference, { readonly kind: "bundle" }>["source"];
      };
    };

const MAX_COMPLETED_HOOK_TOKENS = 1024;

export function createInProcessWorkflowRunsPort(options: {
  readonly agentRuntime?: InProcessWorkflowAgentRuntime;
  readonly onWake: (sessionId: string, wake: ContinuationWakePayload) => Promise<void> | void;
}): { readonly port: WorkflowRunsPort; close(): Promise<void> } {
  const hooks = createHookBroker();
  const unregisterHost = registerHost({
    cancelRun: () => undefined,
    deliver: async (token, payload) => (hooks.deliver(token, payload) ? "delivered" : undefined),
    runEnded: () => undefined,
  });
  const runs = new Map<
    string,
    {
      readonly delegated: boolean;
      readonly dynamicRemotes?: Readonly<Record<string, InProcessRemoteAgentNode>>;
      readonly hookToken: string;
      readonly ownerTarget: WorkflowOwnerTarget;
      readonly sessionId: string;
      ended: boolean;
      finished?: Promise<void>;
    }
  >();
  const activeByHookToken = new Map<string, string>();
  const completedByHookToken = new Map<string, string>();
  const activeSleepTimers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const runHostFor = (
    runId: string,
    parentSessionId: string,
    dynamicRemotes?: Readonly<Record<string, InProcessRemoteAgentNode>>,
  ): RunHost => {
    let seq = 0;
    const agentRt = options.agentRuntime;
    const resolveRemoteAgent = async (
      name: string,
    ): Promise<InProcessRemoteAgentNode | undefined> => {
      if (dynamicRemotes?.[name] !== undefined) return dynamicRemotes[name];
      if (agentRt === undefined) return undefined;
      if (agentRt.remoteAgentsFor !== undefined) {
        return (await agentRt.remoteAgentsFor(parentSessionId))[name];
      }
      return agentRt.remoteAgents?.[name];
    };
    const pinRemote = (
      remote: InProcessRemoteAgentNode,
      url: string,
    ): Pick<
      ResolvedRuntimeRemoteAgentNode,
      "auth" | "headers" | "name" | "path" | "resolveUrl" | "url"
    > => ({
      ...remote,
      path: remote.path ?? EVE_SESSION_ROUTE_PATH,
      resolveUrl: undefined,
      url,
    });
    const dispatchChild = (
      childSessionId: string,
      input: {
        readonly auth: {
          readonly current: SessionAuthContext | null;
          readonly initiator?: SessionAuthContext | null;
          readonly steeredBy?: readonly SessionAuthContext[];
        };
        readonly callId?: string;
        readonly context?: {
          readonly parent?: SessionParent;
          readonly sandbox?: { readonly sessionId: string };
          readonly toolStubs?: StubScope;
        };
        readonly key: string;
        readonly message: MessageContent<string | URL>;
        readonly model?: AgentSessionModelSelection;
        readonly name: string;
        readonly outputSchema?: JsonObject;
        readonly replyId?: string;
        readonly replyTo: string;
      },
    ): string => {
      const deliveryId = `wf_del_${createUlid()}`;
      if (agentRt === undefined) return deliveryId;
      const parentStubs = input.context?.toolStubs;
      const childToolStubs: StubScope | undefined =
        parentStubs !== undefined
          ? {
              ...parentStubs,
              agentPath: parentStubs.agentPath
                ? `${parentStubs.agentPath}/${input.name}`
                : input.name,
            }
          : undefined;
      void withoutActiveContextScope(async () => {
        let turn = await agentRt.send(childSessionId, input.message as MessageContent, {
          auth: input.auth.current,
          ...(input.auth.initiator !== undefined && { initiator: input.auth.initiator }),
          name: input.name,
          ...(input.model !== undefined && { model: input.model }),
          ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
          ...(input.context?.parent !== undefined && { parent: input.context.parent }),
          ...(input.context?.sandbox?.sessionId !== undefined && {
            parentSandboxSessionId: input.context.sandbox.sessionId,
          }),
          parentSessionId,
          ...(input.auth.steeredBy !== undefined &&
            input.auth.steeredBy.length > 0 && { steeredBy: input.auth.steeredBy }),
          ...(childToolStubs !== undefined && { toolStubs: childToolStubs }),
        });
        let totalUsage: TokenUsage =
          turn.usage === undefined ? ZERO_USAGE : addTokenUsage(ZERO_USAGE, turn.usage);
        while (
          turn.status === "awaiting-input" &&
          turn.interactions !== undefined &&
          turn.interactions.length > 0 &&
          agentRt.respond !== undefined
        ) {
          const allSignIns = turn.interactions.every(
            (event) => event.type === "interaction.opened" && event.data.request.kind === "sign-in",
          );
          if (allSignIns && agentRt.waitForResume !== undefined) {
            const resumed = agentRt.waitForResume(childSessionId, turn.nextStreamIndex ?? 0);
            const relayPayload: SubagentInteractionHookPayload = {
              callId: input.callId ?? input.key,
              childSessionId,
              events: turn.interactions,
              kind: "subagent-interaction",
              route: {
                childContinuationToken: `subagent:${childSessionId}`,
              },
              subagentName: input.name,
            };
            hooks.deliver(input.replyTo, relayPayload);
            turn = await resumed;
            if (turn.usage !== undefined) {
              totalUsage = addTokenUsage(totalUsage, turn.usage);
            }
            continue;
          }
          const answerToken = `eve:in-process-child-ask:${runId}:${String(seq++)}`;
          const answerHook = hooks.open<{
            readonly kind?: string;
            readonly requestId?: string;
            readonly responderAuth?: SessionAuthContext | null;
            readonly response?: {
              readonly optionId?: string;
              readonly status?: string;
              readonly text?: string;
            };
          }>(answerToken);
          const relayPayload: SubagentInteractionHookPayload = {
            callId: input.callId ?? input.key,
            childSessionId,
            events: turn.interactions,
            kind: "subagent-interaction",
            route: {
              childContinuationToken: `subagent:${childSessionId}`,
              childSessionInbox: { inbox: answerToken, sessionId: childSessionId },
            },
            subagentName: input.name,
          };
          hooks.deliver(input.replyTo, relayPayload);
          let answeredAny = false;
          try {
            for await (const decision of answerHook) {
              if (decision?.kind === "answer" && typeof decision.requestId === "string") {
                answeredAny = true;
                turn = await agentRt.respond(
                  childSessionId,
                  [
                    {
                      interactionId: decision.requestId,
                      ...(decision.response?.optionId !== undefined && {
                        optionId: decision.response.optionId,
                      }),
                      ...(decision.response?.text !== undefined && {
                        text: decision.response.text,
                      }),
                    },
                  ],
                  { auth: decision.responderAuth ?? null },
                );
                if (turn.usage !== undefined) {
                  totalUsage = addTokenUsage(totalUsage, turn.usage);
                }
                if (
                  turn.status !== "awaiting-input" ||
                  (turn.interactions !== undefined && turn.interactions.length > 0)
                ) {
                  break;
                }
              } else {
                break;
              }
            }
          } finally {
            await answerHook.dispose();
          }
          if (!answeredAny) break;
        }
        return { ...turn, usage: totalUsage };
      })
        .then((turn) => {
          const succeededOutput = (
            input.outputSchema !== undefined ? (turn.data ?? null) : (turn.reply ?? null)
          ) as JsonValue;
          const payload: RuntimeActionResultHookPayload = {
            kind: "runtime-action-result",
            results: [
              {
                callId: input.callId ?? input.key,
                kind: "subagent-result",
                origin: "child",
                outcome: {
                  kind: "parked",
                  result:
                    turn.status === "completed"
                      ? { kind: "succeeded", output: succeededOutput }
                      : turn.status === "cancelled"
                        ? { kind: "cancelled" }
                        : {
                            error:
                              turn.error instanceof Error
                                ? turn.error.message
                                : typeof turn.error === "object" &&
                                    turn.error !== null &&
                                    "message" in turn.error
                                  ? String((turn.error as { readonly message: unknown }).message)
                                  : "Agent turn failed.",
                            kind: "failed",
                          },
                  usageDelta: turn.usage ?? ZERO_USAGE,
                },
                output:
                  turn.status === "completed"
                    ? { type: "json", value: succeededOutput }
                    : { type: "error-text", value: "Agent turn failed." },
                ...(input.replyId !== undefined && { replyId: input.replyId }),
                subagentName: input.name,
              },
            ],
          };
          hooks.deliver(input.replyTo, payload);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const payload: RuntimeActionResultHookPayload = {
            kind: "runtime-action-result",
            results: [
              {
                callId: input.callId ?? input.key,
                kind: "subagent-result",
                origin: "child",
                outcome: {
                  kind: "parked",
                  result: { error: message, kind: "failed" },
                  usageDelta: ZERO_USAGE,
                },
                output: { type: "error-text", value: message },
                ...(input.replyId !== undefined && { replyId: input.replyId }),
                subagentName: input.name,
              },
            ],
          };
          hooks.deliver(input.replyTo, payload);
        });
      return deliveryId;
    };
    const agentSessions: RunHost["agentSessions"] =
      agentRt === undefined
        ? {
            async open() {
              throw new Error("ctx.agent inside defineWorkflowTool requires the Workflow host.");
            },
            async send() {
              throw new Error("ctx.agent inside defineWorkflowTool requires the Workflow host.");
            },
            async cancelTurn() {},
            async end() {},
            async stopLate() {},
          }
        : {
            async open(input) {
              const remote = await resolveRemoteAgent(input.name);
              if (remote !== undefined) {
                holdForwardedCaller(remote, input.auth.steeredBy, input.name);
                const callbackBaseUrl =
                  agentRt.callbackBaseUrl?.() ??
                  process.env.WORKFLOW_LOCAL_BASE_URL ??
                  process.env.EVE_CALLBACK_BASE_URL ??
                  "";
                const resolvedUrl = await resolveRemoteNodeUrl(remote);
                const nodeId = `subagents/${input.name}`;
                const resolvedRemote: ResolvedRuntimeRemoteAgentNode = {
                  ...remote,
                  exportName: "default",
                  kind: "remote",
                  logicalPath: `${nodeId}.ts`,
                  nodeId,
                  path: remote.path ?? EVE_SESSION_ROUTE_PATH,
                  resolveUrl: undefined,
                  sourceId: `${nodeId}.ts`,
                  sourceKind: "module",
                  url: resolvedUrl,
                };
                const callId = input.callId ?? input.key;
                const started = await startRemoteAgentSession({
                  action: {
                    callId,
                    description: remote.description,
                    input: {
                      message: JSON.parse(JSON.stringify(input.message)) as JsonValue,
                      ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
                    },
                    kind: "remote-agent-call",
                    name: input.name,
                    nodeId,
                    remoteAgentName: input.name,
                  },
                  auth: input.auth.current,
                  callbackBaseUrl,
                  capabilities: input.context.capabilities,
                  initiatorAuth: input.auth.initiator,
                  originAudience: input.context.trace.originAudience,
                  parent: { continuationToken: input.replyTo },
                  remote: resolvedRemote,
                  session: {
                    continuationToken:
                      input.context.continuationToken ?? input.context.parent.sessionId,
                  },
                });
                registerInProcessRemoteBinding(
                  parentSessionId,
                  started.sessionId,
                  remoteChildBindingFrom({
                    callId,
                    earlierProtocol: started.earlierProtocol,
                    name: input.name,
                    sessionId: started.sessionId,
                    streamPath: childStreamPath({
                      callId,
                      kind: "remote",
                      parentSessionId,
                      sessionId: started.sessionId,
                    }),
                    url: resolvedUrl,
                  }),
                );
                return {
                  address: {
                    callbackBaseUrl,
                    ...(started.earlierProtocol !== undefined && {
                      earlierProtocol: started.earlierProtocol,
                    }),
                    ...(remote.forwardPrincipal === true && { forwardPrincipal: true }),
                    kind: "remote",
                    name: input.name,
                    nodeId,
                    sessionId: started.sessionId,
                    url: resolvedUrl,
                  },
                  ...(started.deliveryId !== undefined && { deliveryId: started.deliveryId }),
                };
              }
              const childSessionId = `wf_agent_${createUlid()}`;
              const { model: rawModel, ...restInput } = input;
              const normalizedModel: AgentSessionModelSelection | undefined =
                rawModel !== undefined && typeof rawModel === "object" && "id" in rawModel
                  ? {
                      model: rawModel.id,
                      ...(rawModel.contextWindowTokens !== undefined && {
                        modelContextWindowTokens: rawModel.contextWindowTokens,
                      }),
                      ...(rawModel.reasoning !== undefined && {
                        reasoning: rawModel.reasoning,
                      }),
                    }
                  : rawModel;
              const deliveryId = dispatchChild(childSessionId, {
                ...restInput,
                ...(normalizedModel !== undefined && { model: normalizedModel }),
              });
              return {
                address: {
                  continuationToken: `subagent:${childSessionId}`,
                  kind: "local",
                  name: input.name,
                  nodeId: input.name,
                  sessionId: childSessionId,
                },
                deliveryId,
              };
            },
            async send(input) {
              if (input.address.kind === "remote") {
                const remote = await resolveRemoteAgent(input.address.name);
                if (remote === undefined) {
                  throw new Error(`Unknown remote agent "${input.address.name}".`);
                }
                holdForwardedCaller(
                  {
                    forwardPrincipal:
                      remote.forwardPrincipal === true || input.address.forwardPrincipal === true,
                  },
                  input.auth.steeredBy,
                  input.address.name,
                );
                const callbackBase =
                  input.address.callbackBaseUrl ||
                  agentRt.callbackBaseUrl?.() ||
                  process.env.WORKFLOW_LOCAL_BASE_URL ||
                  process.env.EVE_CALLBACK_BASE_URL ||
                  "";
                const callbackUrl = new URL(
                  createEveCallbackRoutePath(input.replyTo),
                  callbackBase.endsWith("/") ? callbackBase : `${callbackBase}/`,
                ).toString();
                const continued = await continueRemoteAgentSession({
                  auth: input.auth.current,
                  callback: {
                    callId: input.callId ?? input.key,
                    subagentName: input.address.name,
                    token: input.replyTo,
                    url: callbackUrl,
                  },
                  earlierProtocol: input.address.earlierProtocol,
                  idempotencyKey: input.key,
                  message: input.message,
                  outputSchema: input.outputSchema,
                  remote: {
                    ...remote,
                    exportName: "default",
                    kind: "remote",
                    logicalPath: `${input.address.nodeId}.ts`,
                    nodeId: input.address.nodeId,
                    path: remote.path ?? EVE_SESSION_ROUTE_PATH,
                    resolveUrl: undefined,
                    sourceId: `${input.address.nodeId}.ts`,
                    sourceKind: "module",
                    url: input.address.url,
                  },
                  sessionId: input.address.sessionId,
                });
                return {
                  ...(continued.deliveryId !== undefined && { deliveryId: continued.deliveryId }),
                  sessionId: input.address.sessionId,
                };
              }
              const childSessionId = input.address.sessionId;
              const deliveryId = dispatchChild(childSessionId, {
                ...input,
                key: input.key,
                name: input.address.name,
              });
              return { deliveryId, sessionId: childSessionId };
            },
            async cancelTurn(opened) {
              if (opened.address.kind === "remote") {
                const remote = await resolveRemoteAgent(opened.address.name);
                if (remote !== undefined) {
                  await cancelRemoteAgentTurn({
                    remote: pinRemote(remote, opened.address.url),
                    sessionId: opened.address.sessionId,
                  });
                }
                return;
              }
              await agentRt.cancel(opened.address.sessionId, opened.address.name);
            },
            async end({ sessions }) {
              await Promise.all(
                sessions.map(async (s) => {
                  if (s.address.kind === "remote") {
                    const remote = await resolveRemoteAgent(s.address.name);
                    if (remote !== undefined) {
                      await resetRemoteAgentSession({
                        reason: "workflow-ended",
                        remote: pinRemote(remote, s.address.url),
                        sessionId: s.address.sessionId,
                      }).catch(() => {});
                    }
                    return;
                  }
                  await agentRt.end(s.address.sessionId, s.address.name).catch(() => {});
                }),
              );
            },
            async stopLate(opened) {
              if (opened.address.kind === "remote") {
                const remote = await resolveRemoteAgent(opened.address.name);
                if (remote !== undefined) {
                  await resetRemoteAgentSession({
                    reason: "workflow-ended",
                    remote: pinRemote(remote, opened.address.url),
                    sessionId: opened.address.sessionId,
                  }).catch(() => {});
                }
                return;
              }
              await agentRt.end(opened.address.sessionId, opened.address.name).catch(() => {});
            },
          };
    return {
      agentSessions,
      ...(agentRt?.toolStubsHost !== undefined && { toolStubs: agentRt.toolStubsHost }),
      runId: () => runId,
      createHook: <T>(token = `eve:in-process:${runId}:${String(seq++)}`) => hooks.open<T>(token),
      createRemoteReplyHook: async <T>() =>
        hooks.open<T>(remoteReplyHookToken(crypto.randomUUID())),
      sleep: (ms) =>
        new Promise((resolve) => {
          if (closed) {
            resolve();
            return;
          }
          const MAX_TIMEOUT_MS = 2_147_483_647;
          const deadline = Date.now() + Math.max(0, ms);
          const schedule = () => {
            if (closed) return;
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              resolve();
              return;
            }
            const timer = setTimeout(
              () => {
                activeSleepTimers.delete(timer);
                schedule();
              },
              Math.min(remaining, MAX_TIMEOUT_MS),
            );
            timer.unref?.();
            activeSleepTimers.add(timer);
          };
          schedule();
        }),
      async resumeHook(token, payload) {
        if (hooks.deliver(token, payload)) return;
        if (token.startsWith(OWNER_INBOX_PREFIX)) {
          const sessionId = token.slice(OWNER_INBOX_PREFIX.length);
          const batch =
            typeof payload === "object" &&
            payload !== null &&
            (payload as { readonly kind?: unknown }).kind === "workflow-batch" &&
            Array.isArray((payload as { readonly messages?: unknown }).messages)
              ? (payload as { readonly messages: readonly WorkflowToolRunMessage[] }).messages
              : [payload as WorkflowToolRunMessage | undefined];
          for (const msg of batch) {
            if (
              msg !== undefined &&
              (msg.kind === "started" ||
                msg.kind === "reply" ||
                msg.kind === "usage" ||
                msg.kind === "outcome" ||
                msg.kind === "agent-started" ||
                msg.kind === "agent-sent" ||
                (msg.kind === "request" &&
                  (msg.request.kind === "ask" || msg.request.kind === "relay")) ||
                msg.kind === "withdraw")
            ) {
              await options.onWake(sessionId, toContinuationWake(msg));
            }
          }
        }
      },
      resolveWorkflow: (id) => FRAMEWORK_BODIES.get(id) ?? lookupCodeWorkflow(id),
    };
  };

  const pendingStarts = new Map<string, Promise<WorkflowRunAddress>>();

  const port: WorkflowRunsPort = {
    async start(request) {
      const sessionId = request.sessionId;
      if (sessionId === undefined) {
        throw new Error("defineWorkflowTool requires an active sessionId.");
      }
      const existingRunId =
        activeByHookToken.get(request.hookToken) ?? completedByHookToken.get(request.hookToken);
      if (existingRunId !== undefined) {
        return { hookToken: request.hookToken, runId: existingRunId };
      }
      const pendingStart = pendingStarts.get(request.hookToken);
      if (pendingStart !== undefined) {
        return await pendingStart;
      }
      const startPromise = (async (): Promise<WorkflowRunAddress> => {
        const runId = `wrun_in_process_${createUlid()}`;
        const dynamicRemotes = options.agentRuntime?.captureDynamicRemotes?.(sessionId);
        const currentAuth = request.auth.current as SessionAuthContext | null;
        const initiatorAuth = request.auth.initiator as SessionAuthContext | null;
        const steeredByAuth = Array.isArray(request.auth.steeredBy)
          ? (request.auth.steeredBy as readonly SessionAuthContext[])
          : undefined;
        const turn = { id: request.turnId, sequence: request.sequence };
        const [sandboxState, toolStubs, resolvedAgents, resolvedRemotes] = await Promise.all([
          options.agentRuntime?.readSandboxState?.(sessionId),
          options.agentRuntime?.readToolStubs?.(sessionId),
          options.agentRuntime?.agentsFor?.(sessionId),
          options.agentRuntime?.remoteAgentsFor?.(sessionId),
        ]);
        const baseRemotes = resolvedRemotes ?? options.agentRuntime?.remoteAgents;
        const mergedRemotes =
          dynamicRemotes !== undefined && Object.keys(dynamicRemotes).length > 0
            ? { ...baseRemotes, ...dynamicRemotes }
            : baseRemotes;
        const remoteAgentNames =
          mergedRemotes !== undefined ? Object.keys(mergedRemotes) : undefined;
        const baseAgents = resolvedAgents ?? options.agentRuntime?.agents ?? {};
        const mergedAgents =
          dynamicRemotes !== undefined && Object.keys(dynamicRemotes).length > 0
            ? {
                ...baseAgents,
                ...Object.fromEntries(
                  Object.entries(dynamicRemotes).map(([name, remoteDef]) => [
                    name,
                    { description: remoteDef.description },
                  ]),
                ),
              }
            : baseAgents;
        const resolvedAgentRef = options.agentRuntime?.agentReference?.(sessionId);
        let releaseRunHold: (() => void) | undefined;
        if (resolvedAgentRef?.kind === "runtime") {
          try {
            releaseRunHold = holdSessionAgent(resolveHeldSessionAgent(resolvedAgentRef.id));
          } catch {
            releaseRunHold = undefined;
          }
        }
        const ownerTarget =
          resolvedAgentRef?.kind === "bundle"
            ? {
                bundle: {
                  ...(resolvedAgentRef.nodeId !== undefined && { nodeId: resolvedAgentRef.nodeId }),
                  source: resolvedAgentRef.source,
                },
              }
            : {
                agent:
                  resolvedAgentRef ??
                  ({
                    id: sessionId,
                    kind: "runtime",
                  } as const),
              };
        const isDelegated =
          request.delegated === true ||
          options.agentRuntime?.delegated === true ||
          sessionId.includes(SUBAGENT_SESSION_MARKER) ||
          sessionId.startsWith("wf_agent_");
        const rootSessionId = options.agentRuntime?.rootSessionIdFor?.(sessionId) ?? sessionId;
        const workflowInput: WorkflowToolRunInput = {
          agentContext: {
            ...ownerTarget,
            agents: mergedAgents,
            ...(request.capabilities !== undefined && { capabilities: request.capabilities }),
            ...(isDelegated && { delegated: true }),
            dynamicSelections: {},
            parent: { callId: request.callId, rootSessionId, sessionId, turn },
            ...(remoteAgentNames !== undefined &&
              remoteAgentNames.length > 0 && { remoteAgents: remoteAgentNames }),
            sandbox: {
              sessionId,
              ...(sandboxState !== undefined && { state: sandboxState }),
            },
            ...(toolStubs !== undefined && { toolStubs }),
            trace: { originAudience: "private" },
          },
          callId: request.callId,
          entry: request.entry,
          ...(request.executeInput !== undefined && { executeInput: request.executeInput }),
          hookToken: request.hookToken,
          input: request.input,
          owner: { inbox: `${OWNER_INBOX_PREFIX}${sessionId}` },
          session: {
            auth: {
              current: currentAuth,
              initiator: initiatorAuth,
              ...(steeredByAuth !== undefined &&
                steeredByAuth.length > 0 && { steeredBy: steeredByAuth }),
            },
            id: sessionId,
            turn,
          },
          stepIndex: request.stepIndex,
          toolName: request.toolName,
          workflowId: request.workflowId,
        };
        const entry: {
          readonly delegated: boolean;
          readonly dynamicRemotes?: Readonly<Record<string, InProcessRemoteAgentNode>>;
          readonly hookToken: string;
          readonly ownerTarget: WorkflowOwnerTarget;
          readonly sessionId: string;
          ended: boolean;
          finished?: Promise<void>;
        } = {
          delegated: isDelegated,
          ...(dynamicRemotes !== undefined && { dynamicRemotes }),
          ended: false,
          hookToken: request.hookToken,
          ownerTarget,
          sessionId,
        };
        runs.set(runId, entry);
        activeByHookToken.set(request.hookToken, runId);
        const host = runHostFor(runId, sessionId, dynamicRemotes);
        entry.finished = withoutActiveContextScope(() =>
          runWithInProcessWorkflowHost(host, () => runWorkflowToolRun(workflowInput, host)),
        )
          .catch((error: unknown) => {
            logError(log, "in-process workflow tool run failed", error, {
              runId,
              toolName: request.toolName,
            });
          })
          .finally(() => {
            releaseRunHold?.();
            entry.ended = true;
            runs.delete(runId);
            activeByHookToken.delete(request.hookToken);
            completedByHookToken.set(request.hookToken, runId);
            if (completedByHookToken.size > MAX_COMPLETED_HOOK_TOKENS) {
              const oldest = completedByHookToken.keys().next().value;
              if (oldest !== undefined) completedByHookToken.delete(oldest);
            }
          });
        return { hookToken: request.hookToken, runId };
      })();
      const trackedStart = startPromise.finally(() => {
        if (pendingStarts.get(request.hookToken) === trackedStart) {
          pendingStarts.delete(request.hookToken);
        }
      });
      pendingStarts.set(request.hookToken, trackedStart);
      return await trackedStart;
    },
    async sendRemoteAnswer(address: WorkflowRunAddress, input) {
      const { remote, responderAuth, response } = input;
      const run = runs.get(address.runId);
      const sessionId = run?.sessionId ?? address.runId;
      const remoteDef =
        run?.dynamicRemotes?.[remote.name] ??
        (await options.agentRuntime?.remoteAgentsFor?.(sessionId))?.[remote.name] ??
        options.agentRuntime?.remoteAgents?.[remote.name];
      const headers: Record<string, string> = {};
      if (remoteDef?.headers !== undefined) {
        Object.assign(
          headers,
          typeof remoteDef.headers === "function" ? await remoteDef.headers() : remoteDef.headers,
        );
      }
      if (remoteDef?.auth !== undefined) {
        Object.assign(headers, (await remoteDef.auth()).headers);
      }
      try {
        const receipt = await respondToRemoteAgentSession({
          auth: responderAuth ?? null,
          headers,
          ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
          remote,
          responses: [response],
        });
        return { kind: "delivered", ...(receipt !== undefined && { receipt }) };
      } catch (error) {
        if (error instanceof RemoteAgentSessionGoneError) {
          return { kind: "gone" };
        }
        throw error;
      }
    },
    async send(address: WorkflowRunAddress, command) {
      let delivered: unknown = command;
      if (command.kind === "call") {
        const run = runs.get(address.runId);
        const sessionId = run?.sessionId ?? address.runId;
        const raw = command as {
          readonly auth?: unknown;
          readonly call?: unknown;
          readonly callId?: string;
          readonly executeInput?: unknown;
          readonly input?: unknown;
          readonly sequence?: number;
          readonly stepIndex?: number;
          readonly turnId?: string;
        };
        if (raw.call === undefined && typeof raw.callId === "string") {
          const [resolvedAgents, resolvedRemotes] = await Promise.all([
            options.agentRuntime?.agentsFor?.(sessionId),
            options.agentRuntime?.remoteAgentsFor?.(sessionId),
          ]);
          const baseRemotes = resolvedRemotes ?? options.agentRuntime?.remoteAgents;
          const mergedRemotes =
            run?.dynamicRemotes !== undefined && Object.keys(run.dynamicRemotes).length > 0
              ? { ...baseRemotes, ...run.dynamicRemotes }
              : baseRemotes;
          const remoteAgentNames =
            mergedRemotes !== undefined ? Object.keys(mergedRemotes) : undefined;
          const baseAgents = resolvedAgents ?? options.agentRuntime?.agents ?? {};
          const mergedAgents =
            run?.dynamicRemotes !== undefined && Object.keys(run.dynamicRemotes).length > 0
              ? {
                  ...baseAgents,
                  ...Object.fromEntries(
                    Object.entries(run.dynamicRemotes).map(([name, remoteDef]) => [
                      name,
                      { description: remoteDef.description },
                    ]),
                  ),
                }
              : baseAgents;
          const rootSessionId = options.agentRuntime?.rootSessionIdFor?.(sessionId) ?? sessionId;
          const servedOwnerTarget = run?.ownerTarget ?? {
            agent: { id: sessionId, kind: "runtime" as const },
          };
          const servedDelegated =
            run?.delegated === true ||
            options.agentRuntime?.delegated === true ||
            sessionId.includes(SUBAGENT_SESSION_MARKER) ||
            sessionId.startsWith("wf_agent_");
          delivered = {
            call: {
              agentContext: {
                ...servedOwnerTarget,
                agents: mergedAgents,
                ...(servedDelegated && { delegated: true }),
                dynamicSelections: {},
                parent: {
                  callId: raw.callId,
                  rootSessionId,
                  sessionId,
                  turn: { id: raw.turnId ?? "turn_0", sequence: raw.sequence ?? 0 },
                },
                ...(remoteAgentNames !== undefined &&
                  remoteAgentNames.length > 0 && { remoteAgents: remoteAgentNames }),
                sandbox: { sessionId },
                trace: { originAudience: "private" },
              },
              auth: raw.auth ?? { current: null, initiator: null },
              callId: raw.callId,
              ...(raw.executeInput !== undefined && { executeInput: raw.executeInput }),
              input: raw.input ?? {},
              sequence: raw.sequence ?? 0,
              stepIndex: raw.stepIndex ?? 0,
              turnId: raw.turnId ?? "turn_0",
            },
            kind: "call",
          };
        }
      }
      return hooks.deliver(address.hookToken, delivered);
    },
    async interrupt(address: WorkflowRunAddress) {
      hooks.deliver(address.hookToken, { kind: "interrupt" });
    },
    async stop(targets, stop, stopOptions) {
      const pending: Promise<void>[] = [];
      for (const { address } of targets) {
        hooks.deliver(address.hookToken, stop);
        const run = runs.get(address.runId);
        if (stopOptions?.waitForEnd === true && run?.finished !== undefined) {
          pending.push(run.finished);
        }
      }
      if (pending.length > 0) await Promise.all(pending);
    },
  };

  return {
    port,
    async close() {
      closed = true;
      for (const timer of activeSleepTimers) clearTimeout(timer);
      activeSleepTimers.clear();
      unregisterHost();
      const pending: Promise<void>[] = [];
      for (const entry of runs.values()) {
        if (!entry.ended) {
          hooks.deliver(entry.hookToken, { kind: "end", reason: "runtime-closed" });
          if (entry.finished !== undefined) pending.push(entry.finished);
        }
      }
      if (pending.length > 0) {
        hooks.closeAll();
        await Promise.all(pending);
      } else {
        hooks.closeAll();
      }
      runs.clear();
      activeByHookToken.clear();
      completedByHookToken.clear();
    },
  };
}

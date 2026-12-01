import type { RunInput, SessionCommand, SessionCommandResult } from "#channel/types.js";
import { SessionStrandedError } from "#channel/session-stranded-error.js";
import type { SessionAuth } from "#context/session-context.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import type { RemoteAgentBinding } from "#eve-channel/support.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { createWorkflowCallbackUrl } from "#execution/workflow-callback-url.js";
import {
  cancelRemoteAgentTurn,
  continueRemoteAgentSession,
  remoteAgentCredentials,
  resetRemoteAgentSession,
  resolveRemoteAgentForAction,
  startRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import { loadAgentRoster, type AgentRoster } from "#execution/agent-sessions/roster.js";
import type { AgentSessionRuntimeOverrides } from "#execution/agent-sessions/runtime-overrides.js";
import type { SubagentStartTarget } from "#execution/agent-sessions/target.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import { createLogger, logError } from "#internal/logging.js";
import { createEveCallbackRoutePath } from "#protocol/routes.js";
import { turnSteeredMessage } from "#runtime/connections/identity-hold.js";
import type { RemoteAgentCredentials } from "#runtime/subagents/dynamic-remote-agent-config.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#runtime/types.js";
import type { RunAgentSessions } from "#execution/run-host.js";
import { isRemoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import type { SubagentParentContext } from "#subagents/invocation.js";
import { buildSubagentRunInput } from "#subagents/tool.js";
import { resolveConversationId } from "#shared/conversation-identity.js";
import type { JsonObject } from "#shared/json.js";
import { parseJsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { stubToolPath } from "#tool-stubs/target.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
import { agentDelegation } from "#tracing/eve/delegation.js";

const log = createLogger("execution.agent-sessions");

export type AgentSessionAddress =
  | {
      readonly kind: "local";
      readonly name: string;
      readonly nodeId: string;
      readonly sessionId: string;
      readonly continuationToken: string;
    }
  | {
      readonly callbackBaseUrl: string;
      readonly kind: "remote";
      readonly forwardPrincipal?: boolean;
      readonly name: string;
      readonly nodeId: string;
      readonly resolverId?: string;
      readonly dynamicBinding?: DynamicRemoteBinding;
      readonly sessionId: string;
      readonly url: string;
      readonly earlierProtocol?: number;
    };

export interface OpenedAgentSession {
  readonly address: AgentSessionAddress;
  readonly context: AgentSessionContext;
  readonly key: string;
}

export type LocalAgentSession = OpenedAgentSession & {
  readonly address: Extract<AgentSessionAddress, { readonly kind: "local" }>;
};

export type RemoteAgentSession = OpenedAgentSession & {
  readonly address: Extract<AgentSessionAddress, { readonly kind: "remote" }>;
};

export interface AgentSessionReceipt {
  readonly sessionId: string;
  readonly deliveryId?: string;
}

export interface AgentSessionMessage {
  readonly auth: SessionAuth;
  readonly message: MessageContent<string | URL>;
  readonly outputSchema?: JsonObject;
  readonly replyTo: string;
}

export type AgentSessionOpenInput = AgentSessionMessage & {
  readonly context: AgentSessionContext;
  readonly key: string;
  readonly model?: AgentSessionModelSelection;
  readonly name: string;
  readonly toolName?: string;
};

export interface StartedAgentSession {
  readonly address: AgentSessionAddress;
  readonly deliveryId?: string;
}

export interface PreparedLocalAgentSession {
  readonly runInput: RunInput;
  readonly runtime: SessionRuntimeConfig;
  readonly address: (sessionId: string) => Extract<AgentSessionAddress, { readonly kind: "local" }>;
  readonly childContinuationToken: string;
  readonly deliveryId: string;
}

export interface SessionStart<Target extends SubagentStartTarget> {
  readonly auth: SessionAuth;
  readonly roster: AgentRoster;
  readonly context: AgentSessionContext;
  readonly key: string;
  readonly replyTo: string;
  readonly runtimeOverrides?: AgentSessionRuntimeOverrides;
  readonly target: Target;
}

export type LocalStartTarget = Extract<SubagentStartTarget, { readonly kind: "local" }>;
export type RemoteStartTarget = Extract<SubagentStartTarget, { readonly kind: "remote" }>;

export const AGENT_SESSION_RUN_FINISHED_REASON =
  "The workflow run that opened this session finished.";

export interface LocalAgentSessions {
  start(
    prepared: PreparedLocalAgentSession,
    opening: { readonly context: AgentSessionContext; readonly key: string },
  ): Promise<StartedAgentSession>;
  command<TCommand extends SessionCommand>(
    session: LocalAgentSession,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>>;
  commandLate(sessionId: string, command: SessionCommand): Promise<void>;
}

export interface RemoteAgentAccess {
  callbackBaseUrl(): string;
}

export interface AgentSessionsHost {
  readonly local: LocalAgentSessions;
  readonly remote: RemoteAgentAccess | undefined;
  deliveryId(kind: "cancel" | "reset" | "send", sessionId: string): string;
}

export function localAgentSendCommand(
  input: AgentSessionMessage & LocalAgentSession,
  deliveryId: string,
) {
  const { address, context } = input;
  return {
    auth: input.auth.current,
    schedule: context.schedule,
    caller: {
      callId: context.parent.callId,
      replyTo: { kind: "hook", token: input.replyTo },
      subagentName: address.name,
    },
    kind: "send",
    delivery: { channelKind: "subagent", channelName: "subagent", deliveryId },
    payload: { message: input.message, outputSchema: input.outputSchema },
    ...(input.auth.steeredBy !== undefined &&
      input.auth.steeredBy.length > 0 && { steeredBy: input.auth.steeredBy }),
  } as const satisfies SessionCommand;
}

export function agentSessionResetCommand(deliveryId: string) {
  return {
    kind: "reset",
    reason: AGENT_SESSION_RUN_FINISHED_REASON,
    deliveryId,
  } as const satisfies SessionCommand;
}

export function createParentContext(
  context: AgentSessionContext,
  replyTo: string,
): SubagentParentContext {
  return {
    continuationToken: replyTo,
    conversationId:
      context.trace.conversationId ?? resolveConversationId(context.parent.rootSessionId),
    lineage: context.parent,
    originAudience: context.trace.originAudience,
    traceContext: context.trace.parentTraceContext,
    traceRoot: context.traceRoot,
  };
}

export function prepareLocalAgentSession(
  input: SessionStart<LocalStartTarget>,
): PreparedLocalAgentSession {
  const { auth, context, roster, target } = input;
  const { action } = target;
  const { childContinuationToken, runInput } = buildSubagentRunInput({
    action,
    auth: auth.current,
    capabilities: context.capabilities,
    schedule: context.schedule,
    channelMetadata: context.channelMetadata,
    continuationKey: input.key,
    graph: roster.graph,
    inheritedConversation: context.conversation,
    initiatorAuth: auth.initiator,
    parent: createParentContext(context, input.replyTo),
    sandboxSessionId: context.sandbox.sessionId,
    selfAgent: target.source.type === "runtime",
    session: {
      continuationToken: input.replyTo,
      sandboxState: context.sandbox.state,
      sessionId: context.parent.sessionId,
    },
    source: target.source,
    steeredBy: auth.steeredBy,
  });
  const stubs = context.toolStubs;
  const deliveryId = `agent-session:${input.key}:initial`;
  return {
    address: (sessionId) => ({
      continuationToken: childContinuationToken,
      kind: "local",
      name: action.name,
      nodeId: action.nodeId,
      sessionId,
    }),
    childContinuationToken,
    deliveryId,
    runInput: {
      ...runInput,
      delivery: { channelKind: "subagent", channelName: "subagent", deliveryId },
      toolStubs:
        stubs === undefined ? undefined : { ...stubs, agentPath: stubToolPath(stubs, action.name) },
    },
    runtime: roster.childRuntime(target, input.runtimeOverrides),
  };
}

export async function resolveAgentSessionStart(
  input: AgentSessionOpenInput,
): Promise<SessionStart<SubagentStartTarget> & { readonly agentName: string }> {
  const { context } = input;
  const roster = await loadAgentRoster(context);
  const action = roster.resolveAction(context.parent.callId, {
    message: input.message,
    outputSchema: input.outputSchema,
    target: input.name,
  });
  const target = roster.startTarget(
    action,
    context.parent.rootSessionId === context.parent.sessionId,
  );
  if (input.model !== undefined && target.kind === "remote") {
    throw new NonRetryableError(
      `ctx.agent("${input.name}", { model }) cannot override a remote agent's model. Configure the model on the receiving agent.`,
    );
  }
  const runtimeOverrides =
    input.model === undefined
      ? undefined
      : await roster.runtimeOverrides(input.name, input.model, input.toolName);
  return {
    agentName: action.name,
    auth: input.auth,
    context,
    key: input.key,
    replyTo: input.replyTo,
    roster,
    runtimeOverrides,
    target,
  };
}

export async function startRemoteSession(
  input: SessionStart<RemoteStartTarget>,
  access: { readonly callbackBaseUrl: string; readonly operationId: string },
): Promise<StartedAgentSession> {
  const { auth, context, target } = input;
  const { action } = target;
  const replyTo = remoteReplyToken(input.replyTo, action.name);
  const registry = remoteRegistryOf(input.roster, action.remoteAgentName);
  const dynamicBinding = bindingFor(context, action.nodeId);
  const remote = resolveRemoteAgentForAction({
    credentials:
      target.dynamicRemoteAgent === undefined
        ? undefined
        : await credentialsOf(registry, action.nodeId, dynamicBinding, {
            name: action.remoteAgentName,
            url: target.dynamicRemoteAgent.url,
          }),
    dynamicRemoteAgent: target.dynamicRemoteAgent,
    nodeId: action.nodeId,
    registry: registry.subagentsByNodeId,
    remoteAgentName: action.remoteAgentName,
  });
  holdForwardedCaller(remote, auth.steeredBy, action.remoteAgentName);
  const { callbackBaseUrl } = access;
  const child = await startRemoteAgentSession({
    action,
    auth: auth.current,
    callbackBaseUrl,
    capabilities: context.capabilities,
    initiatorAuth: auth.initiator,
    operationId: access.operationId,
    originAudience: context.trace.originAudience,
    parent: createParentContext(context, replyTo),
    remote,
    session: { continuationToken: replyTo },
  });
  const address: RemoteAgentSession["address"] = {
    callbackBaseUrl,
    kind: "remote",
    forwardPrincipal: remote.forwardPrincipal,
    name: action.remoteAgentName,
    nodeId: action.nodeId,
    resolverId: action.nodeId,
    sessionId: child.sessionId,
    url: remote.url,
    ...(dynamicBinding !== undefined && { dynamicBinding }),
    ...(child.earlierProtocol !== undefined && { earlierProtocol: child.earlierProtocol }),
  };
  return child.deliveryId === undefined ? { address } : { address, deliveryId: child.deliveryId };
}

export async function sendRemoteSessionMessage(
  input: AgentSessionMessage & RemoteAgentSession,
  idempotencyKey: string,
): Promise<AgentSessionReceipt> {
  const { address, context } = input;
  const replyTo = remoteReplyToken(input.replyTo, address.name);
  const remote = await resolveSessionRemote(context, address);
  holdForwardedCaller(remote, input.auth.steeredBy, address.name);
  return await continueRemoteAgentSession({
    auth: input.auth.current,
    callback: {
      callId: context.parent.callId,
      subagentName: address.name,
      token: replyTo,
      url: createWorkflowCallbackUrl(address.callbackBaseUrl, createEveCallbackRoutePath(replyTo)),
    },
    earlierProtocol: address.earlierProtocol,
    idempotencyKey,
    message: input.message,
    outputSchema: input.outputSchema,
    remote,
    sessionId: address.sessionId,
  });
}

export async function cancelRemoteSessionTurn(
  context: AgentSessionContext,
  address: RemoteAgentSession["address"],
): Promise<void> {
  const remote = await resolveSessionRemote(context, address);
  await cancelRemoteAgentTurn({ remote, sessionId: address.sessionId });
}

export async function endRemoteSession(
  context: AgentSessionContext,
  address: RemoteAgentSession["address"],
): Promise<void> {
  const remote = await resolveSessionRemote(context, address);
  await resetRemoteAgentSession({
    reason: AGENT_SESSION_RUN_FINISHED_REASON,
    remote,
    sessionId: address.sessionId,
  });
}

function holdForwardedCaller(
  remote: ResolvedRuntimeRemoteAgentNode,
  steeredBy: SessionAuth["steeredBy"],
  agentName: string,
): void {
  if (remote.forwardPrincipal === true && (steeredBy ?? []).length > 0) {
    throw new NonRetryableError(turnSteeredMessage(`remote agent "${agentName}"`));
  }
}

function remoteReplyToken(replyTo: string, name: string): string {
  if (isRemoteReplyHookToken(replyTo)) return replyTo;
  throw new NonRetryableError(
    `Agent "${name}" is remote, but this call's context doesn't list it as remote, so its reply hook can't take a remote agent's reply. Start the call again.`,
  );
}

export function remoteBindingOf(
  address: RemoteAgentSession["address"],
): RemoteAgentBinding & { readonly sessionId: string } {
  const {
    callbackBaseUrl: _baseUrl,
    dynamicBinding,
    kind: _kind,
    nodeId: _nodeId,
    ...binding
  } = address;
  return {
    ...binding,
    ...(dynamicBinding !== undefined && {
      dynamicBinding: parseJsonValue(JSON.parse(JSON.stringify(dynamicBinding))),
    }),
  };
}

async function resolveSessionRemote(
  context: AgentSessionContext,
  address: RemoteAgentSession["address"],
): Promise<ResolvedRuntimeRemoteAgentNode> {
  const registry = remoteRegistryOf(await loadAgentRoster(context), address.name);
  const selection = context.dynamicSelections[address.nodeId];
  const resolved = resolveRemoteAgentForAction({
    credentials: await credentialsOf(registry, address.nodeId, address.dynamicBinding, address),
    dynamicRemoteAgent: selection?.kind === "remote" ? selection.remoteAgent : undefined,
    nodeId: address.nodeId,
    registry: registry.subagentsByNodeId,
    remoteAgentName: address.name,
  });
  return { ...resolved, url: address.url };
}

function bindingFor(
  context: AgentSessionContext,
  nodeId: string,
): DynamicRemoteBinding | undefined {
  const selection = context.dynamicSelections[nodeId];
  return selection?.kind === "remote" && selection.remoteAgent.credentials === true
    ? selection.binding
    : undefined;
}

async function credentialsOf(
  registry: RemoteRegistry,
  nodeId: string,
  binding: DynamicRemoteBinding | undefined,
  destination: { readonly name: string; readonly url: string },
): Promise<RemoteAgentCredentials | undefined> {
  if (binding === undefined) return undefined;
  return await remoteAgentCredentials({
    binding,
    destination,
    nodeId,
    resolvers: registry.dynamicResolvers,
  });
}

type RemoteRegistry = NonNullable<AgentRoster["remote"]>;

function remoteRegistryOf(roster: AgentRoster, name: string): RemoteRegistry {
  if (roster.remote !== undefined) return roster.remote;
  throw new NonRetryableError(
    `Agent "${name}" is remote, which only an agent compiled from files can call.`,
  );
}

export function agentSessionsOver(host: AgentSessionsHost): RunAgentSessions {
  const { local } = host;
  const remoteAccess = (name: string): RemoteAgentAccess => {
    if (host.remote !== undefined) return host.remote;
    throw new NonRetryableError(
      `Agent "${name}" is remote, and this host can't reach remote agents yet. Run the agent with \`eve dev\` or deploy it.`,
    );
  };
  const end = async (opened: OpenedAgentSession): Promise<void> => {
    const { address, context } = opened;
    try {
      if (address.kind === "remote") {
        await endRemoteSession(context, address);
        return;
      }
      await local.command(
        { ...opened, address },
        agentSessionResetCommand(host.deliveryId("reset", address.sessionId)),
      );
    } catch (error) {
      logError(log, "failed to end an agent session", error, {
        name: address.name,
        sessionId: address.sessionId,
      });
    }
  };
  return {
    async open(input) {
      const start = await resolveAgentSessionStart(input);
      const { target } = start;
      const execute = () =>
        target.kind === "remote"
          ? startRemoteSession(
              { ...start, target },
              {
                callbackBaseUrl: remoteAccess(start.agentName).callbackBaseUrl(),
                operationId: `agent-session:${start.key}`,
              },
            )
          : local.start(prepareLocalAgentSession({ ...start, target }), start);
      return await agentDelegation.resume(
        { context: input.context, agentName: start.agentName },
        execute,
      );
    },
    async send(input) {
      const { address } = input;
      const deliveryId = host.deliveryId("send", address.sessionId);
      if (address.kind === "remote") {
        return await sendRemoteSessionMessage({ ...input, address }, deliveryId);
      }
      const result = await local
        .command({ ...input, address }, localAgentSendCommand({ ...input, address }, deliveryId))
        .catch((error: unknown) => {
          if (!SessionStrandedError.is(error)) throw error;
          throw new Error(
            `Agent "${address.name}" can no longer receive messages: ${error.message}`,
            { cause: error },
          );
        });
      if (result.status !== "accepted") {
        throw new Error(
          `Agent "${address.name}" can no longer receive messages; its session ended.`,
        );
      }
      return { deliveryId, sessionId: result.sessionId };
    },
    async cancelTurn(opened) {
      const { address, context } = opened;
      try {
        if (address.kind === "remote") {
          await cancelRemoteSessionTurn(context, address);
          return;
        }
        await local.command(
          { ...opened, address },
          { kind: "cancel", deliveryId: host.deliveryId("cancel", address.sessionId) },
        );
      } catch (error) {
        logError(log, "failed to cancel an agent session turn", error, {
          name: address.name,
          sessionId: address.sessionId,
        });
      }
    },
    async end({ sessions }) {
      await Promise.all(sessions.map(end));
    },
    async stopLate(opened) {
      if (opened.address.kind === "remote") {
        await end(opened);
        return;
      }
      const { sessionId } = opened.address;
      try {
        await local.commandLate(
          sessionId,
          agentSessionResetCommand(host.deliveryId("reset", sessionId)),
        );
      } catch (error) {
        logError(log, "could not stop late child; cleanup is best effort", error, { sessionId });
      }
    },
  };
}

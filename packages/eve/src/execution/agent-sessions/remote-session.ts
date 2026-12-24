import { createWorkflowCallbackUrl } from "#execution/workflow-callback-url.js";
import { createEveCallbackRoutePath } from "#protocol/routes.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import {
  cancelRemoteAgentTurn,
  continueRemoteAgentSession,
  readRemoteAgentTurnState,
  resetRemoteAgentSession,
  resolveRemoteAgentForAction,
  resolveRemoteNodeUrl,
  startRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import { remoteAgentCredentials } from "#execution/agent-sessions/remote-credentials.js";
import {
  AGENT_SESSION_RUN_FINISHED_REASON,
  createParentContext,
  type AgentSessionMessage,
  type AgentSessionReceipt,
  type RemoteAgentSession,
  type RemoteStartTarget,
  type SessionStart,
  type StartedAgentSession,
} from "#execution/agent-sessions/start.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { turnSteeredMessage } from "#connections/runtime/identity-hold.js";
import type { SessionAuth } from "#context/keys.js";
import { turnCapabilities } from "#context/session-schedule.js";
import { isRemoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { loadAgentRoster, type AgentRoster } from "#execution/agent-sessions/roster.js";
import type { RemoteAgentCredentials } from "#subagents/dynamic-remote-agent-config.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";

export async function startRemoteSession(
  input: SessionStart<RemoteStartTarget>,
  access: { readonly callbackBaseUrl: string; readonly operationId: string },
): Promise<StartedAgentSession> {
  const { auth, context, target } = input;
  const { action } = target;
  const replyTo = remoteReplyToken(input.replyTo, action.name);
  const registry = remoteRegistryOf(input.roster, action.remoteAgentName);
  const dynamicBinding = bindingFor(context, action.nodeId);
  const rawRemote = resolveRemoteAgentForAction({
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
  const resolvedUrl = await resolveRemoteNodeUrl(rawRemote);
  const remote: ResolvedRuntimeRemoteAgentNode = {
    ...rawRemote,
    resolveUrl: undefined,
    url: resolvedUrl,
  };
  holdForwardedCaller(remote, auth.steeredBy, action.remoteAgentName);
  const { callbackBaseUrl } = access;
  const child = await startRemoteAgentSession({
    action,
    auth: auth.current,
    callbackBaseUrl,
    capabilities: turnCapabilities(context.capabilities, context.schedule),
    initiatorAuth: auth.initiator,
    operationId: access.operationId,
    originAudience: context.trace.originAudience,
    parent: createParentContext(context, replyTo),
    remote,
    session: { continuationToken: replyTo },
  });
  const address: {
    -readonly [K in keyof RemoteAgentSession["address"]]: RemoteAgentSession["address"][K];
  } = {
    callbackBaseUrl,
    kind: "remote",
    forwardPrincipal: remote.forwardPrincipal,
    name: action.remoteAgentName,
    nodeId: action.nodeId,
    resolverId: action.nodeId,
    sessionId: child.sessionId,
    url: resolvedUrl,
  };
  if (dynamicBinding !== undefined) address.dynamicBinding = dynamicBinding;
  if (child.earlierProtocol !== undefined) address.earlierProtocol = child.earlierProtocol;
  return child.deliveryId === undefined ? { address } : { address, deliveryId: child.deliveryId };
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

export async function sendRemoteSessionMessage(
  input: AgentSessionMessage & RemoteAgentSession & { readonly callId?: string },
  idempotencyKey: string,
): Promise<AgentSessionReceipt> {
  const { address, context } = input;
  const replyTo = remoteReplyToken(input.replyTo, address.name);
  const remote = await resolveSessionRemote(context, address);
  holdForwardedCaller(remote, input.auth.steeredBy, address.name);
  return await continueRemoteAgentSession({
    auth: input.auth.current,
    callback: {
      callId: input.callId ?? context.parent.callId,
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

function remoteReplyToken(replyTo: string, name: string): string {
  if (isRemoteReplyHookToken(replyTo)) return replyTo;
  throw new NonRetryableError(
    `Agent "${name}" is remote, but this call's context doesn't list it as remote, so its reply hook can't take a remote agent's reply. Start the call again.`,
  );
}

export async function cancelRemoteSessionTurn(
  context: AgentSessionContext,
  address: RemoteAgentSession["address"],
  options?: { readonly steeredBy?: SessionAuth["steeredBy"]; readonly turnId?: string | null },
): Promise<void> {
  const remote = await resolveSessionRemote(context, address);
  holdForwardedCaller(remote, options?.steeredBy, address.name);
  await cancelRemoteAgentTurn({
    remote,
    sessionId: address.sessionId,
    ...(options?.turnId !== undefined && { turnId: options.turnId }),
  });
}

export async function getRemoteSessionTurnState(
  context: AgentSessionContext,
  address: RemoteAgentSession["address"],
  options?: { readonly steeredBy?: SessionAuth["steeredBy"] },
): Promise<ActiveTurnSnapshot> {
  const remote = await resolveSessionRemote(context, address);
  holdForwardedCaller(remote, options?.steeredBy, address.name);
  return await readRemoteAgentTurnState({ remote, sessionId: address.sessionId });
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
  return { ...resolved, resolveUrl: undefined, url: address.url };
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

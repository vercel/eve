import { z } from "#compiled/zod/index.js";
import type {
  CancelTurnResult,
  SessionAuthContext,
  SessionCapabilities,
  SessionTraceSeed,
} from "#channel/types.js";
import type { ForwardedPrincipal } from "#channel/forwarded-principal.js";
import { normalizeAgentMessage } from "#execution/agent-sessions/message.js";
import { createWorkflowCallbackUrl } from "#execution/workflow-callback-url.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { openMemos } from "#definitions/memos.js";
import { latestTurn } from "#definitions/turn.js";
import type { DynamicContext, SessionFrame } from "#dynamic/definition.js";
import type { RemoteAgentBinding } from "#eve-channel/support.js";
import { streamSessionLines } from "#execution/session-event-stream.js";
import type { HarnessSession } from "#harness/types.js";
import {
  writeForwardedAudienceBaggage,
  writeForwardedParentSessionBaggage,
} from "#protocol/baggage.js";
import { CancelTurnResponseSchema } from "#protocol/cancel-turn.js";
import {
  callbackUrlForProtocol,
  formatRemoteAgentProtocolMismatch,
  REMOTE_AGENT_PROTOCOL_MISMATCH,
  REMOTE_AGENT_PROTOCOL_VERSION,
  readRemoteAgentProtocolVersion,
  servesRemoteAgentCaller,
  V26_INPUT_REMOTE_AGENT_PROTOCOL,
} from "#protocol/remote-agent-protocol.js";
import { ResetResponseSchema, type ResetResponse } from "#protocol/reset-session.js";
import {
  createEveCallbackRoutePath,
  createEveSessionCancelRoutePath,
  createEveSessionResetRoutePath,
  createEveSessionRoutePath,
} from "#protocol/routes.js";
import { formatTraceparent, writeAgentDispatchTracestate } from "#protocol/traceparent.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import {
  normalizeDynamicRemoteAgent,
  type DynamicRemoteAgentConfig,
  type RemoteAgentCredentials,
} from "#runtime/subagents/dynamic-remote-agent-config.js";
import type {
  ResolvedDynamicSubagentResolver,
  RuntimeSubagentRegistry,
} from "#runtime/subagents/registry.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#runtime/types.js";
import type { RuntimeRemoteAgentDispatchRequest } from "#shared/action-types.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import { decisionToTraceContentCeiling } from "#shared/forwarded-trace-policy.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { createRemoteAgentRouteUrl } from "#subagents/remote-route-url.js";
import { formatSubagentInput, type SubagentParentContext } from "#subagents/invocation.js";
import { writeConversationBaggage } from "#tracing/eve/conversation-context.js";
import { agentDelegation } from "#tracing/eve/delegation.js";

type RemoteCredentialsSource = Pick<ResolvedRuntimeRemoteAgentNode, "auth" | "headers">;

const DeliveryReceiptResponseSchema = z.object({
  ok: z.literal(true),
  sessionId: z.string().min(1),
  deliveryId: z.string().min(1),
});

const AnswerReceiptResponseSchema = DeliveryReceiptResponseSchema.extend({
  deliveryId: z.string().min(1).max(256),
});

const ProtocolRejectionSchema = z.object({
  code: z.literal(REMOTE_AGENT_PROTOCOL_MISMATCH),
  ok: z.unknown().optional(),
  protocolVersion: z.unknown().optional(),
  sessionId: z.unknown().optional(),
});

const RemoteCancelResponseSchema = z.union([
  DeliveryReceiptResponseSchema.transform(({ sessionId }) => ({
    sessionId,
    status: "accepted" as const,
  })),
  CancelTurnResponseSchema,
]);

const RemoteResetResponseSchema = z.union([
  DeliveryReceiptResponseSchema.transform(({ sessionId }) => ({
    ok: true as const,
    previousSessionId: sessionId,
    status: "reset" as const,
  })),
  ResetResponseSchema,
]);

const CreateSessionResponseSchema = z
  .object({
    ok: z.literal(true),
    protocolVersion: z.number().optional(),
    sessionId: z.string().min(1),
  })
  .and(
    z.union([
      z.object({ deliveryId: z.string().min(1) }),
      z.object({ status: z.literal("accepted") }),
    ]),
  );

const UNKNOWN_REMOTE_OUTCOME =
  "The request may have completed on the remote agent. Do not retry automatically; check the remote outcome before sending the request again.";

interface RemoteAgentSessionCoordinates {
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly earlierProtocol?: number;
}

interface CreateAgentSessionRequest {
  capabilities: SessionCapabilities;
  callback: { callId: string; subagentName: string; token: string; url: string };
  forwardedPrincipal?: ForwardedPrincipal;
  message: MessageContent<string | URL>;
  operationId?: string;
  outputSchema?: JsonObject;
  protocolVersion: number;
}

async function remotePost(input: {
  readonly failed: string;
  readonly body?: unknown;
  readonly failure?: (status: number) => string;
  readonly headers?: Record<string, string>;
  readonly name: string;
  readonly redirect?: "error";
  readonly remote?: RemoteCredentialsSource;
  readonly url: string;
}): Promise<Response> {
  const headers = {
    ...(input.body !== undefined && { "content-type": "application/json" }),
    ...(input.remote === undefined ? {} : await resolveRemoteAgentRequestHeaders(input.remote)),
    ...input.headers,
  };
  const response = await fetch(input.url, {
    ...(input.body !== undefined && { body: JSON.stringify(input.body) }),
    headers,
    method: "POST",
    ...(input.redirect !== undefined && { redirect: input.redirect }),
  });
  if (!response.ok) {
    throw new Error(
      `Remote agent "${input.name}" ${input.failed} failed with HTTP ${response.status}.${input.failure?.(response.status) ?? ""}`,
    );
  }
  return response;
}

function invalidResponse(name: string, action: string): Error {
  return new Error(`Remote agent "${name}" ${action} response was invalid.`);
}

async function remoteJson(response: Response, name: string, action: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(`Remote agent "${name}" ${action} response was not valid JSON.`);
  }
}

export async function startRemoteAgentSession(input: {
  readonly action: RuntimeRemoteAgentDispatchRequest;
  readonly auth?: SessionAuthContext | null;
  readonly callbackBaseUrl: string | undefined;
  readonly capabilities?: SessionCapabilities;
  readonly originAudience?: ChannelAudience;
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly operationId?: string;
  readonly parent?: Omit<SubagentParentContext, "lineage"> & {
    readonly lineage?: SubagentParentContext["lineage"];
  };
  readonly remote: ResolvedRuntimeRemoteAgentNode;
  readonly session: Pick<HarnessSession, "continuationToken">;
}): Promise<RemoteAgentSessionCoordinates> {
  const callbackToken = input.parent?.continuationToken ?? input.session.continuationToken;
  if (!callbackToken) {
    throw new Error("Cannot dispatch remote agent without a parent continuation token.");
  }
  if (!input.callbackBaseUrl) {
    throw new Error("Cannot dispatch remote agent without a callback base URL.");
  }

  const forwardedPrincipal = buildForwardedPrincipalField(input);
  const requestBody: CreateAgentSessionRequest = {
    capabilities: input.capabilities ?? {},
    callback: {
      callId: input.action.callId,
      subagentName: input.action.remoteAgentName,
      token: callbackToken,
      url: callbackUrlForProtocol(
        createWorkflowCallbackUrl(input.callbackBaseUrl, createEveCallbackRoutePath(callbackToken)),
        REMOTE_AGENT_PROTOCOL_VERSION,
      ),
    },
    message: formatRemoteAgentCallInputMessage({
      action: input.action,
      remote: input.remote,
    }),
    protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
    ...(input.action.input.outputSchema !== undefined && {
      outputSchema: input.action.input.outputSchema as JsonObject,
    }),
    ...(forwardedPrincipal !== undefined && { forwardedPrincipal }),
    ...(input.operationId !== undefined && { operationId: input.operationId }),
  };

  const post = async (): Promise<Response> => {
    const headers = await resolveRemoteAgentRequestHeaders(input.remote);
    const traceparent = formatTraceparent(input.parent?.traceContext);
    if (traceparent !== undefined) setHeader(headers, "traceparent", traceparent);
    setHeader(
      headers,
      "tracestate",
      writeAgentDispatchTracestate(readHeader(headers, "tracestate"), input.parent?.traceContext),
    );
    const baggage = writeForwardedAudienceBaggage(
      readHeader(headers, "baggage"),
      buildForwardedTraceAssertion({
        forwardedPrincipal,
        originAudience: input.originAudience,
        parentTraceContext: input.parent?.traceContext,
        traceparent,
      }),
    );
    setHeader(
      headers,
      "baggage",
      writeForwardedParentSessionBaggage(
        writeConversationBaggage(baggage, input.parent?.conversationId),
        input.parent?.lineage,
      ),
    );
    return agentDelegation.fetch(createRemoteAgentRouteUrl(input.remote.url, input.remote.path), {
      body: JSON.stringify(requestBody),
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    });
  };
  let response = await post();
  let rejected = response.ok ? undefined : await readProtocolRejection(response);
  if (
    response.status === 409 &&
    rejected?.refusedBeforeAdmission &&
    servesRemoteAgentCaller(rejected.version) &&
    rejected.version < REMOTE_AGENT_PROTOCOL_VERSION
  ) {
    requestBody.protocolVersion = rejected.version;
    requestBody.callback.url = callbackUrlForProtocol(requestBody.callback.url, rejected.version);
    response = await post();
    rejected = response.ok ? undefined : await readProtocolRejection(response);
  }

  const name = input.action.remoteAgentName;
  if (!response.ok) {
    if (rejected) {
      throw new NonRetryableError(
        formatRemoteAgentProtocolMismatch({ name, receiverVersion: rejected.version }),
      );
    }
    throw new Error(
      `Remote agent "${name}" create-session request failed with HTTP ${response.status}.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new NonRetryableError(
      `Remote agent "${name}" create-session response was not valid JSON. ${UNKNOWN_REMOTE_OUTCOME}`,
    );
  }
  const parsed = CreateSessionResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new NonRetryableError(
      `Remote agent "${name}" create-session response was invalid. ${UNKNOWN_REMOTE_OUTCOME}`,
    );
  }
  const receiverVersion = readRemoteAgentProtocolVersion(parsed.data.protocolVersion);
  if (!servesRemoteAgentCaller(receiverVersion)) {
    throw new NonRetryableError(
      `${formatRemoteAgentProtocolMismatch({ name, receiverVersion })} ${UNKNOWN_REMOTE_OUTCOME} Remote session: ${parsed.data.sessionId}.`,
    );
  }
  if (receiverVersion !== REMOTE_AGENT_PROTOCOL_VERSION) {
    return { earlierProtocol: receiverVersion, sessionId: parsed.data.sessionId };
  }
  return "deliveryId" in parsed.data
    ? { deliveryId: parsed.data.deliveryId, sessionId: parsed.data.sessionId }
    : { sessionId: parsed.data.sessionId };
}

async function readProtocolRejection(response: Response) {
  const parsed = ProtocolRejectionSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) return undefined;
  return {
    version: readRemoteAgentProtocolVersion(parsed.data.protocolVersion),
    refusedBeforeAdmission:
      parsed.data.ok === false &&
      parsed.data.sessionId === undefined &&
      typeof parsed.data.protocolVersion === "number",
  };
}

function buildForwardedTraceAssertion(input: {
  readonly forwardedPrincipal: ForwardedPrincipal | undefined;
  readonly originAudience: ChannelAudience | undefined;
  readonly parentTraceContext: SessionTraceSeed | undefined;
  readonly traceparent: string | undefined;
}) {
  const ceiling = decisionToTraceContentCeiling(input.parentTraceContext?.decision);
  if (
    input.forwardedPrincipal === undefined ||
    input.parentTraceContext === undefined ||
    (input.parentTraceContext.traceFlags & 1) !== 1 ||
    input.traceparent === undefined ||
    ceiling === undefined
  ) {
    return undefined;
  }
  return {
    ceiling,
    originAudience: input.originAudience ?? "unknown",
  };
}

export async function respondToRemoteAgentSession(input: {
  readonly remote: RemoteAgentBinding & { readonly sessionId: string };
  readonly headers: Record<string, string>;
  readonly auth: SessionAuthContext | null | undefined;
  readonly idempotencyKey?: string;
  readonly responses: readonly Answer[];
}): Promise<string | undefined> {
  const response = await remotePost({
    failed: "input answer",
    body: {
      ...(input.remote.earlierProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL
        ? {
            inputResponses: input.responses.map(({ interactionId, optionId, text }) => ({
              requestId: interactionId,
              ...(optionId !== undefined && { optionId }),
              ...(text !== undefined && { text }),
            })),
          }
        : { answers: input.responses }),
      ...(input.remote.earlierProtocol === undefined &&
        input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
      ...(input.remote.forwardPrincipal === true &&
        input.auth != null && {
          forwardedPrincipal: { current: input.auth },
        }),
    },
    headers: input.headers,
    name: input.remote.name,
    redirect: "error",
    url: createRemoteAgentRouteUrl(
      input.remote.url,
      createEveSessionRoutePath(input.remote.sessionId),
    ),
  });
  if (input.remote.earlierProtocol !== undefined) return undefined;
  const receipt = AnswerReceiptResponseSchema.safeParse(await response.json().catch(() => null));
  return receipt.success && receipt.data.sessionId === input.remote.sessionId
    ? receipt.data.deliveryId
    : undefined;
}

export async function continueRemoteAgentSession(input: {
  readonly auth: SessionAuthContext | null;
  readonly callback: {
    readonly callId: string;
    readonly subagentName: string;
    readonly token: string;
    readonly url: string;
  };
  readonly earlierProtocol?: number;
  readonly idempotencyKey?: string;
  readonly message: MessageContent<string | URL>;
  readonly outputSchema?: JsonObject;
  readonly remote: ResolvedRuntimeRemoteAgentNode;
  readonly sessionId: string;
}): Promise<{ readonly sessionId: string; readonly deliveryId?: string }> {
  const forwardedPrincipal = buildForwardedPrincipalField(input);
  const response = await remotePost({
    failed: "continue-session request",
    body: {
      callback: {
        ...input.callback,
        url: callbackUrlForProtocol(
          input.callback.url,
          input.earlierProtocol ?? REMOTE_AGENT_PROTOCOL_VERSION,
        ),
      },
      message: input.message,
      outputSchema: input.outputSchema,
      ...(input.earlierProtocol === undefined &&
        input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
      ...(forwardedPrincipal !== undefined && { forwardedPrincipal }),
    },
    failure: (status) =>
      status === 400 && forwardedPrincipal !== undefined
        ? " The receiver may support forwarded principals only on session creation; upgrade it before retrying."
        : "",
    name: input.remote.name,
    remote: input.remote,
    url: createRemoteAgentRouteUrl(input.remote.url, createEveSessionRoutePath(input.sessionId)),
  });
  if (input.earlierProtocol !== undefined) return { sessionId: input.sessionId };
  const receipt = DeliveryReceiptResponseSchema.safeParse(await response.json().catch(() => null));
  if (!receipt.success) {
    throw new Error(
      `Remote agent "${input.remote.name}" continue-session response was not a delivery receipt. The message may have been accepted.`,
    );
  }
  return { deliveryId: receipt.data.deliveryId, sessionId: receipt.data.sessionId };
}

function buildForwardedPrincipalField(input: {
  readonly auth?: SessionAuthContext | null;
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly remote: ResolvedRuntimeRemoteAgentNode;
}): ForwardedPrincipal | undefined {
  if (input.remote.forwardPrincipal !== true) {
    return undefined;
  }
  if (input.auth === null || input.auth === undefined) {
    return undefined;
  }
  const field: { current: SessionAuthContext; initiator?: SessionAuthContext } = {
    current: input.auth,
  };
  if (input.initiatorAuth !== null && input.initiatorAuth !== undefined) {
    field.initiator = input.initiatorAuth;
  }
  return field;
}

export async function cancelRemoteAgentTurn(input: {
  readonly remote: Pick<ResolvedRuntimeRemoteAgentNode, "auth" | "headers" | "name" | "url">;
  readonly sessionId: string;
}): Promise<CancelTurnResult> {
  const response = await remotePost({
    failed: "cancel-turn request",
    name: input.remote.name,
    remote: input.remote,
    url: createRemoteAgentRouteUrl(
      input.remote.url,
      createEveSessionCancelRoutePath(input.sessionId),
    ),
  });
  const result = RemoteCancelResponseSchema.safeParse(
    await remoteJson(response, input.remote.name, "cancel-turn"),
  );
  if (
    !result.success ||
    (result.data.status === "accepted" && result.data.sessionId !== input.sessionId)
  ) {
    throw invalidResponse(input.remote.name, "cancel-turn");
  }
  return result.data.status === "accepted"
    ? { sessionId: result.data.sessionId, status: "accepted" }
    : { status: "no_active_turn" };
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function setHeader(headers: Record<string, string>, name: string, value: string | undefined): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
  if (value !== undefined) headers[name] = value;
}

export async function resetRemoteAgentSession(input: {
  readonly reason: string;
  readonly remote: Pick<ResolvedRuntimeRemoteAgentNode, "auth" | "headers" | "name" | "url">;
  readonly sessionId: string;
}): Promise<ResetResponse> {
  const response = await remotePost({
    failed: "reset-session request",
    body: { reason: input.reason },
    name: input.remote.name,
    remote: input.remote,
    url: createRemoteAgentRouteUrl(
      input.remote.url,
      createEveSessionResetRoutePath(input.sessionId),
    ),
  });
  const result = RemoteResetResponseSchema.safeParse(await response.json());
  if (
    !result.success ||
    (result.data.status === "reset" && result.data.previousSessionId !== input.sessionId)
  ) {
    throw invalidResponse(input.remote.name, "reset-session");
  }
  return result.data;
}

export function resolveRemoteAgentForAction(input: {
  readonly dynamicRemoteAgent?: DynamicRemoteAgentConfig;
  readonly credentials?: RemoteAgentCredentials;
  readonly nodeId: string;
  readonly registry: RuntimeSubagentRegistry["subagentsByNodeId"];
  readonly remoteAgentName: string;
}): ResolvedRuntimeRemoteAgentNode {
  const definition = input.registry.get(input.nodeId)?.definition;
  if (input.dynamicRemoteAgent !== undefined) {
    if (definition === undefined) {
      throw new NonRetryableError(
        `Missing remote agent "${input.remoteAgentName}" in runtime registry.`,
      );
    }
    const config = input.dynamicRemoteAgent;
    return {
      description: config.description,
      kind: "remote",
      logicalPath: definition.logicalPath,
      name: input.remoteAgentName,
      nodeId: input.nodeId,
      path: config.path,
      sourceId: definition.sourceId,
      sourceKind: "module",
      url: config.url,
      ...(config.forwardPrincipal !== undefined && { forwardPrincipal: config.forwardPrincipal }),
      ...(input.credentials?.auth !== undefined && { auth: input.credentials.auth }),
      ...(input.credentials?.headers !== undefined && { headers: input.credentials.headers }),
    };
  }
  if (definition?.kind !== "remote") {
    throw new NonRetryableError(
      `Missing remote agent "${input.remoteAgentName}" in runtime registry.`,
    );
  }
  return definition;
}

export async function resolveRemoteAgentStreamHeaders(input: {
  readonly bundle: CompiledRuntimeAgentBundle;
  readonly name: string;
  readonly resolverId?: string;
  readonly url: string;
  readonly dynamicBinding?: JsonValue | DynamicRemoteBinding;
}): Promise<Record<string, string>> {
  if (input.resolverId === undefined) {
    return {};
  }
  const nodes = new Set([input.bundle.graph.root, ...input.bundle.graph.nodesByNodeId.values()]);
  for (const node of nodes) {
    const { dynamicNodeIds, dynamicResolvers } = node.subagentRegistry;
    if (dynamicNodeIds.has(input.resolverId)) {
      if (input.dynamicBinding === undefined) return {};
      return await resolveRemoteAgentRequestHeaders(
        await remoteAgentCredentials({
          binding: input.dynamicBinding as DynamicRemoteBinding,
          destination: { name: input.name, url: input.url },
          nodeId: input.resolverId,
          resolvers: dynamicResolvers,
        }),
      );
    }
    const definition = node.subagentRegistry.subagentsByNodeId.get(input.resolverId)?.definition;
    if (definition === undefined) continue;
    if (
      definition.kind !== "remote" ||
      definition.name !== input.name ||
      definition.url !== input.url
    ) {
      throw new Error("Remote child stream resolver does not match the authored remote agent.");
    }
    return await resolveRemoteAgentRequestHeaders(definition);
  }
  throw new Error("This remote child's stream doesn't match an authored remote agent.");
}

async function resolveRemoteAgentRequestHeaders(
  remote: RemoteCredentialsSource,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (remote.headers !== undefined) {
    Object.assign(
      headers,
      typeof remote.headers === "function" ? await remote.headers() : remote.headers,
    );
  }
  if (remote.auth !== undefined) {
    Object.assign(headers, (await remote.auth()).headers);
  }
  return headers;
}

function formatRemoteAgentCallInputMessage(input: {
  readonly action: RuntimeRemoteAgentDispatchRequest;
  readonly remote: ResolvedRuntimeRemoteAgentNode;
}): MessageContent<string | URL> {
  const message = normalizeAgentMessage(input.action.input.message as MessageContent<string | URL>);
  return formatSubagentInput({
    description: input.remote.description,
    message,
    name: input.action.remoteAgentName,
    type: "remote",
  }).message;
}

export async function remoteAgentCredentials(input: {
  readonly resolvers: readonly ResolvedDynamicSubagentResolver[];
  readonly nodeId: string;
  readonly binding: DynamicRemoteBinding | undefined;
  readonly destination: { readonly name: string; readonly url: string };
  readonly abortSignal?: AbortSignal;
}): Promise<RemoteAgentCredentials> {
  const resolver = input.resolvers.find(({ nodeId }) => nodeId === input.nodeId);
  const { binding } = input;
  if (resolver === undefined || binding === undefined) {
    throw new Error(
      `Remote agent "${input.destination.name}" carries credentials, but this deployment can't build them from what the session kept for its child.`,
    );
  }
  const label = resolver.logicalPath;
  const view = await foldSessionViewTo(binding.session.id, binding.position);
  const memos = openMemos({
    abortSignal: input.abortSignal ?? new AbortController().signal,
    kept: binding.memos,
    label,
    restoring:
      "a remote agent's credentials are built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
    scope: `subagent:${input.nodeId}`,
    sessionId: binding.session.id,
  });
  const frame: SessionFrame = {
    channel: binding.channel,
    ...(binding.conversation !== undefined && { conversation: binding.conversation }),
    now: new Date(binding.at),
    session: binding.session,
    turn: latestTurn(view),
    view: snapshotOf(view),
  };
  const context: DynamicContext = {
    ...frame,
    memo: memos.memo,
    messages: async () => {
      throw new Error(
        `"${label}" read ctx.messages() while eve rebuilt a remote agent's credentials for its child, where the conversation as it was isn't available. Decide from the conversation inside a memo, so the child keeps the decision.`,
      );
    },
    getSandbox: () => {
      throw new Error(
        `"${label}" called ctx.getSandbox() while eve rebuilt a remote agent's credentials for its child, where the parent's sandbox isn't available. Read the sandbox inside a memo, so the child keeps what it read.`,
      );
    },
    model: { id: binding.model ?? "" },
  };
  let value: unknown;
  try {
    value = await (resolver.evaluate as (ctx: DynamicContext) => unknown)(context);
  } finally {
    memos.close();
  }
  if (value === null || value === undefined || (value as { kind?: unknown }).kind !== "remote") {
    throw destinationChanged(input.destination.name);
  }
  const built = await normalizeDynamicRemoteAgent({ name: resolver.name, value });
  if (resolver.name !== input.destination.name || built.config.url !== input.destination.url) {
    throw destinationChanged(input.destination.name);
  }
  return built.credentials ?? {};
}

function destinationChanged(name: string): Error {
  return new Error(
    `Remote agent "${name}" now resolves to another destination than the one its child was opened at, so eve doesn't send its credentials. Open a new child.`,
  );
}

async function foldSessionViewTo(sessionId: string, position: number): Promise<SessionView> {
  const view = emptySessionView();
  for await (const { line, position: at } of streamSessionLines(sessionId, { follow: false })) {
    if (at > position) break;
    if (line !== undefined) foldLine(view, line, at);
  }
  return view;
}

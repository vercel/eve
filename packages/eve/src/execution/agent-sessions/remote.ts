import { normalizeAgentMessage } from "#execution/agent-sessions/message.js";
import type { MessageContent } from "#shared/message-content.js";
import { isObject } from "#shared/guards.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { z } from "zod";
import { CancelTurnResponseSchema } from "#protocol/cancel-turn-schema.js";
import { ResetResponseSchema, type ResetResponse } from "#protocol/reset-session.js";
import {
  REMOTE_AGENT_PROTOCOL_MISMATCH,
  REMOTE_AGENT_PROTOCOL_VERSION,
  formatRemoteAgentProtocolMismatch,
  readRemoteAgentProtocolVersion,
  callbackUrlForProtocol,
  servesRemoteAgentCaller,
  V26_INPUT_REMOTE_AGENT_PROTOCOL,
} from "#protocol/remote-agent-protocol.js";
import {
  createEveCallbackRoutePath,
  createEveSessionCancelRoutePath,
  createEveSessionResetRoutePath,
  createEveSessionRoutePath,
} from "#protocol/routes.js";
import type {
  CancelTurnResult,
  SessionAuthContext,
  SessionCapabilities,
  SessionTraceSeed,
} from "#channel/types.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ForwardedPrincipal } from "#channel/forwarded-principal.js";
import type { HeadersValue } from "#client/types.js";
import { createWorkflowCallbackUrl } from "#execution/workflow-callback-url.js";
import { createRemoteAgentRouteUrl } from "#subagents/remote-route-url.js";
import { formatTraceparent, writeAgentDispatchTracestate } from "#protocol/traceparent.js";
import { formatSubagentInput, type SubagentParentContext } from "#subagents/invocation.js";
import type { HarnessSession } from "#harness/types.js";
import type { RuntimeRemoteAgentDispatchRequest } from "#shared/action-types.js";
import type { RuntimeSubagentRegistry } from "#subagents/registry.js";
import {
  assertRemoteAgentUrl,
  isPrivateAuthoredRemoteStreamHeaders,
  markPrivateAuthoredRemoteStreamHeaders,
  remoteAgentAllowsLoopback,
  type DynamicRemoteAgentConfig,
  type RemoteAgentCredentials,
} from "#subagents/dynamic-remote-agent-config.js";
import { requestPublicDestination, UnsafeDestinationError } from "#execution/public-destination.js";
import { remoteAgentCredentials } from "#execution/agent-sessions/remote-credentials.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import type { JsonValue } from "#shared/json.js";
import type { RemoteAgentBinding } from "#eve-channel/support.js";
import type { Answer } from "#shared/input.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import type { JsonObject } from "#shared/json.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";
import {
  writeForwardedAudienceBaggage,
  writeForwardedParentSessionBaggage,
} from "#protocol/baggage.js";
import { decisionToTraceContentCeiling } from "#shared/trace-policy.js";
import { writeConversationBaggage } from "#instrumentation/tracing/eve/conversation-context.js";
import { agentDelegation } from "#instrumentation/tracing/eve/delegation.js";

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

const REMOTE_AGENT_REQUEST_TIMEOUT_MS = 30_000;
const REMOTE_AGENT_MAX_RESPONSE_BYTES = 1024 * 1024;

const UNKNOWN_REMOTE_OUTCOME =
  "The request may have completed on the remote agent. Do not retry automatically; check the remote outcome before sending the request again.";

type RemoteAgentSessionCoordinates = {
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly earlierProtocol?: number;
};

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
  const requestBody: {
    capabilities: SessionCapabilities;
    callback: {
      callId: string;
      subagentName: string;
      token: string;
      url: string;
    };
    forwardedPrincipal?: ForwardedPrincipal;
    message: MessageContent<string | URL>;
    operationId?: string;
    outputSchema?: object;
    protocolVersion: number;
  } = {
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
    outputSchema: input.action.input.outputSchema as JsonObject | undefined,
    protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
  };
  if (forwardedPrincipal !== undefined) {
    requestBody.forwardedPrincipal = forwardedPrincipal;
  }
  if (input.operationId !== undefined) {
    requestBody.operationId = input.operationId;
  }

  const post = async (): Promise<Response> => {
    const targetUrl = await createRemoteAgentSessionUrl(input.remote);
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
    const conversationBaggage = writeConversationBaggage(baggage, input.parent?.conversationId);
    setHeader(
      headers,
      "baggage",
      writeForwardedParentSessionBaggage(conversationBaggage, input.parent?.lineage),
    );
    return sendRemoteAgentRequest(
      targetUrl,
      {
        body: JSON.stringify(requestBody),
        headers: {
          "content-type": "application/json",
          ...headers,
        },
        method: "POST",
      },
      {
        agentName: input.action.remoteAgentName,
        allowPrivateNetworks: allowPrivateRemoteAgentHosts(input.remote),
        withDelegationTrace: true,
      },
    );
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

  if (!response.ok) {
    if (rejected)
      throw new NonRetryableError(
        formatRemoteAgentProtocolMismatch({
          name: input.action.remoteAgentName,
          receiverVersion: rejected.version,
        }),
      );
    throw new Error(
      `Remote agent "${input.action.remoteAgentName}" create-session request failed with HTTP ${response.status}.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new NonRetryableError(
      `Remote agent "${input.action.remoteAgentName}" create-session response was not valid JSON. ${UNKNOWN_REMOTE_OUTCOME}`,
    );
  }

  const parsed = CreateSessionResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new NonRetryableError(
      `Remote agent "${input.action.remoteAgentName}" create-session response was invalid. ${UNKNOWN_REMOTE_OUTCOME}`,
    );
  }
  const receiverVersion = readRemoteAgentProtocolVersion(parsed.data.protocolVersion);
  if (!servesRemoteAgentCaller(receiverVersion)) {
    throw new NonRetryableError(
      `${formatRemoteAgentProtocolMismatch({ name: input.action.remoteAgentName, receiverVersion })} ${UNKNOWN_REMOTE_OUTCOME} Remote session: ${parsed.data.sessionId}.`,
    );
  }

  if (receiverVersion !== REMOTE_AGENT_PROTOCOL_VERSION)
    return { earlierProtocol: receiverVersion, sessionId: parsed.data.sessionId };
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

export class RemoteAgentSessionGoneError extends Error {
  override readonly name = "RemoteAgentSessionGoneError";
}

async function isRemoteSessionGoneResponse(response: Response): Promise<boolean> {
  if (response.status === 404 || response.status === 410) return true;
  if (response.status !== 409) return false;
  const body: unknown = await response.json().catch(() => undefined);
  return isObject(body) && (body.code === "session_not_active" || body.code === "session_stranded");
}

export async function respondToRemoteAgentSession(input: {
  readonly remote: RemoteAgentBinding & { readonly sessionId: string };
  readonly headers: Record<string, string>;
  readonly auth: SessionAuthContext | null | undefined;
  readonly idempotencyKey?: string;
  readonly responses: readonly Answer[];
}): Promise<string | undefined> {
  const payload: Record<string, unknown> =
    input.remote.earlierProtocol === V26_INPUT_REMOTE_AGENT_PROTOCOL
      ? {
          inputResponses: input.responses.map(({ interactionId, optionId, text }) => ({
            requestId: interactionId,
            ...(optionId !== undefined && { optionId }),
            ...(text !== undefined && { text }),
          })),
        }
      : { answers: input.responses };
  if (input.remote.earlierProtocol === undefined && input.idempotencyKey !== undefined) {
    payload.idempotencyKey = input.idempotencyKey;
  }
  if (input.remote.forwardPrincipal === true && input.auth != null) {
    payload.forwardedPrincipal = { current: input.auth };
  }
  const allowPrivateNetworks = isPrivateAuthoredRemoteStreamHeaders(input.headers);
  assertRemoteAgentUrl(input.remote.url, input.remote.name, { allowPrivateNetworks });
  const response = await sendRemoteAgentRequest(
    createRemoteAgentRouteUrl(input.remote.url, createEveSessionRoutePath(input.remote.sessionId)),
    {
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json", ...input.headers },
      method: "POST",
    },
    {
      agentName: input.remote.name,
      allowPrivateNetworks,
    },
  );
  if (!response.ok) {
    const message = `Remote agent "${input.remote.name}" input answer failed with HTTP ${response.status}.`;
    if (await isRemoteSessionGoneResponse(response)) throw new RemoteAgentSessionGoneError(message);
    throw new Error(message);
  }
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
  const requestBody: {
    callback: typeof input.callback;
    forwardedPrincipal?: ForwardedPrincipal;
    idempotencyKey?: string;
    message: MessageContent<string | URL>;
    outputSchema?: JsonObject;
  } = {
    callback: {
      ...input.callback,
      url: callbackUrlForProtocol(
        input.callback.url,
        input.earlierProtocol ?? REMOTE_AGENT_PROTOCOL_VERSION,
      ),
    },
    message: input.message,
    outputSchema: input.outputSchema,
  };
  if (input.earlierProtocol === undefined && input.idempotencyKey !== undefined) {
    requestBody.idempotencyKey = input.idempotencyKey;
  }
  if (forwardedPrincipal !== undefined) {
    requestBody.forwardedPrincipal = forwardedPrincipal;
  }
  const targetUrl = await createRemoteAgentContinueUrl(input.remote, input.sessionId);
  const response = await sendRemoteAgentRequest(
    targetUrl,
    {
      body: JSON.stringify(requestBody),
      headers: {
        "content-type": "application/json",
        ...(await resolveRemoteAgentRequestHeaders(input.remote)),
      },
      method: "POST",
    },
    {
      agentName: input.remote.name,
      allowPrivateNetworks: allowPrivateRemoteAgentHosts(input.remote),
    },
  );

  if (!response.ok) {
    const compatibilityHint =
      response.status === 400 && forwardedPrincipal !== undefined
        ? " The receiver may support forwarded principals only on session creation; upgrade it before retrying."
        : "";
    throw new Error(
      `Remote agent "${input.remote.name}" continue-session request failed with HTTP ${response.status}.${compatibilityHint}`,
    );
  }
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
  readonly remote: Pick<
    ResolvedRuntimeRemoteAgentNode,
    "auth" | "authored" | "headers" | "name" | "resolveUrl" | "url"
  >;
  readonly sessionId: string;
}): Promise<CancelTurnResult> {
  const targetUrl = await createRemoteAgentCancelTurnUrl(input.remote, input.sessionId);
  const response = await sendRemoteAgentRequest(
    targetUrl,
    {
      headers: await resolveRemoteAgentRequestHeaders(input.remote),
      method: "POST",
    },
    {
      agentName: input.remote.name,
      allowPrivateNetworks: allowPrivateRemoteAgentHosts(input.remote),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Remote agent "${input.remote.name}" cancel-turn request failed with HTTP ${response.status}.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Remote agent "${input.remote.name}" cancel-turn response was not valid JSON.`);
  }

  const result = RemoteCancelResponseSchema.safeParse(body);
  if (
    !result.success ||
    (result.data.status === "accepted" && result.data.sessionId !== input.sessionId)
  ) {
    throw new Error(`Remote agent "${input.remote.name}" cancel-turn response was invalid.`);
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
  readonly remote: Pick<
    ResolvedRuntimeRemoteAgentNode,
    "auth" | "authored" | "headers" | "name" | "resolveUrl" | "url"
  >;
  readonly sessionId: string;
}): Promise<ResetResponse> {
  const remoteUrl = await resolveValidatedRemoteNodeUrl(input.remote);
  const headers = await resolveRemoteAgentRequestHeaders(input.remote);
  const response = await sendRemoteAgentRequest(
    createRemoteAgentRouteUrl(remoteUrl, createEveSessionResetRoutePath(input.sessionId)),
    {
      body: JSON.stringify({ reason: input.reason }),
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    },
    {
      agentName: input.remote.name,
      allowPrivateNetworks: allowPrivateRemoteAgentHosts(input.remote),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Remote agent "${input.remote.name}" reset-session request failed with HTTP ${response.status}.`,
    );
  }
  const result = RemoteResetResponseSchema.safeParse(await response.json());
  if (
    !result.success ||
    (result.data.status === "reset" && result.data.previousSessionId !== input.sessionId)
  ) {
    throw new Error(`Remote agent "${input.remote.name}" reset-session response was invalid.`);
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
  const registered = input.registry.get(input.nodeId);
  const definition = registered?.definition;
  if (input.dynamicRemoteAgent !== undefined) {
    if (definition === undefined) {
      throw new NonRetryableError(
        `Missing remote agent "${input.remoteAgentName}" in runtime registry.`,
      );
    }
    const config = input.dynamicRemoteAgent;
    const remote: {
      auth?: ResolvedRuntimeRemoteAgentNode["auth"];
      description: string;
      forwardPrincipal?: boolean;
      headers?: HeadersValue;
      kind: "remote";
      logicalPath: string;
      name: string;
      nodeId: string;
      path: string;
      sourceId: string;
      sourceKind: "module";
      url: string;
    } = {
      description: config.description,
      kind: "remote",
      logicalPath: definition.logicalPath,
      name: input.remoteAgentName,
      nodeId: input.nodeId,
      path: config.path,
      sourceId: definition.sourceId,
      sourceKind: "module",
      url: config.url,
    };
    if (config.forwardPrincipal !== undefined) {
      remote.forwardPrincipal = config.forwardPrincipal;
    }
    if (input.credentials?.auth !== undefined) remote.auth = input.credentials.auth;
    if (input.credentials?.headers !== undefined) remote.headers = input.credentials.headers;
    return remote;
  }
  if (definition?.kind !== "remote") {
    throw new NonRetryableError(
      `Missing remote agent "${input.remoteAgentName}" in runtime registry.`,
    );
  }
  return definition;
}

export { isPrivateAuthoredRemoteStreamHeaders };

export async function resolveRemoteAgentStreamHeaders(input: {
  readonly subagentRegistries?: readonly RuntimeSubagentRegistry[];
  readonly subagentRegistry?: RuntimeSubagentRegistry;
  readonly name: string;
  readonly resolverId?: string;
  readonly url: string;
  readonly dynamicBinding?: JsonValue | DynamicRemoteBinding;
}): Promise<Record<string, string>> {
  assertRemoteAgentUrl(input.url, input.name, {
    allowPrivateNetworks: input.resolverId !== undefined,
  });

  if (input.resolverId === undefined) {
    return {};
  }

  const registries =
    input.subagentRegistries ??
    (input.subagentRegistry !== undefined ? [input.subagentRegistry] : []);

  for (const subagentRegistry of registries) {
    const { dynamicNodeIds, dynamicResolvers } = subagentRegistry;
    if (dynamicNodeIds.has(input.resolverId)) {
      assertRemoteAgentUrl(input.url, input.name, { allowPrivateNetworks: false });
      if (input.dynamicBinding === undefined) {
        return {};
      }
      return await resolveRemoteAgentRequestHeaders(
        await remoteAgentCredentials({
          binding: input.dynamicBinding as DynamicRemoteBinding,
          destination: { name: input.name, url: input.url },
          nodeId: input.resolverId,
          resolvers: dynamicResolvers,
        }),
      );
    }
    const definition = subagentRegistry.subagentsByNodeId.get(input.resolverId)?.definition;
    if (definition === undefined) continue;
    if (
      definition.kind !== "remote" ||
      definition.name !== input.name ||
      (await resolveRemoteNodeUrl(definition)) !== input.url
    ) {
      throw new Error("Remote child stream resolver does not match the authored remote agent.");
    }
    const allowPrivateNetworks = allowPrivateRemoteAgentHosts(definition);
    assertRemoteAgentUrl(input.url, input.name, { allowPrivateNetworks });
    const headers = await resolveRemoteAgentRequestHeaders(definition);
    if (allowPrivateNetworks) {
      markPrivateAuthoredRemoteStreamHeaders(headers);
    }
    return headers;
  }

  throw new Error("This remote child's stream doesn't match an authored remote agent.");
}

function allowPrivateRemoteAgentHosts(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "authored">,
): boolean {
  return remote.authored === true && !isVercelEnvironment();
}

function toHeaderRecord(headers: RequestInit["headers"]): Record<string, string> {
  if (headers === undefined) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) {
    const record: Record<string, string> = {};
    for (const entry of headers) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
        record[entry[0]] = entry[1];
      }
    }
    return record;
  }
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      record[key] = value;
    }
  }
  return record;
}

async function sendRemoteAgentRequest(
  url: string,
  init: {
    readonly body?: string;
    readonly headers: Record<string, string>;
    readonly method: string;
  },
  options: {
    readonly agentName: string;
    readonly allowPrivateNetworks: boolean;
    readonly withDelegationTrace?: boolean;
  },
): Promise<Response> {
  const signal = AbortSignal.timeout(REMOTE_AGENT_REQUEST_TIMEOUT_MS);
  const pinnedFetch: typeof fetch = async (target, requestInit) => {
    const targetUrl = target instanceof Request ? target.url : String(target);
    try {
      return await requestPublicDestination(
        targetUrl,
        {
          allowLoopback: remoteAgentAllowsLoopback(),
          allowPrivateNetworks: options.allowPrivateNetworks,
        },
        {
          ...(typeof requestInit?.body === "string" && { body: requestInit.body }),
          headers: toHeaderRecord(requestInit?.headers),
          maxResponseSize: REMOTE_AGENT_MAX_RESPONSE_BYTES,
          method: requestInit?.method ?? init.method,
          redirect: "error",
          signal: requestInit?.signal ?? signal,
        },
      );
    } catch (error) {
      if (error instanceof UnsafeDestinationError) {
        const host = URL.parse(targetUrl)?.hostname ?? targetUrl;
        throw new NonRetryableError(
          `Remote agent "${options.agentName}" URL points to a blocked host ("${host}").`,
          { cause: error },
        );
      }
      throw error;
    }
  };
  const fetcher =
    options.withDelegationTrace === true ? agentDelegation.transport(pinnedFetch) : pinnedFetch;
  return await fetcher(url, {
    ...init,
    redirect: "error",
    signal,
  });
}

export async function resolveRemoteNodeUrl(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "resolveUrl" | "url">,
): Promise<string> {
  if (remote.resolveUrl !== undefined) {
    const resolved = await remote.resolveUrl();
    return resolved.trim();
  }
  return remote.url;
}

async function resolveValidatedRemoteNodeUrl(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "authored" | "name" | "resolveUrl" | "url">,
): Promise<string> {
  const url = await resolveRemoteNodeUrl(remote);
  assertRemoteAgentUrl(url, remote.name, {
    allowPrivateNetworks: allowPrivateRemoteAgentHosts(remote),
  });
  return url;
}

async function createRemoteAgentSessionUrl(
  remote: ResolvedRuntimeRemoteAgentNode,
): Promise<string> {
  return createRemoteAgentRouteUrl(await resolveValidatedRemoteNodeUrl(remote), remote.path);
}

async function createRemoteAgentCancelTurnUrl(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "authored" | "name" | "resolveUrl" | "url">,
  sessionId: string,
): Promise<string> {
  return createRemoteAgentRouteUrl(
    await resolveValidatedRemoteNodeUrl(remote),
    createEveSessionCancelRoutePath(sessionId),
  );
}

async function createRemoteAgentContinueUrl(
  remote: ResolvedRuntimeRemoteAgentNode,
  sessionId: string,
): Promise<string> {
  return createRemoteAgentRouteUrl(
    await resolveValidatedRemoteNodeUrl(remote),
    createEveSessionRoutePath(sessionId),
  );
}

async function resolveRemoteAgentRequestHeaders(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "auth" | "headers">,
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

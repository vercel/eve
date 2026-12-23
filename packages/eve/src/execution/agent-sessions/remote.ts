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
  createEveSessionStreamRoutePath,
} from "#protocol/routes.js";
import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";
import { utf8ByteLength } from "#shared/bytes.js";
import {
  ACTIVE_TURN_EXPANDED_TAIL_LINES,
  ACTIVE_TURN_INITIAL_TAIL_LINES,
  foldActiveTurnTail,
} from "#execution/active-turn-tail.js";
import { IDLE_ACTIVE_TURN, type ActiveTurnSnapshot } from "#shared/active-turn.js";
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
import type {
  DynamicRemoteAgentConfig,
  RemoteAgentCredentials,
} from "#subagents/dynamic-remote-agent-config.js";
import { remoteAgentCredentials } from "#execution/agent-sessions/remote-credentials.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import type { JsonValue } from "#shared/json.js";
import type { RemoteAgentBinding } from "#eve-channel/support.js";
import type { Answer } from "#shared/input.js";
import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import type { JsonObject } from "#shared/json.js";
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
    return agentDelegation.fetch(await createRemoteAgentSessionUrl(input.remote), {
      body: JSON.stringify(requestBody),
      headers: {
        "content-type": "application/json",
        ...headers,
      },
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
  const response = await fetch(
    createRemoteAgentRouteUrl(input.remote.url, createEveSessionRoutePath(input.remote.sessionId)),
    {
      body: JSON.stringify(payload),
      headers: { "content-type": "application/json", ...input.headers },
      method: "POST",
      redirect: "error",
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
  const response = await fetch(await createRemoteAgentContinueUrl(input.remote, input.sessionId), {
    body: JSON.stringify(requestBody),
    headers: {
      "content-type": "application/json",
      ...(await resolveRemoteAgentRequestHeaders(input.remote)),
    },
    method: "POST",
  });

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
    "auth" | "headers" | "name" | "resolveUrl" | "url"
  >;
  readonly sessionId: string;
  readonly turnId?: string | null;
}): Promise<CancelTurnResult> {
  const headers = await resolveRemoteAgentRequestHeaders(input.remote);
  const response = await fetch(
    await createRemoteAgentCancelTurnUrl(input.remote, input.sessionId),
    {
      ...(input.turnId !== undefined && {
        body: JSON.stringify({ turnId: input.turnId }),
        headers: { "content-type": "application/json", ...headers },
      }),
      ...(input.turnId === undefined && { headers }),
      method: "POST",
      redirect: "error",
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

const MAX_REMOTE_STATUS_BYTES = 1_048_576;
const MAX_REMOTE_STATUS_SCAN_BYTES = 32 * MAX_REMOTE_STATUS_BYTES;

interface RemoteTailRead {
  readonly droppedPrefix: boolean;
  readonly lines: readonly StoredLine[];
  readonly totalLines: number;
}

export async function readRemoteAgentTurnState(input: {
  readonly remote: Pick<
    ResolvedRuntimeRemoteAgentNode,
    "auth" | "headers" | "name" | "resolveUrl" | "url"
  >;
  readonly sessionId: string;
}): Promise<ActiveTurnSnapshot> {
  const baseUrl = createRemoteAgentRouteUrl(
    await resolveRemoteNodeUrl(input.remote),
    createEveSessionStreamRoutePath(input.sessionId),
  );

  const firstWindow = await fetchRemoteTailWindow({
    baseUrl,
    remote: input.remote,
    windowLines: ACTIVE_TURN_INITIAL_TAIL_LINES,
  });
  if (firstWindow === undefined) return IDLE_ACTIVE_TURN;

  const firstStartIndex =
    firstWindow.droppedPrefix || firstWindow.totalLines >= ACTIVE_TURN_INITIAL_TAIL_LINES ? 1 : 0;
  const first = foldActiveTurnTail(firstWindow.lines, { startIndex: firstStartIndex });
  if (!first.needsStepBack || firstWindow.droppedPrefix) {
    return first.snapshot;
  }

  const expandedWindow = await fetchRemoteTailWindow({
    baseUrl,
    remote: input.remote,
    windowLines: ACTIVE_TURN_EXPANDED_TAIL_LINES,
  });
  if (expandedWindow === undefined) return IDLE_ACTIVE_TURN;

  const expandedStartIndex =
    expandedWindow.droppedPrefix || expandedWindow.totalLines >= ACTIVE_TURN_EXPANDED_TAIL_LINES
      ? 1
      : 0;
  return foldActiveTurnTail(expandedWindow.lines, { startIndex: expandedStartIndex }).snapshot;
}

async function fetchRemoteTailWindow(input: {
  readonly baseUrl: string;
  readonly remote: Pick<ResolvedRuntimeRemoteAgentNode, "auth" | "headers" | "name">;
  readonly windowLines: number;
}): Promise<RemoteTailRead | undefined> {
  const url = new URL(input.baseUrl);
  url.searchParams.set("follow", "false");
  url.searchParams.set("startIndex", String(-input.windowLines));
  const response = await fetch(url.toString(), {
    headers: await resolveRemoteAgentRequestHeaders(input.remote),
    method: "GET",
    redirect: "error",
  });
  if (response.status === 404 || response.status === 410) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(
      `Remote agent "${input.remote.name}" status request failed with HTTP ${response.status}.`,
    );
  }
  return await readRemoteTailLines(
    response,
    MAX_REMOTE_STATUS_BYTES,
    MAX_REMOTE_STATUS_SCAN_BYTES,
    input.remote.name,
  );
}

async function readRemoteTailLines(
  response: Response,
  maxBytes: number,
  maxScanBytes: number,
  remoteName: string,
): Promise<RemoteTailRead> {
  if (response.body === null) {
    return { droppedPrefix: false, lines: [], totalLines: 0 };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let scannedBytes = 0;
  let totalLines = 0;
  let droppedPrefix = false;
  let currentChunks: Uint8Array[] = [];
  let currentBytes = 0;
  let discardCurrent = false;
  let v26History: V26HistoryReader | undefined;
  let fallbackV26TurnId: string | undefined;
  const kept: ({ readonly bytes: number; readonly line: StoredLine } | undefined)[] = [];
  let keptHead = 0;
  let keptBytes = 0;

  const pushSegment = (slice: Uint8Array): void => {
    if (slice.byteLength === 0 || discardCurrent) return;
    if (currentBytes + slice.byteLength > maxBytes) {
      currentChunks = [];
      currentBytes = 0;
      discardCurrent = true;
      if (keptHead < kept.length) {
        kept.length = 0;
        keptHead = 0;
        keptBytes = 0;
      }
      droppedPrefix = true;
      return;
    }
    currentChunks.push(slice);
    currentBytes += slice.byteLength;
  };

  const finishLine = (): void => {
    if (discardCurrent) {
      discardCurrent = false;
      totalLines += 1;
      return;
    }
    if (currentBytes === 0) return;
    const rawBytes = concatBytes(currentChunks, currentBytes);
    currentChunks = [];
    currentBytes = 0;
    const trimmed = decoder.decode(rawBytes).trim();
    if (trimmed.length === 0) return;
    const linePosition = totalLines;
    totalLines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const v26 = isV26Line(parsed);
    if (v26History === undefined && v26) {
      v26History = createV26HistoryReader();
    }
    const line =
      v26History === undefined
        ? isStoredLine(parsed)
          ? parsed
          : undefined
        : v26History.read(parsed, linePosition);
    if (line === undefined) {
      if (v26) {
        const record = parsed as {
          readonly data?: Record<string, unknown>;
          readonly type?: unknown;
        };
        const type = record.type;
        if (
          type === "turn.completed" ||
          type === "turn.cancelled" ||
          type === "turn.failed" ||
          type === "session.completed" ||
          type === "session.failed"
        ) {
          fallbackV26TurnId = undefined;
        } else if (
          typeof record.data?.turnId === "string" &&
          type !== "session.started" &&
          type !== "session.waiting" &&
          type !== "context.cleared"
        ) {
          fallbackV26TurnId = record.data.turnId;
        }
      }
      return;
    }
    fallbackV26TurnId = undefined;
    const retainedBytes =
      v26History === undefined
        ? rawBytes.byteLength
        : Math.max(rawBytes.byteLength, utf8ByteLength(JSON.stringify(line)));
    if (retainedBytes > maxBytes) {
      if (keptHead < kept.length) {
        kept.length = 0;
        keptHead = 0;
        keptBytes = 0;
      }
      droppedPrefix = true;
      return;
    }
    while (keptHead < kept.length && keptBytes + retainedBytes > maxBytes) {
      const evicted = kept[keptHead];
      if (evicted !== undefined) keptBytes -= evicted.bytes;
      kept[keptHead] = undefined;
      keptHead += 1;
      droppedPrefix = true;
    }
    if (keptHead >= 1024 && keptHead * 2 >= kept.length) {
      kept.splice(0, keptHead);
      keptHead = 0;
    }
    kept.push({ bytes: retainedBytes, line });
    keptBytes += retainedBytes;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      scannedBytes += value.byteLength;
      if (scannedBytes > maxScanBytes) {
        throw new Error(
          `Remote agent "${remoteName}" status response exceeded ${String(maxScanBytes)} bytes.`,
        );
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const newline = value.indexOf(0x0a, offset);
        if (newline === -1) {
          pushSegment(value.subarray(offset));
          break;
        }
        pushSegment(value.subarray(offset, newline));
        finishLine();
        offset = newline + 1;
      }
    }
    finishLine();
    const lines: StoredLine[] = [];
    for (let i = keptHead; i < kept.length; i += 1) {
      const entry = kept[i];
      if (entry !== undefined) lines.push(entry.line);
    }
    if (lines.length === 0 && fallbackV26TurnId !== undefined) {
      lines.push({
        progress: {
          data: { delta: "", partId: "v26_tail" },
          scope: { turnId: fallbackV26TurnId },
          type: "content.delta",
        },
      });
    }
    return { droppedPrefix, lines, totalLines };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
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
    "auth" | "headers" | "name" | "resolveUrl" | "url"
  >;
  readonly sessionId: string;
}): Promise<ResetResponse> {
  const headers = await resolveRemoteAgentRequestHeaders(input.remote);
  const remoteUrl = await resolveRemoteNodeUrl(input.remote);
  const response = await fetch(
    createRemoteAgentRouteUrl(remoteUrl, createEveSessionResetRoutePath(input.sessionId)),
    {
      body: JSON.stringify({ reason: input.reason }),
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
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

export async function resolveRemoteAgentStreamHeaders(input: {
  readonly subagentRegistries?: readonly RuntimeSubagentRegistry[];
  readonly subagentRegistry?: RuntimeSubagentRegistry;
  readonly name: string;
  readonly resolverId?: string;
  readonly url: string;
  readonly dynamicBinding?: JsonValue | DynamicRemoteBinding;
}): Promise<Record<string, string>> {
  if (input.resolverId === undefined) {
    return {};
  }

  const registries =
    input.subagentRegistries ??
    (input.subagentRegistry !== undefined ? [input.subagentRegistry] : []);
  for (const subagentRegistry of registries) {
    const { dynamicNodeIds, dynamicResolvers } = subagentRegistry;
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
    const definition = subagentRegistry.subagentsByNodeId.get(input.resolverId)?.definition;
    if (definition === undefined) continue;
    if (
      definition.kind !== "remote" ||
      definition.name !== input.name ||
      (await resolveRemoteNodeUrl(definition)) !== input.url
    ) {
      throw new Error("Remote child stream resolver does not match the authored remote agent.");
    }
    return await resolveRemoteAgentRequestHeaders(definition);
  }

  throw new Error("This remote child's stream doesn't match an authored remote agent.");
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

async function createRemoteAgentSessionUrl(
  remote: ResolvedRuntimeRemoteAgentNode,
): Promise<string> {
  return createRemoteAgentRouteUrl(await resolveRemoteNodeUrl(remote), remote.path);
}

async function createRemoteAgentCancelTurnUrl(
  remote: Pick<ResolvedRuntimeRemoteAgentNode, "resolveUrl" | "url">,
  sessionId: string,
): Promise<string> {
  return createRemoteAgentRouteUrl(
    await resolveRemoteNodeUrl(remote),
    createEveSessionCancelRoutePath(sessionId),
  );
}

async function createRemoteAgentContinueUrl(
  remote: ResolvedRuntimeRemoteAgentNode,
  sessionId: string,
): Promise<string> {
  return createRemoteAgentRouteUrl(
    await resolveRemoteNodeUrl(remote),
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

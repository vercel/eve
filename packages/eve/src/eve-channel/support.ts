import type { JsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import { HttpError } from "#channel/auth/definitions.js";
import { SessionStrandedError } from "#channel/session-stranded-error.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type { DeliveryReceipt } from "#protocol/delivery.js";
import {
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import type { SessionAuthContext, TurnMode, TurnPolicy } from "#channel/types.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { workflowEntryReference } from "#execution/workflow-references.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  type ClientContextValue,
  defaultEveAuth,
  type EveChannelConfig,
  type EveHandle,
  type EveMessageContext,
  type EveMessageResult,
} from "#eve-channel/types.js";

const log = createLogger("eve.channel");
const EVE_CHANNEL_AUTH = Symbol.for("eve.channel.eveAuth");
const PROXY_ALLOWED_HEADERS = [
  "x-accel-buffering",
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
];

export const setEveChannelAuth = (channel: object, auth: EveChannelConfig["auth"]): void => {
  Object.defineProperty(channel, EVE_CHANNEL_AUTH, {
    configurable: true,
    enumerable: false,
    value: auth,
  });
};

export const getEveChannelAuth = (value: unknown): EveChannelConfig["auth"] | undefined =>
  typeof value === "object" && value !== null
    ? (Reflect.get(value, EVE_CHANNEL_AUTH) as EveChannelConfig["auth"] | undefined)
    : undefined;

export const healthResponse = (): Response =>
  Response.json({ ok: true, status: "ready", workflowId: workflowEntryReference.workflowId });

export function sessionCommandErrorResponse(error: unknown): Response | undefined {
  if (SessionNotActiveError.is(error)) {
    return Response.json(
      {
        ok: false,
        code: error.code,
        error: error.retryable
          ? "The session is not ready to accept messages yet."
          : "The session is no longer active.",
      },
      { headers: { "cache-control": "no-store" }, status: 409 },
    );
  }
  if (!SessionStrandedError.is(error)) return undefined;
  return Response.json(
    {
      code: "session_stranded",
      error: "This session is no longer available.",
      ok: false,
      ...(error.owner.eveVersion !== undefined && { eveVersion: error.owner.eveVersion }),
    },
    { headers: { "cache-control": "no-store" }, status: 409 },
  );
}

export const deliveryResponse = (receipt: DeliveryReceipt): Response =>
  Response.json(
    {
      ok: true,
      sessionId: receipt.sessionId,
      deliveryId: receipt.deliveryId,
      inbox: receipt.inbox,
    },
    {
      headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: receipt.sessionId },
      status: 202,
    },
  );

export function proxyStreamResponse(upstream: Response): Response {
  const headers = new Headers(
    [...upstream.headers].filter(([name]) => PROXY_ALLOWED_HEADERS.includes(name)),
  );
  const contentType = upstream.ok ? EVE_MESSAGE_STREAM_CONTENT_TYPE : "application/json";
  headers.set("content-type", contentType);
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "no-store");
  const receivedType = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (receivedType !== contentType.split(";")[0] || (!upstream.ok && upstream.status < 400)) {
    void upstream.body?.cancel().catch(() => {});
    headers.set("content-type", "application/json");
    return Response.json(
      {
        ok: false,
        code: "invalid_stream_response",
        error: "Remote session stream returned an unexpected response type.",
      },
      { status: upstream.status >= 400 ? upstream.status : 502, headers },
    );
  }
  return new Response(upstream.body, {
    headers,
    status: upstream.status,
    statusText: upstream.statusText,
  });
}

export interface RemoteAgentBinding {
  readonly forwardPrincipal?: boolean;
  readonly name: string;
  readonly resolverId?: string;
  readonly dynamicBinding?: JsonValue;
  readonly url: string;
  readonly earlierProtocol?: number;
}

export async function findRemoteAgentBinding(input: {
  readonly callId: string;
  readonly childSessionId: string;
  readonly childStreamPath: string;
  readonly parent: {
    getChildBinding?(childSessionId: string): Promise<
      | {
          readonly callId: string;
          readonly name: string;
          readonly resolverId?: string;
          readonly dynamicBinding?: JsonValue;
          readonly streamPath: string;
          readonly url: string;
          readonly earlierProtocol?: number;
        }
      | undefined
    >;
  };
}): Promise<RemoteAgentBinding | undefined> {
  const recorded = await input.parent.getChildBinding?.(input.childSessionId);
  if (
    !recorded ||
    recorded.callId !== input.callId ||
    recorded.streamPath !== input.childStreamPath
  ) {
    return undefined;
  }
  return {
    name: recorded.name,
    url: recorded.url,
    ...(recorded.resolverId !== undefined && { resolverId: recorded.resolverId }),
    ...(recorded.dynamicBinding !== undefined && { dynamicBinding: recorded.dynamicBinding }),
    ...(recorded.earlierProtocol !== undefined && { earlierProtocol: recorded.earlierProtocol }),
  };
}

interface OnMessageOutcome {
  readonly auth: SessionAuthContext | null;
  readonly clientContext?: readonly string[];
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly title?: string;
  readonly turnPolicy?: TurnPolicy;
}

export async function resolveOnMessage(input: {
  readonly auth: SessionAuthContext | null;
  readonly clientContext?: ClientContextValue;
  readonly config: EveChannelConfig;
  readonly invocation?: EveHandle["invocation"];
  readonly message: MessageContent;
  readonly request: Request;
  readonly sessionId?: string;
  readonly turnPolicy?: TurnMode;
}): Promise<OnMessageOutcome | Response> {
  const handler =
    input.config.onMessage ?? ((ctx: EveMessageContext) => ({ auth: defaultEveAuth(ctx) }));
  let result: EveMessageResult;
  try {
    const eve: EveHandle = {
      caller: input.auth,
      clientContext: input.clientContext,
      request: input.request,
      ...(input.turnPolicy !== undefined && { turnPolicy: input.turnPolicy }),
      ...(input.sessionId !== undefined && { sessionId: input.sessionId }),
      ...(input.sessionId === undefined &&
        input.invocation !== undefined && { invocation: input.invocation }),
    };
    result = await handler({ eve }, input.message);
    if (result === null || result === undefined) {
      throw new TypeError("eveChannel onMessage must return an auth result.");
    }
  } catch (error) {
    if (HttpError.is(error)) return error.response;
    const errorId = logError(log, "onMessage handler failed", error, {
      sessionId: input.sessionId,
    });
    return Response.json(
      { error: "onMessage handler failed.", errorId, ok: false },
      { status: 500 },
    );
  }

  return {
    auth: result.auth,
    clientContext: resolveTurnClientContext(result.clientContext, input.clientContext),
    context: result.context,
    history: result.history,
    title: result.title,
    turnPolicy: result.turnPolicy,
  };
}

export function resolveTurnClientContext(
  replacement: ClientContextValue | undefined,
  requested: ClientContextValue | undefined,
): readonly string[] | undefined {
  const entries = (v: ClientContextValue | undefined) =>
    v === undefined || v === ""
      ? []
      : typeof v === "string"
        ? [v]
        : Array.isArray(v)
          ? v
          : [JSON.stringify(v)];
  const messages =
    replacement === undefined
      ? entries(requested).map((entry) => `Client context:\n${entry}`)
      : entries(replacement);
  return messages.length === 0 ? undefined : messages;
}

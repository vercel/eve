import type { JsonValue } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";

import { HttpError } from "#channel/http-error.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { DeliveryReceipt } from "#protocol/delivery.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import type { SessionAuthContext, TurnMode, TurnPolicy } from "#channel/types.js";
import type { RemoteAgentBinding } from "#shared/session-types.js";

export type { RemoteAgentBinding } from "#shared/session-types.js";
import type { SessionHistoryMessage } from "#internal/session-history.js";
import { workflowEntryReference } from "#hosts/workflow/references.js";
import { createLogger, logError } from "#context/logging.js";
import {
  type ClientContextValue,
  defaultEveAuth,
  type EveChannelConfig,
  type EveHandle,
  type EveMessageContext,
  type EveMessageResult,
} from "#eve-channel/types.js";

const log = createLogger("eve.channel");

const CLIENT_CONTEXT_PREFIX = "Client context:\n";
const EVE_CHANNEL_AUTH = Symbol.for("eve.channel.eveAuth");
const EVE_BUILT_IN_HEALTH_HANDLER = Symbol.for("eve.channel.builtInHealthHandler");
const EVE_BUILT_IN_INFO_HANDLER = Symbol.for("eve.channel.builtInInfoHandler");

export function markBuiltInHealthHandler<T extends Function>(handler: T): T {
  Object.defineProperty(handler, EVE_BUILT_IN_HEALTH_HANDLER, {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return handler;
}

export function isBuiltInHealthHandler(value: unknown): boolean {
  return typeof value === "function" && Reflect.get(value, EVE_BUILT_IN_HEALTH_HANDLER) === true;
}

export function markBuiltInInfoHandler<T extends Function>(handler: T): T {
  Object.defineProperty(handler, EVE_BUILT_IN_INFO_HANDLER, {
    configurable: true,
    enumerable: false,
    value: true,
  });
  return handler;
}

export function isBuiltInInfoHandler(value: unknown): boolean {
  return typeof value === "function" && Reflect.get(value, EVE_BUILT_IN_INFO_HANDLER) === true;
}

export function setEveChannelAuth(channel: object, auth: EveChannelConfig["auth"]): void {
  Object.defineProperty(channel, EVE_CHANNEL_AUTH, {
    configurable: true,
    enumerable: false,
    value: auth,
  });
}

export function getEveChannelAuth(value: unknown): EveChannelConfig["auth"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return Reflect.get(value, EVE_CHANNEL_AUTH) as EveChannelConfig["auth"] | undefined;
}

export function healthResponse(): Response {
  return Response.json({
    ok: true,
    status: "ready",
    workflowId: workflowEntryReference.workflowId,
  });
}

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
  const body: Record<string, unknown> = {
    code: "session_stranded",
    error: "This session is no longer available.",
    ok: false,
  };
  if (error.owner.eveVersion !== undefined) body.eveVersion = error.owner.eveVersion;
  return Response.json(body, { headers: { "cache-control": "no-store" }, status: 409 });
}

export function deliveryResponse(receipt: DeliveryReceipt): Response {
  return Response.json(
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
}

interface RemoteAgentStreamCoordinates {
  readonly callId: string;
  readonly childSessionId: string;
  readonly childStreamPath: string;
}

export async function findRemoteAgentBinding(
  input: RemoteAgentStreamCoordinates & {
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
  },
): Promise<RemoteAgentBinding | undefined> {
  const recorded = await input.parent.getChildBinding?.(input.childSessionId);
  if (
    recorded === undefined ||
    recorded.callId !== input.callId ||
    recorded.streamPath !== input.childStreamPath
  )
    return undefined;
  const binding: { -readonly [K in keyof RemoteAgentBinding]: RemoteAgentBinding[K] } = {
    name: recorded.name,
    url: recorded.url,
  };
  if (recorded.resolverId !== undefined) binding.resolverId = recorded.resolverId;
  if (recorded.dynamicBinding !== undefined) binding.dynamicBinding = recorded.dynamicBinding;
  if (recorded.earlierProtocol !== undefined) binding.earlierProtocol = recorded.earlierProtocol;
  return binding;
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
  const handler = input.config.onMessage ?? defaultOnMessage;

  let result: EveMessageResult;
  try {
    const base: EveHandle = {
      caller: input.auth,
      clientContext: input.clientContext,
      request: input.request,
      ...(input.turnPolicy !== undefined && { turnPolicy: input.turnPolicy }),
    };
    const eve: EveHandle =
      input.sessionId === undefined
        ? input.invocation === undefined
          ? base
          : { ...base, invocation: input.invocation }
        : { ...base, sessionId: input.sessionId };
    const ctx: EveMessageContext = { eve };
    result = await handler(ctx, input.message);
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
  const messages =
    replacement === undefined
      ? toContextEntries(requested).map((entry) => `${CLIENT_CONTEXT_PREFIX}${entry}`)
      : toContextEntries(replacement);
  return messages.length === 0 ? undefined : messages;
}

function toContextEntries(value: ClientContextValue | undefined): readonly string[] {
  if (value === undefined || value === "") return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value;
  return [JSON.stringify(value)];
}

function defaultOnMessage(ctx: EveMessageContext): EveMessageResult {
  return { auth: defaultEveAuth(ctx) };
}

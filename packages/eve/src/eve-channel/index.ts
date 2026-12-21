import { InvalidToolStubTargetError } from "#tool-stubs/validate-targets.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import { readToolStubVerification } from "#hosts/runtime/workflow-tool-stubs.js";
import { proxyStreamResponse } from "#eve-channel/stream-headers.js";
import { admitToSession } from "#eve-channel/session-access.js";
import { createUploadRef } from "#attachments/upload-refs.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { handleExpiredLegacyAuthorization } from "#backcompat/v26/legacy-session/authorization.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import type { SessionAuthContext, SessionParent, SessionTraceSeed } from "#channel/types.js";
import { internalSession, type Session } from "#channel/session.js";
import { resolveForwardedPrincipal } from "#channel/forwarded-principal.js";
import { createRemoteAgentRouteUrl } from "#subagents/remote-route-url.js";
import { createLogger, logError } from "#context/logging.js";
import {
  readAgentInfoRouteResponse,
  readRemoteAgentStreamHeadersResolver,
  readRouteSessionCreator,
} from "#channel/route-context.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import {
  AGENT_INFO_FORBIDDEN_CODE,
  AGENT_INFO_FORBIDDEN_MESSAGE,
  EVE_CALLBACK_ROUTE_PATTERN,
  EVE_CONNECTION_CALLBACK_ROUTE_PATTERN,
  EVE_HEALTH_ROUTE_PATH,
  EVE_INFO_ROUTE_PATH,
  EVE_SESSION_ROUTE_PATH,
  EVE_SESSION_CANCEL_ROUTE_PATTERN,
  EVE_SESSION_CLEAR_ROUTE_PATTERN,
  EVE_SESSION_COMPACT_ROUTE_PATTERN,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_END_ROUTE_PATTERN,
  EVE_SESSION_RESET_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
  EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
  EVE_SESSION_STUBS_ROUTE_PATTERN,
  EVE_SESSION_FILES_ROUTE_PATTERN,
  EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
  WORKFLOW_WEBHOOK_ROUTE_PATTERN,
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import { parseTraceparent, readAgentDispatchTraceContext } from "#protocol/traceparent.js";
import {
  readForwardedAudienceBaggage,
  readForwardedParentSessionBaggage,
} from "#protocol/baggage.js";
import { agentDelegation } from "#instrumentation/tracing/eve/delegation.js";
import {
  FAIL_CLOSED_FORWARDED_TRACE_ASSERTION,
  formatTraceContentCeiling,
} from "#shared/trace-policy.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import { isLocalDevAuth, localDev, routeAuth } from "#channel/auth/definitions.js";
import { defaultEveAudience } from "#eve-channel/audience.js";
import { turnPolicyForRequest } from "#eve-channel/turn-policy-request.js";
import { mergeUploadPolicy } from "#channel/upload-policy.js";
import {
  defineChannel,
  DELETE,
  GET,
  HEAD,
  PATCH,
  POST,
  PUT,
  type RouteContext,
} from "#definitions/authoring/channel.js";
import {
  checkUploadPolicy,
  createSessionStreamResponse,
  deriveOperationContinuationToken,
  parseCancelTurnBody,
  parseCreateBody,
  parseIncludeTailIndex,
  parseOptionalJsonRequest,
  parseResetBody,
  parseSessionControlBody,
  parseSessionMessageBody,
  parseStartIndex,
  rememberCurrentSession,
  requireSessionId,
} from "#eve-channel/request.js";
import { parseSessionUploadRequest } from "#eve-channel/upload-request.js";
import { prepareSessionHistory } from "#channel/send-input.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { attachClientContext } from "#shared/client-context.js";
import { deliveryIdForIdempotencyKey } from "#channel/delivery-idempotency.js";
import {
  REMOTE_AGENT_PROTOCOL_MISMATCH,
  REMOTE_AGENT_PROTOCOL_VERSION,
  formatEarlierRemoteChildStreamError,
} from "#protocol/remote-agent-protocol.js";
import type { ParsedCreateBody } from "#eve-channel/create-request.js";
import {
  findRemoteAgentBinding,
  healthResponse,
  markBuiltInHealthHandler,
  type RemoteAgentBinding,
  resolveOnMessage,
  sessionCommandErrorResponse,
  setEveChannelAuth,
  deliveryResponse,
  resolveTurnClientContext,
} from "#eve-channel/support.js";
import type {
  EveAuthResult,
  EveChannel,
  EveChannelConfig,
  EveEventContext,
} from "#eve-channel/types.js";

export * from "#eve-channel/types.js";
export { eveVercelOidc, type EveVercelOidcOptions } from "#eve-channel/auth.js";

const log = createLogger("eve.channel");

const AGENT_INFO_PRINCIPAL_TYPES: ReadonlySet<string> = new Set([
  "service",
  "runtime",
  "local-dev",
]);
const localDevelopmentCaller = localDev();

async function canReadAgentInfo(
  request: Request,
  caller: EveAuthResult,
  localDevConfigured: boolean,
): Promise<boolean> {
  if (caller.allowAgentInfo === true) return true;
  if (caller.allowAgentInfo === false) return false;
  if (AGENT_INFO_PRINCIPAL_TYPES.has(caller.principalType)) return true;
  return localDevConfigured && Boolean(await localDevelopmentCaller(request));
}

function sessionNotFoundResponse(): Response {
  return Response.json({ error: "Session not found.", ok: false }, { status: 404 });
}

function subagentStreamNotFoundResponse(): Response {
  return Response.json({ error: "Subagent stream not found.", ok: false }, { status: 404 });
}

function sessionNotActiveResponse(): Response {
  return sessionCommandErrorResponse(new SessionNotActiveError())!;
}

function noActiveSessionResponse(): Response {
  return Response.json(
    { ok: true, status: "no_active_session" },
    { headers: { "cache-control": "no-store" }, status: 200 },
  );
}

function createdSessionBody(sessionId: string, body: ParsedCreateBody, deliveryId?: string) {
  const created: {
    ok: true;
    protocolVersion?: number;
    status?: "accepted";
    sessionId: string;
    deliveryId?: string;
  } = { ok: true, sessionId };
  if (deliveryId !== undefined) created.deliveryId = deliveryId;
  if (body.callback !== undefined) created.status = "accepted";
  if (body.protocolVersion !== undefined) created.protocolVersion = body.protocolVersion;
  return created;
}

const lazyRoute =
  (load: () => Promise<(req: Request, ctx: RouteContext) => Promise<Response>>) =>
  async (req: Request, ctx: RouteContext) =>
    await (
      await load()
    )(req, ctx);

const lazyWorkflowWebhookHandler = async (req: Request, ctx: RouteContext) =>
  await workflowCallbacks.handleWorkflowWebhookRequest(req, ctx);

const lazyConnectionCallbackHandler = lazyRoute(
  async () =>
    (await import("#execution/connections/callback-route.js")).handleConnectionCallbackRequest,
);

/**
 * Defines the eve channel, the agent's default HTTP API under `/eve/v1` for creating sessions,
 * sending messages, and streaming events. Export it from `agent/channels/eve.ts` only to change
 * the defaults, such as who may call the routes.
 */
export function eveChannel(input: EveChannelConfig): EveChannel {
  const uploadPolicy = mergeUploadPolicy(input.uploadPolicy);
  const localDevConfigured = (Array.isArray(input.auth) ? input.auth : [input.auth]).some(
    isLocalDevAuth,
  );
  const admit = (
    request: Request,
    sessionId: string,
    caller: EveAuthResult,
    unavailable: () => Response,
    forwarded?: SessionAuthContext,
  ) =>
    admitToSession({
      caller: sessionAuthFromResult(caller),
      forwarded,
      request,
      sessionAccess: input.sessionAccess,
      sessionId,
      unavailable,
    });
  const openSession = async (
    request: Request,
    params: Readonly<Record<string, string>>,
    unavailable: () => Response,
  ) => {
    const authResult = await routeAuth(request, input.auth);
    if (authResult instanceof Response) return authResult;
    const sessionId = requireSessionId(params);
    if (sessionId instanceof Response) return sessionId;
    const denied = await admit(request, sessionId, authResult, unavailable);
    return denied ?? { authResult, sessionId };
  };

  const channel = defineChannel<undefined, EveEventContext>({
    cors: input.cors,
    turnPolicy: input.turnPolicy,
    audience: (classifierInput) => {
      const audience = input.audience ?? defaultEveAudience;
      return typeof audience === "function" ? audience(classifierInput) : audience;
    },
    routes: [
      GET(
        EVE_HEALTH_ROUTE_PATH,
        markBuiltInHealthHandler(async () => healthResponse()),
      ),
      HEAD(
        EVE_HEALTH_ROUTE_PATH,
        markBuiltInHealthHandler(async () => healthResponse()),
      ),

      GET(EVE_INFO_ROUTE_PATH, async (req, args) => {
        const authResult = await routeAuth(req, input.auth);
        if (authResult instanceof Response) return authResult;
        if (!(await canReadAgentInfo(req, authResult, localDevConfigured))) {
          return Response.json(
            { code: AGENT_INFO_FORBIDDEN_CODE, error: AGENT_INFO_FORBIDDEN_MESSAGE, ok: false },
            { status: 403 },
          );
        }

        const respond = readAgentInfoRouteResponse(args);
        if (respond === undefined) {
          return Response.json(
            { error: "Agent info route requires internal channel dispatch context.", ok: false },
            { status: 500 },
          );
        }

        return await respond();
      }),

      GET(
        `${EVE_ROUTE_PREFIX}/connections/:name/callback/:token`,
        handleExpiredLegacyAuthorization,
      ),
      POST(
        `${EVE_ROUTE_PREFIX}/connections/:name/callback/:token`,
        handleExpiredLegacyAuthorization,
      ),
      GET(EVE_CONNECTION_CALLBACK_ROUTE_PATTERN, lazyConnectionCallbackHandler),
      POST(EVE_CONNECTION_CALLBACK_ROUTE_PATTERN, lazyConnectionCallbackHandler),
      POST(
        EVE_CALLBACK_ROUTE_PATTERN,
        async (req, ctx) => await workflowCallbacks.handleSessionCallbackRequest(req, ctx),
      ),
      GET(WORKFLOW_WEBHOOK_ROUTE_PATTERN, lazyWorkflowWebhookHandler),
      POST(WORKFLOW_WEBHOOK_ROUTE_PATTERN, lazyWorkflowWebhookHandler),
      PUT(WORKFLOW_WEBHOOK_ROUTE_PATTERN, lazyWorkflowWebhookHandler),
      PATCH(WORKFLOW_WEBHOOK_ROUTE_PATTERN, lazyWorkflowWebhookHandler),
      DELETE(WORKFLOW_WEBHOOK_ROUTE_PATTERN, lazyWorkflowWebhookHandler),

      POST(EVE_SESSION_ROUTE_PATH, async (req, args) => {
        const authResult = await routeAuth(req, input.auth);
        if (authResult instanceof Response) return authResult;
        const auth = sessionAuthFromResult(authResult);

        const payload = await parseOptionalJsonRequest(req);
        if (payload instanceof Response) return payload;
        if (payload.stubs !== undefined && authResult.allowToolStubs !== true) {
          return Response.json(
            { ok: false, error: "Tool stubbing is not permitted for this caller." },
            { status: 403 },
          );
        }
        const forwarded = await resolveForwardedPrincipal({
          trustedForwarders: input.trustedForwarders,
          forwarder: auth,
          payload,
        });
        if (forwarded instanceof Response) return forwarded;

        const body = parseCreateBody(payload);
        if (body instanceof Response) return body;
        const forwardedParentSession =
          body.callback === undefined
            ? "absent"
            : readForwardedParentSessionBaggage(req.headers.get("baggage"));
        let parent: SessionParent | undefined;
        if (typeof forwardedParentSession === "object") {
          if (forwardedParentSession.callId !== body.callback?.callId) {
            log.warn("ignoring remote parent lineage with a mismatched callback", {
              forwarder: authResult.principalId,
            });
          } else {
            let accepted = forwarded.accepted;
            if (!accepted && input.trustedForwarders !== undefined) {
              try {
                accepted = await input.trustedForwarders(auth, {});
              } catch (error) {
                const errorId = logError(log, "trustedForwarders handler failed", error, {
                  forwarder: authResult.principalId,
                });
                return Response.json(
                  { error: "trustedForwarders handler failed.", errorId, ok: false },
                  { status: 500 },
                );
              }
            }
            if (accepted) {
              parent = forwardedParentSession;
            } else {
              log.warn("ignoring remote parent lineage from an untrusted forwarder", {
                forwarder: authResult.principalId,
              });
            }
          }
        } else if (forwardedParentSession === "malformed") {
          log.warn("ignoring malformed remote parent lineage", {
            forwarder: authResult.principalId,
          });
        }
        const transportParentTraceContext =
          body.callback === undefined
            ? undefined
            : parseTraceparent(req.headers.get("traceparent"));
        const parsedParentTraceContext =
          body.callback === undefined
            ? undefined
            : (readAgentDispatchTraceContext(
                req.headers.get("tracestate"),
                transportParentTraceContext,
              ) ?? transportParentTraceContext);

        const policyRejection = checkUploadPolicy(body, uploadPolicy);
        if (policyRejection !== null) return policyRejection;

        if (body.operationId !== undefined && forwarded.auth.principalType === "anonymous") {
          return Response.json(
            { error: "operationId requires an authenticated principal.", ok: false },
            { status: 400 },
          );
        }
        const operationToken =
          body.operationId === undefined
            ? undefined
            : await deriveOperationContinuationToken({
                auth: forwarded.auth,
                operationId: body.operationId,
              });
        const initialDeliveryId =
          operationToken === undefined ? undefined : `delivery:${operationToken}`;
        if (operationToken !== undefined) {
          const owner = await args.resolveSession(operationToken);
          if (owner !== undefined) {
            return Response.json(createdSessionBody(owner.id, body, initialDeliveryId), {
              headers: {
                "cache-control": "no-store",
                [EVE_SESSION_ID_HEADER]: owner.id,
              },
              status: 202,
            });
          }
        }

        const forwardedTraceAssertion =
          transportParentTraceContext === undefined
            ? "absent"
            : readForwardedAudienceBaggage(req.headers.get("baggage"));
        const acceptsForwardedTracePolicy =
          forwarded.accepted &&
          transportParentTraceContext !== undefined &&
          (transportParentTraceContext.traceFlags & 1) === 1;
        const acceptedForwardedTracePolicy = !acceptsForwardedTracePolicy
          ? undefined
          : typeof forwardedTraceAssertion === "object"
            ? forwardedTraceAssertion
            : forwardedTraceAssertion === "malformed"
              ? FAIL_CLOSED_FORWARDED_TRACE_ASSERTION
              : undefined;
        let parentTraceContext: SessionTraceSeed | undefined = parsedParentTraceContext;
        if (acceptedForwardedTracePolicy !== undefined && parsedParentTraceContext !== undefined) {
          parentTraceContext = {
            ...parsedParentTraceContext,
            forwardedTracePolicy: acceptedForwardedTracePolicy,
          };
        }
        if (forwardedTraceAssertion === "malformed") {
          log.warn("using metadata-only policy for malformed forwarded audience baggage", {
            forwarder: authResult.principalId,
          });
        } else if (typeof forwardedTraceAssertion === "object") {
          if (acceptedForwardedTracePolicy !== undefined) {
            log.info("accepted forwarded trace policy", {
              audience: forwardedTraceAssertion.originAudience,
              ceiling: formatTraceContentCeiling(forwardedTraceAssertion.ceiling),
              forwarder: authResult.principalId,
            });
          } else {
            log.warn("ignoring forwarded trace policy without an accepted sampled principal", {
              forwarder: authResult.principalId,
            });
          }
        }

        const messageResult =
          body.message === undefined
            ? {
                auth: forwarded.auth,
                clientContext: resolveTurnClientContext(undefined, body.context),
              }
            : await resolveOnMessage({
                auth: forwarded.auth,
                clientContext: body.context,
                config: input,
                invocation:
                  parent === undefined || body.operationId === undefined
                    ? undefined
                    : { operationId: body.operationId },
                message: body.message,
                request: req,
              });
        if (messageResult instanceof Response) return messageResult;
        const createSession = readRouteSessionCreator(args);
        if (createSession === undefined) {
          return Response.json(
            { error: "Session creation requires internal channel dispatch context.", ok: false },
            { status: 500 },
          );
        }

        const earlierCallerProtocol =
          body.protocolVersion === undefined ||
          body.protocolVersion === REMOTE_AGENT_PROTOCOL_VERSION
            ? undefined
            : body.protocolVersion;
        let handle: Awaited<ReturnType<typeof createSession>>;
        try {
          handle = await agentDelegation.receive(
            {
              headers: req.headers,
              delegated: body.callback !== undefined,
              trusted: forwarded.accepted,
              parent,
              callerTrace: parsedParentTraceContext,
              parentTraceContext,
            },
            ({ conversationId, parentTraceContext: inheritedTrace }) => {
              return createSession({
                deliveryId: initialDeliveryId,
                audienceAuth: auth,
                toolStubs:
                  body.stubs === undefined
                    ? undefined
                    : {
                        rules: body.stubs,
                        token: crypto.randomUUID(),
                      },
                auth: messageResult.auth,
                capabilities:
                  earlierCallerProtocol === undefined
                    ? (body.capabilities ?? { requestInput: true })
                    : { requestInput: false },
                callback: body.callback,
                earlierCallerProtocol,
                continuationToken: operationToken,
                initiatorAuth: forwarded.accepted ? forwarded.initiatorAuth : undefined,
                input: attachClientContext(
                  {
                    message: body.message,
                    context: messageResult.context,
                    history: prepareSessionHistory(
                      "history" in messageResult ? messageResult.history : undefined,
                    ),
                    ...(body.metadata !== undefined && { metadata: body.metadata }),
                    outputSchema: body.outputSchema,
                  },
                  messageResult.clientContext,
                ),
                conversationId,
                parent,
                parentTraceContext: inheritedTrace,
                traceRoot: parent === undefined ? undefined : { kind: "own" },
                title: messageResult.title,
              });
            },
          );
        } catch (error) {
          if (error instanceof InvalidToolStubTargetError) {
            return Response.json({ error: error.message, ok: false }, { status: 400 });
          }
          const errorId = logError(log, "session-create request failed", error);
          return Response.json(
            { error: "Failed to create the session.", errorId, ok: false },
            { status: 500 },
          );
        }

        if (operationToken === undefined) rememberCurrentSession(handle.sessionId);
        return Response.json(
          createdSessionBody(handle.sessionId, body, initialDeliveryId ?? handle.deliveryId),
          {
            headers: {
              "cache-control": "no-store",
              [EVE_SESSION_ID_HEADER]: handle.sessionId,
            },
            status: 202,
          },
        );
      }),

      POST(EVE_SESSION_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const authResult = await routeAuth(req, input.auth);
        if (authResult instanceof Response) return authResult;

        const sessionId = requireSessionId(params);
        if (sessionId instanceof Response) return sessionId;
        const payload = await parseOptionalJsonRequest(req);
        if (payload instanceof Response) return payload;
        if (Object.keys(payload).length === 0) {
          const denied = await admit(req, sessionId, authResult, noActiveSessionResponse);
          if (denied !== undefined) return denied;
          try {
            const result = await attachSession(sessionId).prewarm();
            return Response.json(
              { ok: true, ...result },
              {
                headers: { "cache-control": "no-store" },
                status: result.status === "accepted" ? 202 : 200,
              },
            );
          } catch (error) {
            const errorId = logError(log, "session-prewarm request failed", error, { sessionId });
            return Response.json(
              { ok: false, error: "Failed to prewarm the session.", errorId },
              { status: 500 },
            );
          }
        }
        const forwarded = await resolveForwardedPrincipal({
          trustedForwarders: input.trustedForwarders,
          forwarder: sessionAuthFromResult(authResult),
          payload,
        });
        if (forwarded instanceof Response) return forwarded;
        const denied = await admit(
          req,
          sessionId,
          authResult,
          sessionNotActiveResponse,
          forwarded.accepted ? forwarded.auth : undefined,
        );
        if (denied !== undefined) return denied;
        const body = parseSessionMessageBody(payload);
        if (body instanceof Response) return body;

        const policyRejection = checkUploadPolicy(body, uploadPolicy);
        if (policyRejection !== null) return policyRejection;

        let clientContext = resolveTurnClientContext(undefined, body.context);
        let context: readonly string[] | undefined;
        let history: readonly SessionHistoryMessage[] | undefined;
        let title: string | undefined;
        let hookTurnPolicy: EveChannelConfig["turnPolicy"];
        let dispatchAuth: SessionAuthContext | null = forwarded.auth;
        if (body.message !== undefined) {
          const messageResult = await resolveOnMessage({
            auth: forwarded.auth,
            clientContext: body.context,
            config: input,
            message: body.message,
            request: req,
            sessionId,
            turnPolicy: body.turnPolicy,
          });
          if (messageResult instanceof Response) return messageResult;
          clientContext = messageResult.clientContext;
          context = messageResult.context;
          history = messageResult.history;
          title = messageResult.title;
          hookTurnPolicy = messageResult.turnPolicy;
          dispatchAuth = messageResult.auth;
        }

        let result: Awaited<ReturnType<Session["send"]>>;
        try {
          const session = attachSession(sessionId);
          const options = attachClientContext(
            {
              auth: dispatchAuth,
              inbox: body.inbox,
              callback: body.callback,
              context,
              history,
              ...(body.metadata !== undefined && { metadata: body.metadata }),
              outputSchema: body.outputSchema,
              turnPolicy: hookTurnPolicy ?? turnPolicyForRequest(body.turnPolicy, input.turnPolicy),
              title,
              ...(body.idempotencyKey !== undefined && {
                deliveryId: await deliveryIdForIdempotencyKey(body.idempotencyKey),
                idempotencyKey: body.idempotencyKey,
              }),
            },
            clientContext,
          );
          result =
            body.answers === undefined
              ? await session.send(body.message!, options)
              : await session.respond(body.answers, options);
        } catch (error) {
          const stranded = sessionCommandErrorResponse(error);
          if (stranded !== undefined) return stranded;
          const errorId = logError(log, "session-message request failed", error, { sessionId });
          return Response.json(
            { error: "Failed to send the session message.", errorId, ok: false },
            { status: 500 },
          );
        }
        return deliveryResponse(result);
      }),

      POST(EVE_SESSION_FILES_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const opened = await openSession(req, params, sessionNotActiveResponse);
        if (opened instanceof Response) return opened;
        const { sessionId } = opened;

        const session = internalSession(attachSession(sessionId));
        if (session.storeUpload === undefined) {
          await req.body?.cancel().catch(() => {});
          return Response.json(
            { error: "Session file uploads are not supported by this runtime.", ok: false },
            { headers: { "cache-control": "no-store" }, status: 501 },
          );
        }

        const parsed = await parseSessionUploadRequest(req, uploadPolicy);
        if (parsed instanceof Response) return parsed;

        const id = crypto.randomUUID();
        try {
          await session.storeUpload(id, parsed.bytes);
        } catch (error) {
          const commandError = sessionCommandErrorResponse(error);
          if (commandError !== undefined) return commandError;
          const errorId = logError(log, "session-file-upload request failed", error, { sessionId });
          return Response.json(
            { error: "Failed to store the uploaded file.", errorId, ok: false },
            { headers: { "cache-control": "no-store" }, status: 500 },
          );
        }

        return Response.json(
          {
            ok: true,
            id,
            data: createUploadRef(id),
            mediaType: parsed.mediaType,
            ...(parsed.filename !== undefined && { filename: parsed.filename }),
            size: parsed.bytes.byteLength,
          },
          { headers: { "cache-control": "no-store" }, status: 201 },
        );
      }),

      POST(EVE_SESSION_CANCEL_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const opened = await openSession(req, params, sessionNotActiveResponse);
        if (opened instanceof Response) return opened;
        const { authResult, sessionId } = opened;
        const body = await parseCancelTurnBody(req);
        if (body instanceof Response) return body;
        let result: Awaited<ReturnType<Session["cancel"]>>;
        try {
          result = await attachSession(sessionId).cancel({
            auth: sessionAuthFromResult(authResult),
            turnId: body.turnId,
          });
        } catch (error) {
          const commandError = sessionCommandErrorResponse(error);
          if (commandError !== undefined) return commandError;
          const errorId = logError(log, "cancel-turn request failed", error, { sessionId });
          return Response.json(
            { error: "Failed to cancel the turn.", errorId, ok: false },
            { status: 500 },
          );
        }
        return deliveryResponse(result);
      }),

      POST(EVE_SESSION_COMPACT_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const opened = await openSession(req, params, sessionNotActiveResponse);
        if (opened instanceof Response) return opened;
        const { authResult, sessionId } = opened;
        const body = await parseSessionControlBody(req);
        if (body instanceof Response) return body;
        let result: Awaited<ReturnType<Session["compact"]>>;
        try {
          result = await attachSession(sessionId).compact({
            auth: sessionAuthFromResult(authResult),
          });
        } catch (error) {
          const commandError = sessionCommandErrorResponse(error);
          if (commandError !== undefined) return commandError;
          const errorId = logError(log, "session-compaction request failed", error, { sessionId });
          return Response.json(
            { error: "Failed to compact the session.", errorId, ok: false },
            { status: 500 },
          );
        }
        return deliveryResponse(result);
      }),

      POST(EVE_SESSION_CLEAR_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const opened = await openSession(req, params, sessionNotActiveResponse);
        if (opened instanceof Response) return opened;
        const { authResult, sessionId } = opened;
        const body = await parseSessionControlBody(req);
        if (body instanceof Response) return body;
        let result: Awaited<ReturnType<Session["clear"]>>;
        try {
          result = await attachSession(sessionId).clear({
            auth: sessionAuthFromResult(authResult),
          });
        } catch (error) {
          const stranded = sessionCommandErrorResponse(error);
          if (stranded !== undefined) return stranded;
          const errorId = logError(log, "session-clear request failed", error, { sessionId });
          return Response.json(
            { error: "Failed to clear the session context.", errorId, ok: false },
            { status: 500 },
          );
        }
        return deliveryResponse(result);
      }),

      ...[EVE_SESSION_END_ROUTE_PATTERN, EVE_SESSION_RESET_ROUTE_PATTERN].map((path) =>
        POST(path, async (req, { attachSession, params }) => {
          const opened = await openSession(req, params, sessionNotActiveResponse);
          if (opened instanceof Response) return opened;
          const { authResult, sessionId } = opened;
          const body = await parseResetBody(req);
          if (body instanceof Response) return body;
          let result: Awaited<ReturnType<Session["end"]>>;
          try {
            result = await attachSession(sessionId).end({
              auth: sessionAuthFromResult(authResult),
              reason: body.reason,
            });
          } catch (error) {
            const commandError = sessionCommandErrorResponse(error);
            if (commandError !== undefined) return commandError;
            const errorId = logError(log, "session-end request failed", error, { sessionId });
            return Response.json(
              { error: "Failed to end the session.", errorId, ok: false },
              { status: 500 },
            );
          }
          return deliveryResponse(result);
        }),
      ),

      GET(EVE_SESSION_STUBS_ROUTE_PATTERN, async (req, { params }) => {
        const authResult = await routeAuth(req, input.auth);
        if (authResult instanceof Response) return authResult;
        if (authResult.allowToolStubs !== true) {
          return Response.json(
            { error: "Tool stubbing is not permitted for this caller.", ok: false },
            { status: 403 },
          );
        }
        const sessionId = requireSessionId(params);
        if (sessionId instanceof Response) return sessionId;
        const denied = await admit(req, sessionId, authResult, sessionNotFoundResponse);
        if (denied !== undefined) return denied;
        try {
          const verification = await readToolStubVerification(sessionId);
          if (verification === undefined) {
            return sessionNotFoundResponse();
          }
          return Response.json(verification, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          const errorId = logError(log, "tool-stub verification request failed", error, {
            sessionId,
          });
          return Response.json(
            { error: "Failed to verify tool stubs.", errorId, ok: false },
            { status: 500 },
          );
        }
      }),

      GET(EVE_SESSION_STREAM_ROUTE_PATTERN, async (req, { attachSession, params }) => {
        const opened = await openSession(req, params, sessionNotFoundResponse);
        if (opened instanceof Response) return opened;
        return await createSessionStreamResponse(req, attachSession(opened.sessionId));
      }),

      GET(EVE_DESCENDANT_STREAM_ROUTE_PATTERN, async (req, args) => {
        const { descendantStreamResponse, unavailable } =
          await import("#eve-channel/descendant-stream.js");
        const opened = await openSession(req, args.params, unavailable);
        if (opened instanceof Response) return opened;
        return descendantStreamResponse({
          request: req,
          root: args.attachSession(opened.sessionId),
          attachSession: args.attachSession,
          resolveHeaders: readRemoteAgentStreamHeadersResolver(args),
        });
      }),

      GET(EVE_SUBAGENT_STREAM_ROUTE_PATTERN, async (req, args) => {
        const authResult = await routeAuth(req, input.auth);
        if (authResult instanceof Response) return authResult;

        const parentSessionId = args.params.parentSessionId;
        const callId = args.params.callId;
        const childSessionId = args.params.childSessionId;
        if (!parentSessionId || !callId || !childSessionId) {
          return Response.json(
            { error: "Missing subagent stream coordinates.", ok: false },
            { status: 400 },
          );
        }

        const denied = await admit(
          req,
          parentSessionId,
          authResult,
          subagentStreamNotFoundResponse,
        );
        if (denied !== undefined) return denied;

        const startIndex = parseStartIndex(req);
        if (startIndex instanceof Response) return startIndex;
        const includeTailIndex = parseIncludeTailIndex(req);

        const childStreamPath = createEveSubagentStreamRoutePath({
          callId,
          childSessionId,
          parentSessionId,
        });
        let binding: RemoteAgentBinding;
        try {
          const parent = args.attachSession(parentSessionId);
          const found = await findRemoteAgentBinding({
            callId,
            childSessionId,
            childStreamPath,
            parent: internalSession(parent),
          });
          if (found === undefined) {
            throw new Error("Remote subagent binding not found.");
          }
          binding = found;
        } catch {
          return subagentStreamNotFoundResponse();
        }
        if (binding.earlierProtocol !== undefined) {
          return Response.json(
            {
              code: REMOTE_AGENT_PROTOCOL_MISMATCH,
              error: formatEarlierRemoteChildStreamError({
                childVersion: binding.earlierProtocol,
                name: binding.name,
              }),
              ok: false,
            },
            { status: 409 },
          );
        }

        const resolveHeaders = readRemoteAgentStreamHeadersResolver(args);
        if (resolveHeaders === undefined) {
          return Response.json(
            {
              error: "Subagent stream proxy requires internal channel dispatch context.",
              ok: false,
            },
            { status: 500 },
          );
        }

        let headers: Record<string, string>;
        try {
          headers = await resolveHeaders(binding);
        } catch {
          return subagentStreamNotFoundResponse();
        }

        const upstreamUrl = new URL(
          createRemoteAgentRouteUrl(binding.url, createEveSessionStreamRoutePath(childSessionId)),
        );
        if (startIndex !== undefined) {
          upstreamUrl.searchParams.set("startIndex", String(startIndex));
        }
        if (includeTailIndex) {
          upstreamUrl.searchParams.set("includeTailIndex", "1");
        }

        const upstream = await fetch(upstreamUrl, {
          cache: "no-store",
          headers,
          redirect: "manual",
          signal: req.signal,
        });
        return proxyStreamResponse(upstream);
      }),
    ],
    events: input.events,
    fetchFile: input.fetchFile,
    uploadPolicy: input.uploadPolicy,
  });
  setEveChannelAuth(channel, input.auth);
  return channel;
}

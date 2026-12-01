import { InvalidToolStubTargetError } from "#tool-stubs/validate-targets.js";
import { readStubFailure, readMatchedStubRules } from "#execution/tool-stubs/steps.js";
import { getRun } from "#internal/workflow/runtime.js";
import { descendantStreamResponse } from "#eve-channel/descendant-stream.js";
import { handleExpiredLegacyAuthorization } from "#execution/legacy-session/authorization.js";
import {
  AGENT_INFO_FORBIDDEN_CODE,
  AGENT_INFO_FORBIDDEN_MESSAGE,
  EVE_CALLBACK_ROUTE_PATTERN,
  EVE_CONNECTION_CALLBACK_ROUTE_PATTERN,
  EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
  EVE_HEALTH_ROUTE_PATH,
  EVE_INFO_ROUTE_PATH,
  EVE_ROUTE_PREFIX,
  EVE_SESSION_CANCEL_ROUTE_PATTERN,
  EVE_SESSION_CLEAR_ROUTE_PATTERN,
  EVE_SESSION_COMPACT_ROUTE_PATTERN,
  EVE_SESSION_END_ROUTE_PATTERN,
  EVE_SESSION_RESET_ROUTE_PATTERN,
  EVE_SESSION_ROUTE_PATH,
  EVE_SESSION_ROUTE_PATTERN,
  EVE_SESSION_STREAM_ROUTE_PATTERN,
  EVE_SESSION_STUBS_ROUTE_PATTERN,
  EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
  createEveSessionStreamRoutePath,
  createEveSubagentStreamRoutePath,
} from "#protocol/routes.js";
import {
  storedTurnPolicy,
  type SessionAuthContext,
  type SessionParent,
  type SessionTraceSeed,
} from "#channel/types.js";
import { internalSession, type Session } from "#channel/session.js";
import { resolveForwardedPrincipal } from "#channel/forwarded-principal.js";
import { handleConnectionCallbackRequest } from "#execution/connections/callback-route.js";
import { handleSessionCallbackRequest } from "#subagents/callback-route.js";
import { createRemoteAgentRouteUrl } from "#subagents/remote-route-url.js";
import {
  handleWorkflowWebhookRequest,
  WORKFLOW_WEBHOOK_ROUTE_PATTERN,
} from "#execution/workflow-webhook-route.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  readAgentInfoRouteResponse,
  readRemoteAgentStreamHeadersResolver,
  readRouteSessionCreator,
} from "#internal/nitro/routes/channel-route-context.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import { parseTraceparent, readAgentDispatchTraceContext } from "#protocol/traceparent.js";
import {
  readForwardedAudienceBaggage,
  readForwardedParentSessionBaggage,
} from "#protocol/baggage.js";
import { agentDelegation } from "#tracing/eve/delegation.js";
import {
  FAIL_CLOSED_FORWARDED_TRACE_ASSERTION,
  formatTraceContentCeiling,
} from "#shared/forwarded-trace-policy.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import {
  localDev,
  routeAuth,
  vercelOidc,
  withAuthChallenges,
  type VercelOidcOptions,
} from "#public/channels/auth.js";
import { isLocalDevAuth, matchesWildcard } from "#channel/auth/definitions.js";
import { defaultEveAudience } from "#eve-channel/audience.js";
import { mergeUploadPolicy } from "#public/channels/upload-policy.js";
import { defineChannel, DELETE, GET, HEAD, PATCH, POST, PUT } from "#public/definitions/channel.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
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
  type ParsedCreateBody,
} from "#eve-channel/request.js";
import { prepareSessionHistory } from "#channel/send-input.js";
import { attachClientContext } from "#internal/client-context.js";
import { deliveryIdForIdempotencyKey } from "#channel/delivery-idempotency.js";
import {
  REMOTE_AGENT_PROTOCOL_MISMATCH,
  REMOTE_AGENT_PROTOCOL_VERSION,
  formatEarlierRemoteChildStreamError,
} from "#protocol/remote-agent-protocol.js";
import type { DeliveryReceipt } from "#protocol/delivery.js";
import {
  deliveryResponse,
  findRemoteAgentBinding,
  healthResponse,
  proxyStreamResponse,
  resolveOnMessage,
  resolveTurnClientContext,
  sessionCommandErrorResponse,
  setEveChannelAuth,
  type RemoteAgentBinding,
} from "#eve-channel/support.js";
import type {
  EveAuthFn,
  EveAuthResult,
  EveChannel,
  EveChannelConfig,
  EveEventContext,
} from "#eve-channel/types.js";

export * from "#eve-channel/types.js";

/** Vercel OIDC verification and eve-channel permissions for matched subjects. */
export interface EveVercelOidcOptions extends Omit<VercelOidcOptions, "subjects"> {
  /** Additional subjects allowed to authenticate; objects may grant `allowToolStubs`. */
  readonly subjects?: readonly (
    | string
    | { readonly subject: string; readonly allowToolStubs?: boolean }
  )[];
}

/** Authenticates with Vercel OIDC and grants eve-channel permissions from matched subject entries. */
export function eveVercelOidc(opts: EveVercelOidcOptions = {}): EveAuthFn {
  const { subjects, ...verification } = opts;
  const authenticate = vercelOidc({
    ...verification,
    subjects: subjects?.map((entry) => (typeof entry === "string" ? entry : entry.subject)),
  });
  return withAuthChallenges(
    async (request) => {
      const caller = await authenticate(request);
      if (!caller) return null;
      const allowed =
        (caller.principalType === "service" || caller.principalType === "runtime") &&
        typeof caller.subject === "string" &&
        subjects?.some(
          (entry) =>
            typeof entry !== "string" &&
            entry.allowToolStubs === true &&
            matchesWildcard(entry.subject, caller.subject!),
        );
      return allowed ? { ...caller, allowToolStubs: true } : caller;
    },
    [{ scheme: "Bearer" }],
  );
}

const log = createLogger("eve.channel");
const AGENT_INFO_PRINCIPALS = new Set(["service", "runtime", "local-dev"]);
const localDevelopmentCaller = localDev();
const jsonErr = (status: number, error: string, extra?: Record<string, unknown>) =>
  Response.json({ ...extra, error, ok: false }, { status });

const createdSessionResponse = (sessionId: string, body: ParsedCreateBody, deliveryId?: string) =>
  Response.json(
    {
      ok: true,
      sessionId,
      ...(deliveryId !== undefined && { deliveryId }),
      ...(body.callback !== undefined && { status: "accepted" }),
      ...(body.protocolVersion !== undefined && { protocolVersion: body.protocolVersion }),
    },
    { headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId }, status: 202 },
  );

/** Defines the eve channel, the agent's default HTTP API under `/eve/v1`. */
export function eveChannel(input: EveChannelConfig): EveChannel {
  const uploadPolicy = mergeUploadPolicy(input.uploadPolicy);
  const localDevConfigured = (Array.isArray(input.auth) ? input.auth : [input.auth]).some(
    isLocalDevAuth,
  );

  const authed =
    (handler: (req: Request, args: RouteHandlerArgs, auth: EveAuthResult) => Promise<Response>) =>
    async (req: Request, args: RouteHandlerArgs) => {
      const auth = await routeAuth(req, input.auth);
      return auth instanceof Response ? auth : await handler(req, args, auth);
    };

  const withSessionId = (
    handler: (
      req: Request,
      args: RouteHandlerArgs,
      auth: EveAuthResult,
      sessionId: string,
    ) => Promise<Response>,
  ) =>
    authed(async (req, args, auth) => {
      const sessionId = requireSessionId(args.params);
      return sessionId instanceof Response ? sessionId : await handler(req, args, auth, sessionId);
    });

  const sessionCommandRoute = <TBody>(
    path: string,
    parseBody: (req: Request) => Promise<TBody | Response>,
    logLabel: string,
    errorMessage: string,
    run: (session: Session, auth: SessionAuthContext, body: TBody) => Promise<DeliveryReceipt>,
  ) =>
    POST(
      path,
      withSessionId(async (req, { attachSession }, authResult, sessionId) => {
        const body = await parseBody(req);
        if (body instanceof Response) return body;
        try {
          return deliveryResponse(
            await run(attachSession(sessionId), sessionAuthFromResult(authResult), body),
          );
        } catch (error) {
          return (
            sessionCommandErrorResponse(error) ??
            jsonErr(500, errorMessage, { errorId: logError(log, logLabel, error, { sessionId }) })
          );
        }
      }),
    );

  const legacyCallbackPath = `${EVE_ROUTE_PREFIX}/connections/:name/callback/:token`;
  const channel = defineChannel<undefined, EveEventContext>({
    cors: input.cors,
    turnPolicy: input.turnPolicy,
    audience: (classifierInput) => {
      const audience = input.audience ?? defaultEveAudience;
      return typeof audience === "function" ? audience(classifierInput) : audience;
    },
    routes: [
      ...[GET, HEAD].map((m) => m(EVE_HEALTH_ROUTE_PATH, async () => healthResponse())),

      GET(
        EVE_INFO_ROUTE_PATH,
        authed(async (req, args, caller) => {
          const allowed =
            caller.allowAgentInfo ??
            (AGENT_INFO_PRINCIPALS.has(caller.principalType) ||
              (localDevConfigured && Boolean(await localDevelopmentCaller(req))));
          if (!allowed) {
            return jsonErr(403, AGENT_INFO_FORBIDDEN_MESSAGE, { code: AGENT_INFO_FORBIDDEN_CODE });
          }
          const respond = readAgentInfoRouteResponse(args);
          return respond
            ? await respond()
            : jsonErr(500, "Agent info route requires internal channel dispatch context.");
        }),
      ),

      ...[GET, POST].flatMap((m) => [
        m(legacyCallbackPath, handleExpiredLegacyAuthorization),
        m(EVE_CONNECTION_CALLBACK_ROUTE_PATTERN, handleConnectionCallbackRequest),
      ]),
      POST(EVE_CALLBACK_ROUTE_PATTERN, handleSessionCallbackRequest),
      ...[GET, POST, PUT, PATCH, DELETE].map((m) =>
        m(WORKFLOW_WEBHOOK_ROUTE_PATTERN, handleWorkflowWebhookRequest),
      ),

      POST(
        EVE_SESSION_ROUTE_PATH,
        authed(async (req, args, authResult) => {
          const auth = sessionAuthFromResult(authResult);
          const payload = await parseOptionalJsonRequest(req);
          if (payload instanceof Response) return payload;
          if (payload.stubs !== undefined && authResult.allowToolStubs !== true) {
            return jsonErr(403, "Tool stubbing is not permitted for this caller.");
          }
          const forwarded = await resolveForwardedPrincipal({
            trustedForwarders: input.trustedForwarders,
            forwarder: auth,
            payload,
          });
          if (forwarded instanceof Response) return forwarded;
          const body = parseCreateBody(payload);
          if (body instanceof Response) return body;

          const baggage = req.headers.get("baggage");
          const forwarderMeta = { forwarder: authResult.principalId };
          const forwardedParent = body.callback
            ? readForwardedParentSessionBaggage(baggage)
            : "absent";
          let parent: SessionParent | undefined;
          if (typeof forwardedParent === "object") {
            if (forwardedParent.callId !== body.callback?.callId) {
              log.warn("ignoring remote parent lineage with a mismatched callback", forwarderMeta);
            } else {
              let accepted = forwarded.accepted;
              if (!accepted && input.trustedForwarders) {
                try {
                  accepted = await input.trustedForwarders(auth, {});
                } catch (error) {
                  return jsonErr(500, "trustedForwarders handler failed.", {
                    errorId: logError(
                      log,
                      "trustedForwarders handler failed",
                      error,
                      forwarderMeta,
                    ),
                  });
                }
              }
              if (accepted) parent = forwardedParent;
              else
                log.warn(
                  "ignoring remote parent lineage from an untrusted forwarder",
                  forwarderMeta,
                );
            }
          } else if (forwardedParent === "malformed") {
            log.warn("ignoring malformed remote parent lineage", forwarderMeta);
          }

          const transportTrace = body.callback
            ? parseTraceparent(req.headers.get("traceparent"))
            : undefined;
          const parsedTrace = body.callback
            ? (readAgentDispatchTraceContext(req.headers.get("tracestate"), transportTrace) ??
              transportTrace)
            : undefined;

          const policyRejection = checkUploadPolicy(body, uploadPolicy);
          if (policyRejection !== null) return policyRejection;
          if (body.operationId !== undefined && forwarded.auth.principalType === "anonymous") {
            return jsonErr(400, "operationId requires an authenticated principal.");
          }
          const operationToken = body.operationId
            ? await deriveOperationContinuationToken({
                auth: forwarded.auth,
                operationId: body.operationId,
              })
            : undefined;
          const initialDeliveryId = operationToken ? `delivery:${operationToken}` : undefined;
          if (operationToken !== undefined) {
            const owner = await args.resolveSession(operationToken);
            if (owner !== undefined)
              return createdSessionResponse(owner.id, body, initialDeliveryId);
          }

          const traceAssertion = transportTrace ? readForwardedAudienceBaggage(baggage) : "absent";
          const acceptsTrace =
            forwarded.accepted && Boolean(transportTrace && (transportTrace.traceFlags & 1) === 1);
          const acceptedTracePolicy = !acceptsTrace
            ? undefined
            : typeof traceAssertion === "object"
              ? traceAssertion
              : traceAssertion === "malformed"
                ? FAIL_CLOSED_FORWARDED_TRACE_ASSERTION
                : undefined;
          const parentTraceContext: SessionTraceSeed | undefined =
            acceptedTracePolicy && parsedTrace
              ? { ...parsedTrace, forwardedTracePolicy: acceptedTracePolicy }
              : parsedTrace;
          if (traceAssertion === "malformed") {
            log.warn(
              "using metadata-only policy for malformed forwarded audience baggage",
              forwarderMeta,
            );
          } else if (typeof traceAssertion === "object") {
            if (acceptedTracePolicy) {
              log.info("accepted forwarded trace policy", {
                audience: traceAssertion.originAudience,
                ceiling: formatTraceContentCeiling(traceAssertion.ceiling),
                ...forwarderMeta,
              });
            } else {
              log.warn(
                "ignoring forwarded trace policy without an accepted sampled principal",
                forwarderMeta,
              );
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
                    parent && body.operationId ? { operationId: body.operationId } : undefined,
                  message: body.message,
                  request: req,
                });
          if (messageResult instanceof Response) return messageResult;
          const createSession = readRouteSessionCreator(args);
          if (createSession === undefined) {
            return jsonErr(500, "Session creation requires internal channel dispatch context.");
          }
          const earlierCallerProtocol =
            body.protocolVersion !== undefined &&
            body.protocolVersion !== REMOTE_AGENT_PROTOCOL_VERSION
              ? body.protocolVersion
              : undefined;
          try {
            const handle = await agentDelegation.receive(
              {
                headers: req.headers,
                delegated: body.callback !== undefined,
                trusted: forwarded.accepted,
                parent,
                callerTrace: parsedTrace,
                parentTraceContext,
              },
              ({ conversationId, parentTraceContext: inheritedTrace }) =>
                createSession({
                  deliveryId: initialDeliveryId,
                  audienceAuth: auth,
                  toolStubs: body.stubs
                    ? { rules: body.stubs, token: crypto.randomUUID() }
                    : undefined,
                  auth: messageResult.auth,
                  capabilities: earlierCallerProtocol
                    ? { requestInput: false }
                    : (body.capabilities ?? { requestInput: true }),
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
                      outputSchema: body.outputSchema,
                    },
                    messageResult.clientContext,
                  ),
                  conversationId,
                  parent,
                  parentTraceContext: inheritedTrace,
                  traceRoot: parent ? { kind: "own" } : undefined,
                  title: messageResult.title,
                }),
            );
            if (operationToken === undefined) rememberCurrentSession(handle.sessionId);
            return createdSessionResponse(
              handle.sessionId,
              body,
              initialDeliveryId ?? handle.deliveryId,
            );
          } catch (error) {
            if (error instanceof InvalidToolStubTargetError) return jsonErr(400, error.message);
            return jsonErr(500, "Failed to create the session.", {
              errorId: logError(log, "session-create request failed", error),
            });
          }
        }),
      ),

      POST(
        EVE_SESSION_ROUTE_PATTERN,
        withSessionId(async (req, { attachSession }, authResult, sessionId) => {
          const payload = await parseOptionalJsonRequest(req);
          if (payload instanceof Response) return payload;
          if (Object.keys(payload).length === 0) {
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
              return jsonErr(500, "Failed to prewarm the session.", {
                errorId: logError(log, "session-prewarm request failed", error, { sessionId }),
              });
            }
          }
          const forwarded = await resolveForwardedPrincipal({
            trustedForwarders: input.trustedForwarders,
            forwarder: sessionAuthFromResult(authResult),
            payload,
          });
          if (forwarded instanceof Response) return forwarded;
          const body = parseSessionMessageBody(payload);
          if (body instanceof Response) return body;
          const policyRejection = checkUploadPolicy(body, uploadPolicy);
          if (policyRejection !== null) return policyRejection;

          const msg =
            body.message !== undefined
              ? await resolveOnMessage({
                  auth: forwarded.auth,
                  clientContext: body.context,
                  config: input,
                  message: body.message,
                  request: req,
                  sessionId,
                  turnPolicy: body.turnPolicy,
                })
              : undefined;
          if (msg instanceof Response) return msg;

          try {
            const session = attachSession(sessionId);
            const options = attachClientContext(
              {
                auth: msg ? msg.auth : forwarded.auth,
                inbox: body.inbox,
                callback: body.callback,
                context: msg?.context,
                history: msg?.history,
                outputSchema: body.outputSchema,
                turnPolicy:
                  msg?.turnPolicy ??
                  (body.turnPolicy === "steer" &&
                  input.turnPolicy !== undefined &&
                  storedTurnPolicy(input.turnPolicy).turnPolicy === "steer"
                    ? input.turnPolicy
                    : body.turnPolicy),
                title: msg?.title,
                ...(body.idempotencyKey !== undefined && {
                  deliveryId: await deliveryIdForIdempotencyKey(body.idempotencyKey),
                  idempotencyKey: body.idempotencyKey,
                }),
              },
              msg ? msg.clientContext : resolveTurnClientContext(undefined, body.context),
            );
            return deliveryResponse(
              body.answers === undefined
                ? await session.send(body.message!, options)
                : await session.respond(body.answers, options),
            );
          } catch (error) {
            return (
              sessionCommandErrorResponse(error) ??
              jsonErr(500, "Failed to send the session message.", {
                errorId: logError(log, "session-message request failed", error, { sessionId }),
              })
            );
          }
        }),
      ),

      sessionCommandRoute(
        EVE_SESSION_CANCEL_ROUTE_PATTERN,
        parseCancelTurnBody,
        "cancel-turn request failed",
        "Failed to cancel the turn.",
        (s, auth, body) => s.cancel({ auth, turnId: body.turnId }),
      ),
      sessionCommandRoute(
        EVE_SESSION_COMPACT_ROUTE_PATTERN,
        parseSessionControlBody,
        "session-compaction request failed",
        "Failed to compact the session.",
        (s, auth) => s.compact({ auth }),
      ),
      sessionCommandRoute(
        EVE_SESSION_CLEAR_ROUTE_PATTERN,
        parseSessionControlBody,
        "session-clear request failed",
        "Failed to clear the session context.",
        (s, auth) => s.clear({ auth }),
      ),
      ...[EVE_SESSION_END_ROUTE_PATTERN, EVE_SESSION_RESET_ROUTE_PATTERN].map((path) =>
        sessionCommandRoute(
          path,
          parseResetBody,
          "session-end request failed",
          "Failed to end the session.",
          (s, auth, body) => s.end({ auth, reason: body.reason }),
        ),
      ),

      GET(
        EVE_SESSION_STUBS_ROUTE_PATTERN,
        authed(async (_req, { params }, authResult) => {
          if (authResult.allowToolStubs !== true) {
            return jsonErr(403, "Tool stubbing is not permitted for this caller.");
          }
          const sessionId = requireSessionId(params);
          if (sessionId instanceof Response) return sessionId;
          try {
            if (!(await getRun(sessionId).exists)) return jsonErr(404, "Session not found.");
            return Response.json(
              {
                error: (await readStubFailure(sessionId)) ?? null,
                matchedRuleIds: await readMatchedStubRules(sessionId),
              },
              { headers: { "cache-control": "no-store" } },
            );
          } catch (error) {
            return jsonErr(500, "Failed to verify tool stubs.", {
              errorId: logError(log, "tool-stub verification request failed", error, { sessionId }),
            });
          }
        }),
      ),

      GET(
        EVE_SESSION_STREAM_ROUTE_PATTERN,
        withSessionId((req, { attachSession }, _auth, sessionId) =>
          createSessionStreamResponse(req, attachSession(sessionId)),
        ),
      ),

      GET(
        EVE_DESCENDANT_STREAM_ROUTE_PATTERN,
        withSessionId((req, args, _auth, sessionId) =>
          descendantStreamResponse({
            request: req,
            root: args.attachSession(sessionId),
            attachSession: args.attachSession,
            resolveHeaders: readRemoteAgentStreamHeadersResolver(args),
          }),
        ),
      ),

      GET(
        EVE_SUBAGENT_STREAM_ROUTE_PATTERN,
        authed(async (req, args) => {
          const { parentSessionId, callId, childSessionId } = args.params;
          if (!parentSessionId || !callId || !childSessionId) {
            return jsonErr(400, "Missing subagent stream coordinates.");
          }
          const startIndex = parseStartIndex(req);
          if (startIndex instanceof Response) return startIndex;
          const resolveHeaders = readRemoteAgentStreamHeadersResolver(args);
          let binding: RemoteAgentBinding | undefined;
          try {
            binding = await findRemoteAgentBinding({
              callId,
              childSessionId,
              childStreamPath: createEveSubagentStreamRoutePath({
                callId,
                childSessionId,
                parentSessionId,
              }),
              parent: internalSession(args.attachSession(parentSessionId)),
            });
          } catch {
            binding = undefined;
          }
          if (!binding) return jsonErr(404, "Subagent stream not found.");
          if (binding.earlierProtocol !== undefined) {
            return jsonErr(
              409,
              formatEarlierRemoteChildStreamError({
                childVersion: binding.earlierProtocol,
                name: binding.name,
              }),
              { code: REMOTE_AGENT_PROTOCOL_MISMATCH },
            );
          }
          if (!resolveHeaders) {
            return jsonErr(
              500,
              "Subagent stream proxy requires internal channel dispatch context.",
            );
          }
          let headers: Record<string, string>;
          try {
            headers = await resolveHeaders(binding);
          } catch {
            return jsonErr(404, "Subagent stream not found.");
          }
          const upstreamUrl = new URL(
            createRemoteAgentRouteUrl(binding.url, createEveSessionStreamRoutePath(childSessionId)),
          );
          if (startIndex !== undefined)
            upstreamUrl.searchParams.set("startIndex", String(startIndex));
          if (parseIncludeTailIndex(req)) upstreamUrl.searchParams.set("includeTailIndex", "1");
          return proxyStreamResponse(
            await fetch(upstreamUrl, {
              cache: "no-store",
              headers,
              redirect: "manual",
              signal: req.signal,
            }),
          );
        }),
      ),
    ],
    events: input.events,
    fetchFile: input.fetchFile,
    uploadPolicy: input.uploadPolicy,
  });
  setEveChannelAuth(channel, input.auth);
  return channel;
}

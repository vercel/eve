import { sessionAuthFromResult } from "#channel/auth/result.js";
import { getChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { parseOptionalJsonRequest, rejectUnknownFields } from "#eve-channel/request.js";
import { getEveChannelAuth } from "#eve-channel/support.js";
import type { EveAuthResult } from "#eve-channel/types.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  readVercelRequestId,
  resolveAcceptedDeploymentId,
  withDevelopmentVercelOidcContext,
} from "#internal/nitro/routes/request-context.js";
import { routeErrorResponse } from "#internal/nitro/routes/route-response.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import { localDev, routeAuth } from "#public/channels/auth.js";
import { checkJsonBounds } from "#shared/json.js";
import {
  InvalidSessionHistoryError,
  type SessionHistoryMessage,
  validateSessionHistory,
} from "#shared/session-history.js";
import { parseToolStubs } from "#tool-stubs/rules.js";
import type { ToolStub } from "#tool-stubs/types.js";
import { InvalidToolStubTargetError } from "#tool-stubs/validate-targets.js";

const log = createLogger("dev.session-create");
const localDevelopmentCaller = localDev();

const MAX_DEV_SESSION_HISTORY_MESSAGES = 500;
const MAX_DEV_SESSION_HISTORY_BYTES = 512 * 1024;
const MAX_DEV_SESSION_HISTORY_NODES = 20_000;
const MAX_DEV_SESSION_HISTORY_DEPTH = 32;

interface ParsedDevSessionBody {
  readonly history: readonly SessionHistoryMessage[];
  readonly stubs?: readonly ToolStub[];
}

export async function handleDevSessionCreateRequest(
  config: NitroArtifactsConfig,
  request: Request,
): Promise<Response> {
  if (config.kind !== "development") {
    return routeErrorResponse(404, "Not found.");
  }

  const localCaller = await localDevelopmentCaller(request);
  if (!localCaller) {
    return routeErrorResponse(
      403,
      "Dev session creation is only available to local development callers.",
    );
  }

  const bundle = await resolveNitroChannelRuntimeBundle(config);
  const eveRoute =
    bundle.channels.find(
      (channel) =>
        channel.method.toUpperCase() === "POST" && channel.urlPath === EVE_SESSION_ROUTE_PATH,
    ) ?? bundle.channels.find((channel) => channel.name === "eve");
  const eveAuth = getEveChannelAuth(eveRoute?.definition);

  let authResult: EveAuthResult | Response;
  if (eveAuth === undefined) {
    authResult = localCaller;
  } else {
    try {
      authResult = await withDevelopmentVercelOidcContext(
        config,
        request,
        async () => await routeAuth(request, eveAuth),
      );
    } catch (error) {
      const errorId = logError(log, "dev session-create auth failed", error);
      return routeErrorResponse(500, "Authentication failed.", { errorId });
    }
  }
  if (authResult instanceof Response) return authResult;
  const auth = sessionAuthFromResult(authResult);

  const payload = await parseOptionalJsonRequest(request);
  if (payload instanceof Response) return payload;
  if (payload.stubs !== undefined && authResult.allowToolStubs !== true) {
    return routeErrorResponse(403, "Tool stubbing is not permitted for this caller.");
  }

  const body = parseDevSessionBody(payload);
  if (body instanceof Response) return body;

  const adapter = eveRoute?.adapter ?? { kind: "channel" };
  const channelName = eveRoute?.name ?? "eve";
  const channelKind =
    (eveRoute === undefined ? undefined : getChannelInstrumentationKind(eveRoute.definition)) ??
    adapter.kind;
  const requestId = readVercelRequestId(request.headers);
  const delivery = createChannelDeliveryMetadata({
    acceptedDeploymentId: await resolveAcceptedDeploymentId(config),
    channelKind,
    channelName,
    requestId,
  });

  try {
    const handle = await bundle.runtime.createSession({
      adapter,
      audienceAuth: auth,
      auth,
      capabilities: { requestInput: true },
      channelName,
      delivery,
      input: { history: body.history },
      requestId,
      ...(body.stubs !== undefined && {
        toolStubs: { rules: body.stubs, token: crypto.randomUUID() },
      }),
    });

    return Response.json(
      { ok: true, sessionId: handle.sessionId },
      {
        headers: {
          "cache-control": "no-store",
          [EVE_SESSION_ID_HEADER]: handle.sessionId,
        },
        status: 202,
      },
    );
  } catch (error) {
    if (error instanceof InvalidToolStubTargetError) {
      return routeErrorResponse(400, error.message);
    }
    const errorId = logError(log, "dev session-create request failed", error);
    return routeErrorResponse(500, "Failed to create the session.", { errorId });
  }
}

function parseDevSessionBody(payload: Record<string, unknown>): ParsedDevSessionBody | Response {
  const unknown = rejectUnknownFields(payload, ["history", "stubs"]);
  if (unknown !== undefined) return unknown;

  if (!Array.isArray(payload.history)) {
    return routeErrorResponse(400, "history must be an array of messages.");
  }
  if (payload.history.length > MAX_DEV_SESSION_HISTORY_MESSAGES) {
    return routeErrorResponse(
      400,
      `history exceeds the maximum of ${String(MAX_DEV_SESSION_HISTORY_MESSAGES)} messages.`,
    );
  }
  const violation = checkJsonBounds(payload.history, {
    maxBytes: MAX_DEV_SESSION_HISTORY_BYTES,
    maxDepth: MAX_DEV_SESSION_HISTORY_DEPTH,
    maxNodes: MAX_DEV_SESSION_HISTORY_NODES,
  });
  if (violation === "prototype") {
    return routeErrorResponse(400, "history cannot contain prototype keys.");
  }
  if (violation === "complexity") {
    return routeErrorResponse(400, "history exceeds the nesting or complexity limit.");
  }
  if (violation === "size") {
    return routeErrorResponse(
      400,
      `history exceeds the maximum size of ${String(MAX_DEV_SESSION_HISTORY_BYTES / 1024)} KiB.`,
    );
  }

  let history: readonly SessionHistoryMessage[];
  try {
    history = validateSessionHistory(payload.history)!;
  } catch (error) {
    if (!(error instanceof InvalidSessionHistoryError)) throw error;
    return routeErrorResponse(400, error.message);
  }
  if (Buffer.byteLength(JSON.stringify(history), "utf8") > MAX_DEV_SESSION_HISTORY_BYTES) {
    return routeErrorResponse(
      400,
      `history exceeds the maximum size of ${String(MAX_DEV_SESSION_HISTORY_BYTES / 1024)} KiB.`,
    );
  }

  let stubs: readonly ToolStub[] | undefined;
  if (payload.stubs !== undefined) {
    try {
      stubs = parseToolStubs(payload.stubs);
    } catch (error) {
      return routeErrorResponse(
        400,
        error instanceof Error ? error.message : "Invalid tool stubs.",
      );
    }
  }

  return { history, stubs };
}

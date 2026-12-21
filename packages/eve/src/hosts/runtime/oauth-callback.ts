import { buildAuthorizationCallbackPage } from "#connections/runtime/authorization-callback-page.js";
import { isSignInCallbackToken } from "#execution/callback-hook-tokens.js";
import { logicalSessionInboxToken } from "#shared/session-inbox-address.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";
import { PayloadTooLargeError, readLimitedText } from "./http-security.js";
import type { RuntimeBackend } from "./internal.js";

const MAX_CALLBACK_BODY_BYTES = 64 * 1024;
const SESSION_TOKEN_PREFIX = "eve:session:";
const SESSION_TOKEN_SUFFIX = ":inbox";

export interface OAuthCallbackRouteParams {
  readonly attemptId: string;
  readonly name: string;
  readonly token: string;
}

export function extractSessionIdFromAuthHookToken(token: string): string | undefined {
  if (!isSignInCallbackToken(token)) return undefined;
  const logical = logicalSessionInboxToken(token);
  if (
    logical === undefined ||
    !logical.startsWith(SESSION_TOKEN_PREFIX) ||
    !logical.endsWith(SESSION_TOKEN_SUFFIX)
  ) {
    return undefined;
  }
  const sessionId = logical.slice(SESSION_TOKEN_PREFIX.length, -SESSION_TOKEN_SUFFIX.length);
  return sessionId.length > 0 ? sessionId : undefined;
}

async function projectAuthorizationCallback(
  request: Request,
): Promise<
  | { readonly ok: true; readonly callback: AuthorizationCallback }
  | { readonly ok: false; readonly response: Response }
> {
  const params: Record<string, string> = {};
  for (const [key, value] of new URL(request.url, "http://localhost").searchParams) {
    params[key] = value;
  }

  let body: string | undefined;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await readLimitedText(request, MAX_CALLBACK_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return {
          ok: false,
          response: Response.json(
            { error: "Callback request body exceeds size limit.", ok: false },
            { headers: { "cache-control": "no-store" }, status: 413 },
          ),
        };
      }
      body = undefined;
    }
    const contentType = request.headers.get("content-type") ?? "";
    if (body && contentType.includes("application/x-www-form-urlencoded")) {
      for (const [key, value] of new URLSearchParams(body)) {
        params[key] = value;
      }
    }
  }

  return {
    callback: body !== undefined ? { body, method, params } : { method, params },
    ok: true,
  };
}

export async function handleRuntimeOAuthCallback(
  request: Request,
  routeParams: OAuthCallbackRouteParams,
  backend: RuntimeBackend,
  ctx?: { readonly waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  const { attemptId, name, token } = routeParams;
  if (!name || !attemptId || !token) {
    return Response.json(
      { error: "Invalid authorization callback route.", ok: false },
      { headers: { "cache-control": "no-store" }, status: 400 },
    );
  }

  const sessionId = extractSessionIdFromAuthHookToken(token);
  if (
    sessionId === undefined ||
    backend.hasPendingSignIn === undefined ||
    backend.deliverAuthorizationCallback === undefined
  ) {
    return Response.json(
      { error: "Connection callback not pending.", ok: false },
      { headers: { "cache-control": "no-store" }, status: 404 },
    );
  }

  const rootSessionId = sessionId.includes("::sub::")
    ? sessionId.slice(0, sessionId.indexOf("::sub::"))
    : sessionId;
  const pending =
    (await backend.hasPendingSignIn(sessionId, name, attemptId)) ||
    (rootSessionId !== sessionId &&
      (await backend.hasPendingSignIn(rootSessionId, name, attemptId)));
  if (!pending) {
    return Response.json(
      { error: "Connection callback not pending.", ok: false },
      { headers: { "cache-control": "no-store" }, status: 404 },
    );
  }

  const projected = await projectAuthorizationCallback(request);
  if (!projected.ok) return projected.response;

  await backend.deliverAuthorizationCallback(
    rootSessionId,
    {
      attemptId,
      callback: projected.callback,
      connectionName: name,
    },
    ctx,
  );

  return buildAuthorizationCallbackPage(
    projected.callback.params.error === undefined ? "received" : "failed",
  );
}

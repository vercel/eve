import {
  isSignInCallbackToken,
  parseDirectSessionSignInHookToken,
} from "#execution/callback-hook-tokens.js";
import {
  readSignInCallbackSecret,
  revokeSignInCallbackSecret,
} from "#execution/connections/sign-in-secret.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import {
  constantTimeEqual,
  PayloadTooLargeError,
  readLimitedText,
} from "#hosts/runtime/http-security.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-callbacks.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

import type { RouteContext } from "#definitions/authoring/channel.js";
import { buildAuthorizationCallbackPage } from "#connections/runtime/authorization-callback-page.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";

const MAX_CALLBACK_BODY_BYTES = 64 * 1024;

export async function handleConnectionCallbackRequest(
  request: Request,
  ctx: RouteContext,
): Promise<Response> {
  const name = ctx.params.name;
  const attemptId = ctx.params.attemptId;
  const token = ctx.params.token;
  if (typeof name !== "string" || name.length === 0) {
    return Response.json({ error: "Missing connection name.", ok: false }, { status: 400 });
  }
  if (typeof token !== "string" || token.length === 0) {
    return Response.json({ error: "Missing callback token.", ok: false }, { status: 400 });
  }
  if (typeof attemptId !== "string" || attemptId.length === 0) {
    return Response.json(
      { error: "Missing authorization attempt ID.", ok: false },
      { status: 400 },
    );
  }

  if (!isSignInCallbackToken(token)) return callbackNotPending();

  let targetToken = token;
  const direct = parseDirectSessionSignInHookToken(token);
  if (direct !== undefined) {
    const binding = await readSignInCallbackSecret(direct.sessionId, direct.secret);
    if (
      binding === undefined ||
      !(await constantTimeEqual(binding.attemptId, attemptId)) ||
      binding.connectionName !== name
    ) {
      return callbackNotPending();
    }
    targetToken = sessionInboxHookToken(sessionCommandHookToken(direct.sessionId));
  }

  const projected = await projectAuthorizationCallback(request);
  if (!projected.ok) return projected.response;
  const { callback } = projected;

  const payload: AuthorizationCallbackPayload = {
    kind: "authorization-callback",
    payloads: [
      {
        authorizationCallback: {
          attemptId,
          callback,
          connectionName: name,
          source: "external",
        },
      },
    ],
  };
  try {
    if (!(await deliverToHostedHook(targetToken, payload))) {
      await workflowCallbacks.resumeRunnableHook(targetToken, payload);
    }
  } catch {
    return callbackNotPending();
  }
  if (direct !== undefined) {
    await revokeSignInCallbackSecret(direct.sessionId, direct.secret);
  }

  return buildAuthorizationCallbackPage(
    callback.params.error === undefined ? "received" : "failed",
  );
}

function callbackNotPending(): Response {
  return Response.json({ error: "Connection callback not pending.", ok: false }, { status: 404 });
}

async function projectAuthorizationCallback(
  request: Request,
): Promise<
  | { readonly ok: true; readonly callback: AuthorizationCallback }
  | { readonly ok: false; readonly response: Response }
> {
  const params: Record<string, string> = {};
  for (const [key, value] of new URL(request.url).searchParams) {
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
    callback: body !== undefined ? { params, method, body } : { params, method },
    ok: true,
  };
}

import { declaredAuthChallenges, readOAuthResourceOptions } from "#channel/auth/definitions.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import {
  agentCardResponse,
  buildAgentCard,
  type A2aAgentCardOptions,
  type CardSecurity,
} from "#internal/a2a/agent-card.js";
import { A2aTaskExecution } from "#internal/a2a/execution.js";
import { a2aRequestBodyMaxBytes, handleA2aJsonRpc } from "#internal/a2a/json-rpc.js";
import type { A2aFailure } from "#internal/a2a/task-projection.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  clientUrl,
  validateHttpEndpointRequest,
  validateHttpMetadataRequest,
} from "#internal/http/request-guards.js";
import { readRouteSessionCreator } from "#internal/nitro/routes/channel-route-context.js";
import { routeAuth, type AuthFn } from "#public/channels/auth.js";
import {
  mergeUploadPolicy,
  type UploadPolicy,
  type UploadPolicyInput,
} from "#public/channels/upload-policy.js";
import { defineChannel, GET, OPTIONS, POST, type Channel } from "#public/definitions/channel.js";

export type { A2aAgentCardOptions, A2aAgentSkill } from "#internal/a2a/agent-card.js";
export type { A2aFailure } from "#internal/a2a/task-projection.js";

/** Options for {@link a2aChannel}. */
export interface A2aChannelConfig {
  /** Route-auth policy. Use `none()` for explicit public access. */
  readonly auth: AuthFn<Request> | readonly AuthFn<Request>[];
  /** JSON-RPC endpoint path. @default "/eve/v1/a2a" */
  readonly route?: string;
  /** Public origin advertised in the Agent Card when the request's origin differs. */
  readonly publicOrigin?: string;
  /** Agent Card fields to set or override. */
  readonly card?: A2aAgentCardOptions;
  /** Longest a blocking `SendMessage` waits before returning the working task. @default 25_000 */
  readonly maxBlockingMs?: number;
  /** Inbound file parts policy. @default 25 MB, any media type */
  readonly uploadPolicy?: UploadPolicyInput;
  /** Whether a working task's status names the tool it is running. @default true */
  readonly toolActivity?: boolean;
  /** Formats the caller-facing text for a failed task's status. */
  readonly failureText?: (failure: A2aFailure) => string;
  /** Plain HTTP acceptance policy (`"loopback"`, `"forwarded-https"`, or `"allow"`). @default "loopback" */
  readonly plainHttp?: "loopback" | "forwarded-https" | "allow";
}

/** The channel {@link a2aChannel} returns, which serves the agent over the A2A protocol. */
export type A2aChannel = Channel;

/** Well-known discovery path (RFC 8615) for an A2A Agent Card. */
export const A2A_AGENT_CARD_PATH = "/.well-known/agent-card.json";

const CARD_CORS = {
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-origin": "*",
};

/** Publishes this agent as an A2A server with an Agent Card and JSON-RPC endpoint. */
export function a2aChannel(input: A2aChannelConfig): A2aChannel {
  if (input?.auth === undefined) {
    throw new Error("a2aChannel requires auth. Use none() for explicit public access.");
  }
  const path = input.route ?? "/eve/v1/a2a";
  if (!path.startsWith("/") || path === A2A_AGENT_CARD_PATH) {
    throw new Error(`a2aChannel route must be an absolute path other than ${A2A_AGENT_CARD_PATH}.`);
  }
  const maxBlockingMs = input.maxBlockingMs ?? 25_000;
  if (!Number.isFinite(maxBlockingMs) || maxBlockingMs <= 0) {
    throw new Error("a2aChannel maxBlockingMs must be a positive number of milliseconds.");
  }
  const publicOrigin =
    input.publicOrigin === undefined ? undefined : parsePublicOrigin(input.publicOrigin);
  const uploadPolicy = mergeUploadPolicy(input.uploadPolicy);
  const maxBodyBytes = a2aRequestBodyMaxBytes(
    uploadPolicy === "disabled" ? 0 : uploadPolicy.maxBytes,
  );
  const security: CardSecurity = {
    challenges: declaredAuthChallenges(input.auth),
    oauth: readOAuthResourceOptions(input.auth),
  };

  const card = async (request: Request, args: RouteHandlerArgs) => {
    const failure = validateHttpMetadataRequest(request, "A2A", input.plainHttp);
    if (failure !== undefined) return failure;
    const body = buildAgentCard({
      described: await args.describe(),
      endpointUrl: new URL(
        path,
        publicOrigin ?? clientUrl(request, input.plainHttp).origin,
      ).toString(),
      eveVersion: resolveInstalledPackageInfo().version,
      fileInputModes: fileInputModes(uploadPolicy),
      options: input.card,
      security,
    });
    return await agentCardResponse(request, body, {
      ...CARD_CORS,
      "access-control-expose-headers": "ETag, Last-Modified",
      "cache-control": "public, max-age=300",
    });
  };

  const rpc = async (request: Request, args: RouteHandlerArgs) => {
    const failure = validateHttpEndpointRequest(request, "A2A", input.plainHttp);
    if (failure !== undefined) return failure;
    const auth = await routeAuth(request, input.auth);
    if (auth instanceof Response) return auth;
    const createSession = readRouteSessionCreator(args);
    if (createSession === undefined) {
      return Response.json({ error: "A2A requires agent route context." }, { status: 500 });
    }
    const execution = new A2aTaskExecution({
      createSession,
      attachSession: args.attachSession,
      maxBlockingMs,
      resolveSession: args.resolveSession,
      toolActivity: input.toolActivity ?? true,
      ...(input.failureText !== undefined && { failureText: input.failureText }),
      uploadPolicy,
    });
    return await handleA2aJsonRpc(request, sessionAuthFromResult(auth), execution, maxBodyBytes);
  };

  return defineChannel({
    routes: [
      GET(A2A_AGENT_CARD_PATH, card),
      OPTIONS(A2A_AGENT_CARD_PATH, async (request) => {
        const failure = validateHttpMetadataRequest(request, "A2A", input.plainHttp);
        return failure ?? new Response(null, { headers: CARD_CORS, status: 204 });
      }),
      POST(path, rpc),
    ],
    uploadPolicy: input.uploadPolicy,
  });
}

function parsePublicOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`a2aChannel publicOrigin must be an absolute URL. Received: ${origin}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`a2aChannel publicOrigin must be an http(s) origin. Received: ${origin}`);
  }
  if (
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(
      `a2aChannel publicOrigin must be an origin with no path, query, or credentials; set route for the path. Received: ${origin}`,
    );
  }
  return parsed.origin;
}

function fileInputModes(policy: UploadPolicy): readonly string[] {
  if (policy === "disabled" || policy.maxBytes === 0) return [];
  return policy.allowedMediaTypes === "*" ? ["*/*"] : policy.allowedMediaTypes;
}

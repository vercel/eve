import {
  escapeAuthChallengeParameter,
  readOAuthResourceOptions,
} from "#channel/auth/definitions.js";
import { interactionJsonSchema } from "#protocol/interaction-json.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import { parseJsonObject } from "#shared/json.js";
import { z } from "#compiled/zod/index.js";
import {
  defineChannel,
  DELETE,
  GET,
  HEAD,
  OPTIONS,
  POST,
  type Channel,
} from "#public/definitions/channel.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type {
  AgentInvocation,
  AgentInvocationMutationResult,
} from "#internal/invocation/agent-invocation.js";
import { WorkflowAgentInvocationExecution } from "#internal/invocation/workflow-execution.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  createPublishedTools,
  MCP_TOOL_SESSIONS_EXTENSION,
} from "#internal/mcp/published-tools.js";
import {
  resolveMcpRequestPrincipals,
  type McpRequestPrincipals,
} from "#internal/mcp/forwarded-principal-header.js";
import type { TrustedForwarders } from "#channel/forwarded-principal.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createMcpSkillsFeature } from "#internal/mcp/skills.js";
import {
  clientUrl,
  type PlainHttpPolicy,
  validateHttpEndpointRequest,
  validateHttpMetadataRequest,
} from "#internal/http/request-guards.js";
import {
  createMcpStreamableHttpServer,
  defineMcpTool,
  McpToolOperationError,
  type McpCallToolResult,
  type McpServerFeature,
  type McpServerTool,
} from "#internal/mcp/streamable-http-server.js";
import {
  createMcpProtectedResourceMetadata,
  createMcpResourceChallenge,
} from "#internal/mcp/protected-resource.js";
import { answerSchema } from "#shared/input.js";
import { routeAuth, type AuthFn, type OAuthResourceOptions } from "#public/channels/auth.js";
import {
  readAgentInfoRouteResponse,
  readRouteChannelName,
  readRouteSessionCreator,
  readSkillFileSource,
} from "#internal/nitro/routes/channel-route-context.js";

/** Options for {@link mcpChannel}. */
export interface McpChannelConfig {
  /** Existing eve route-auth policy. Use `none()` for explicit public access. */
  readonly auth: AuthFn<Request> | readonly AuthFn<Request>[];
  /** Override the default MCP route path (`/eve/v1/mcp`). */
  readonly route?: string;
  /** Serve the `agent_*` durable invocation tools. @default true */
  readonly agent?: boolean;
  /** Also publish the agent's invocable tools and `dev.eve/tool-sessions` extension. @default false */
  readonly tools?: boolean;
  /** Forwarders trusted to run published tools as a caller named in `eve-forwarded-principal`. */
  readonly trustedForwarders?: TrustedForwarders;
  /** Also serve the agent's skills as SEP-2640 skills under `skill://`. @default false */
  readonly skills?: boolean;
  /** Plain HTTP acceptance policy (`"loopback"`, `"forwarded-https"`, or `"allow"`). @default "loopback" */
  readonly plainHttp?: "loopback" | "forwarded-https" | "allow";
}

/** Public MCP channel publishing this agent's `agent_*` tools and, optionally, its tools and skills. */
export type McpChannel = Channel;

/** Publishes this agent as a stateless Streamable HTTP MCP server (`agent/channels/mcp.ts`). */
export function mcpChannel(input: McpChannelConfig): McpChannel {
  if (input?.auth === undefined) {
    throw new Error("mcpChannel requires auth. Use none() for explicit public access.");
  }
  const publish = {
    agent: input.agent ?? true,
    skills: input.skills ?? false,
    tools: input.tools ?? false,
  };
  if (!publish.agent && !publish.tools && !publish.skills) {
    throw new Error(
      "mcpChannel publishes nothing with agent, tools, and skills all false. Enable one.",
    );
  }
  const path = input.route ?? "/eve/v1/mcp";
  const oauth = readOAuthResourceOptions(input.auth);
  const handle = async (request: Request, args: RouteHandlerArgs) => {
    const failure = validateHttpEndpointRequest(request, "MCP", input.plainHttp);
    if (failure !== undefined) return failure;
    const auth = await routeAuth(request, input.auth);
    if (auth instanceof Response) {
      return oauth === undefined
        ? auth
        : addResourceChallenge(auth, request, oauth, input.plainHttp);
    }
    const sessionAuth = sessionAuthFromResult(auth);
    const principals = await resolveMcpRequestPrincipals(
      request,
      sessionAuth,
      input.trustedForwarders,
    );
    if (principals instanceof Response) return principals;
    return await handleMcpRequest(request, args, sessionAuth, principals, publish);
  };
  const routes = [GET(path, handle), POST(path, handle), DELETE(path, handle)];
  if (oauth !== undefined) {
    const metadataPath = protectedResourceMetadataPath(oauth, path);
    const meta = (method: "GET" | "HEAD" | "OPTIONS") => async (req: Request) =>
      metadataResponse(req, oauth, path, method, input.plainHttp);
    routes.unshift(
      GET(metadataPath, meta("GET")),
      HEAD(metadataPath, meta("HEAD")),
      OPTIONS(metadataPath, meta("OPTIONS")),
    );
  }
  return defineChannel({ routes });
}

function protectedResourceMetadataPath(
  options: OAuthResourceOptions,
  resourcePath: string,
): string {
  if (options.metadataPath !== undefined) return options.metadataPath;
  const path = options.resource === undefined ? resourcePath : new URL(options.resource).pathname;
  return path === "/"
    ? "/.well-known/oauth-protected-resource"
    : `/.well-known/oauth-protected-resource${path}`;
}

function metadataResponse(
  request: Request,
  options: OAuthResourceOptions,
  resourcePath: string,
  method: "GET" | "HEAD" | "OPTIONS",
  plainHttp: PlainHttpPolicy | undefined,
): Response {
  const failure = validateHttpMetadataRequest(request, "MCP", plainHttp);
  if (failure !== undefined) return failure;
  const headers = new Headers({
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  if (method === "OPTIONS") {
    headers.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
    const requested = request.headers.get("access-control-request-headers");
    if (requested !== null) {
      headers.set("access-control-allow-headers", requested);
      headers.set("vary", "Access-Control-Request-Headers");
    }
    return new Response(null, { headers, status: 204 });
  }
  const resource =
    options.resource ?? new URL(resourcePath, clientUrl(request, plainHttp).origin).toString();
  const response = Response.json(
    createMcpProtectedResourceMetadata({
      authorizationServers:
        options.issuer !== undefined ? [options.issuer] : options.authorizationServers,
      resource,
      scopesSupported: options.scopes,
    }),
    { headers },
  );
  return method === "HEAD"
    ? new Response(null, { headers: response.headers, status: response.status })
    : response;
}

function addResourceChallenge(
  response: Response,
  request: Request,
  options: OAuthResourceOptions,
  plainHttp: PlainHttpPolicy | undefined,
): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const metadataUrl = new URL(
    protectedResourceMetadataPath(options, new URL(request.url).pathname),
    options.resource ?? clientUrl(request, plainHttp).origin,
  ).toString();
  const headers = new Headers(response.headers);
  const challenges = parseAuthChallenges(headers.get("www-authenticate"));
  const isBearer = (c: { readonly scheme: string }) => c.scheme.toLowerCase() === "bearer";
  const selected =
    response.status === 401
      ? (challenges.find((c) => isBearer(c) && hasAuthParameter(c.value, "error")) ??
        challenges.find(isBearer))
      : challenges.find(
          (c) => isBearer(c) && hasAuthParameter(c.value, "error", "insufficient_scope"),
        );
  if (response.status === 403 && !selected) return response;
  const append = (str: string, name: string, val: string) =>
    `${str}${str.trim().toLowerCase() === "bearer" ? " " : ", "}${name}="${escapeAuthChallengeParameter(val)}"`;
  let replacement = selected
    ? hasAuthParameter(selected.value, "resource_metadata")
      ? selected.value
      : append(selected.value, "resource_metadata", metadataUrl)
    : createMcpResourceChallenge(metadataUrl, options.scopes);
  if (
    selected &&
    response.status === 401 &&
    options.scopes?.length &&
    !hasAuthParameter(replacement, "scope")
  ) {
    replacement = append(replacement, "scope", options.scopes.join(" "));
  }
  const out = challenges.flatMap((c) =>
    !isBearer(c) ? [c.value] : c === selected ? [replacement] : [],
  );
  if (!selected) out.push(replacement);
  headers.set("www-authenticate", out.join(", "));
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function hasAuthParameter(challenge: string, name: string, value?: string): boolean {
  const esc = (s: string) => s.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const n = esc(name);
  if (value === undefined) return new RegExp(`(?:^|[\\s,])${n}\\s*=`, "i").test(challenge);
  const v = esc(value);
  return new RegExp(`(?:^|[\\s,])${n}\\s*=\\s*(?:"${v}"|${v})(?=$|[\\s,])`, "i").test(challenge);
}

function parseAuthChallenges(
  header: string | null,
): readonly { readonly scheme: string; value: string }[] {
  if (header === null) return [];
  const parts: string[] = [];
  let escaped = false;
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= header.length; i++) {
    const ch = header[i];
    if (i === header.length || (ch === "," && !quoted && !escaped)) {
      const part = header.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    } else if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === '"') quoted = !quoted;
  }
  const challenges: { readonly scheme: string; value: string }[] = [];
  for (const part of parts) {
    const scheme = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:\s+|$)/.exec(part)?.[1];
    if (scheme !== undefined && !part.slice(scheme.length).trimStart().startsWith("=")) {
      challenges.push({ scheme, value: part });
    } else if (challenges.length > 0) {
      challenges[challenges.length - 1]!.value += `, ${part}`;
    }
  }
  return challenges;
}

async function handleMcpRequest(
  request: Request,
  args: RouteHandlerArgs,
  auth: SessionAuthContext,
  principals: McpRequestPrincipals,
  publish: { readonly agent: boolean; readonly skills: boolean; readonly tools: boolean },
): Promise<Response> {
  const createSession = readRouteSessionCreator(args);
  const channelName = readRouteChannelName(args);
  const respondWithAgentInfo = readAgentInfoRouteResponse(args);
  if (!channelName || !createSession || !respondWithAgentInfo) {
    return Response.json({ error: "MCP requires agent route context." }, { status: 500 });
  }
  const agentInfoResponse = await respondWithAgentInfo();
  if (!agentInfoResponse.ok) return agentInfoResponse;
  const agentInfo = (await agentInfoResponse.json()) as {
    readonly agent?: { readonly description?: unknown; readonly name?: unknown };
  };
  if (typeof agentInfo.agent?.name !== "string") {
    return Response.json({ error: "MCP requires compiled agent metadata." }, { status: 500 });
  }
  const execution = new WorkflowAgentInvocationExecution({ createSession, from: args.from });
  const agentTools = publish.agent
    ? createInvocationTools(
        execution,
        typeof agentInfo.agent.description === "string" ? agentInfo.agent.description : undefined,
        auth.authenticator === "none" && auth.principalType === "anonymous",
      )
    : [];
  const described = publish.tools || publish.skills ? await args.describe() : undefined;
  const publishedTools =
    publish.tools && described !== undefined
      ? createPublishedTools({
          invokeTool: args.invokeTool,
          principals,
          reserved: new Set(agentTools.map((tool) => tool.name)),
          tools: described.tools,
        })
      : [];
  const features: McpServerFeature[] = [];
  if (publish.tools) {
    features.push({
      capabilities: { extensions: { [MCP_TOOL_SESSIONS_EXTENSION]: {} } },
      register() {},
    });
  }
  if (publish.skills && described !== undefined) {
    const files = readSkillFileSource(args);
    if (files === undefined) {
      return Response.json({ error: "MCP requires agent route context." }, { status: 500 });
    }
    features.push(createMcpSkillsFeature({ files, skills: described.skills }));
  }
  return await createMcpStreamableHttpServer({
    authenticate: async () => auth,
    features,
    instructions: publish.agent ? MCP_SERVER_INSTRUCTIONS : undefined,
    name: agentInfo.agent.name,
    tools: publish.agent || publish.tools ? [...agentTools, ...publishedTools] : undefined,
    version: resolveInstalledPackageInfo().version,
  })(request);
}

const MCP_SERVER_INSTRUCTIONS =
  "Each invocation is one durable agent task. Call agent_start once per task and keep the returned invocationId. " +
  "Poll agent_get, waiting at least pollAfterMs between calls, until status is completed, failed, or cancelled. " +
  "If status is input_required, answer all non-sign-in interactions in one agent_update by interactionId; repeating accepted answers is safe. " +
  "For sign-in interactions, follow signIn instructions outside agent_update and keep polling. " +
  "isError on a tool result means your call was rejected; a failed status means the task failed. " +
  "agent_start is not idempotent and a lost response leaves no invocationId, so ask the user before starting again. " +
  "Work continues after your connection drops; agent_cancel stops it, then poll until any terminal status.";

const MAX_ID_CHARS = 256;
const INVOCATION_NOT_FOUND =
  "Invocation not found. It may have expired or belong to another caller.";

const utf8Bounded = (maxBytes: number) => {
  const encoder = new TextEncoder();
  return z.string().refine((value) => encoder.encode(value).byteLength <= maxBytes, {
    message: `must be at most ${String(maxBytes)} bytes when UTF-8 encoded`,
  });
};

const INVOCATION_ID_SCHEMA = z.strictObject({ invocationId: z.string().min(1).max(MAX_ID_CHARS) });
const AGENT_INVOCATION_BASE = z.strictObject({
  sessionEnded: z.boolean(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
  invocationId: z.string(),
});
const AGENT_INVOCATION_OUTPUT_SCHEMA = z.discriminatedUnion("status", [
  AGENT_INVOCATION_BASE.extend({
    pollAfterMs: z.number().int().nonnegative(),
    result: z.json().optional(),
    status: z.literal("working"),
    statusMessage: z.string().optional(),
  }),
  AGENT_INVOCATION_BASE.extend({
    interactions: z.record(z.string(), interactionJsonSchema),
    pollAfterMs: z.number().int().nonnegative().optional(),
    result: z.json().optional(),
    status: z.literal("input_required"),
  }),
  AGENT_INVOCATION_BASE.extend({ result: z.json().optional(), status: z.literal("completed") }),
  AGENT_INVOCATION_BASE.extend({
    error: z.strictObject({
      code: z.number().int(),
      data: z.json().optional(),
      message: z.string(),
    }),
    status: z.literal("failed"),
  }),
  AGENT_INVOCATION_BASE.extend({ status: z.literal("cancelled") }),
]);

function createInvocationTools(
  execution: WorkflowAgentInvocationExecution,
  agentDescription: string | undefined,
  publicAccess: boolean,
): readonly McpServerTool[] {
  const publicHint = publicAccess
    ? " On this public channel, the invocation ID is a bearer capability until workflow retention expires."
    : "";
  const startDesc =
    "Starts durable work and returns an invocation handle immediately. Call once per task; keep invocationId and poll agent_get. " +
    `Not idempotent: if the response is lost, ask the user before starting again rather than retrying.${publicHint}`;

  const tool = <TInput extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: TInput,
    annotations: {
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
      readOnlyHint: boolean;
    },
    run: (body: z.output<TInput>, auth: SessionAuthContext | null) => Promise<AgentInvocation>,
  ) =>
    defineMcpTool({
      definition: {
        annotations,
        description,
        inputSchema,
        name,
        outputSchema: AGENT_INVOCATION_OUTPUT_SCHEMA,
      },
      call: async (body, { auth }): Promise<McpCallToolResult> => {
        const inv = await run(body as z.output<TInput>, auth);
        const structuredContent = parseJsonObject({
          ...inv,
          status: inv.status === "awaiting-input" ? "input_required" : inv.status,
        });
        return {
          content: [{ text: JSON.stringify(structuredContent), type: "text" }],
          structuredContent,
        };
      },
    });

  const requireInv = (inv: AgentInvocation | undefined): AgentInvocation => {
    if (inv === undefined) throw new McpToolOperationError("not_found", INVOCATION_NOT_FOUND);
    return inv;
  };
  const requireMut = (res: AgentInvocationMutationResult): AgentInvocation => {
    if (res.type === "success") return res.invocation;
    if (res.type === "conflict") {
      throw new McpToolOperationError(
        "conflict",
        `${res.message} Call agent_get to read the current state before answering again.`,
      );
    }
    throw new McpToolOperationError("not_found", INVOCATION_NOT_FOUND);
  };

  return [
    tool(
      "agent_start",
      agentDescription === undefined ? startDesc : `${agentDescription} ${startDesc}`,
      z.strictObject({ message: utf8Bounded(64 * 1_024).min(1) }),
      { destructiveHint: true, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
      (body, auth) => execution.create({ auth, message: body.message }),
    ),
    tool(
      "agent_get",
      "Reads complete durable invocation state. Wait at least pollAfterMs between calls. While working, statusMessage, when present, describes the current activity. " +
        "Terminal statuses are completed, failed, and cancelled. input_required includes questions, approvals, and sign-ins. " +
        `Answer questions and approvals with agent_update; follow sign-in instructions and poll for sign-ins.${publicHint}`,
      INVOCATION_ID_SCHEMA,
      { destructiveHint: false, idempotentHint: true, openWorldHint: false, readOnlyHint: true },
      async (body, auth) =>
        requireInv(await execution.read({ auth, invocationId: body.invocationId })),
    ),
    tool(
      "agent_update",
      "Answers the pending input batch on an input_required invocation. Include one response per entry in interactions, naming it by its key as interactionId, in a single call; partial batches are rejected. " +
        "Returns the current invocation state; repeating the same accepted answers is safe.",
      z.strictObject({
        invocationId: z.string().min(1).max(MAX_ID_CHARS),
        responses: z
          .array(
            answerSchema.safeExtend({
              optionId: z.string().max(MAX_ID_CHARS).optional(),
              interactionId: z.string().min(1).max(MAX_ID_CHARS),
              text: utf8Bounded(16 * 1_024).optional(),
            }),
          )
          .min(1)
          .max(64),
      }),
      { destructiveHint: true, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
      async (body, auth) =>
        requireMut(
          await execution.update({
            auth,
            invocationId: body.invocationId,
            responses: body.responses,
          }),
        ),
    ),
    tool(
      "agent_cancel",
      "Requests cooperative cancellation of a non-terminal invocation. Cancellation is asynchronous and can race with completion: poll agent_get until status is terminal (cancelled, completed, or failed). Safe to call repeatedly.",
      INVOCATION_ID_SCHEMA,
      { destructiveHint: true, idempotentHint: true, openWorldHint: false, readOnlyHint: false },
      async (body, auth) =>
        requireInv(await execution.cancel({ auth, invocationId: body.invocationId })),
    ),
  ];
}

import { createLogger, logError } from "#context/logging.js";
import { readOAuthResourceOptions } from "#channel/auth/definitions.js";
import { interactionJsonSchema } from "#protocol/interaction-json.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { z } from "zod";
import {
  defineChannel,
  DELETE,
  GET,
  HEAD,
  OPTIONS,
  POST,
  type Channel,
} from "#definitions/authoring/channel.js";
import type { AgentToolDescription } from "#channel/agent-description.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import type {
  AgentInvocation,
  AgentInvocationMutationResult,
} from "#execution/invocation/agent-invocation.js";
import { workflowRuns, type AgentInvocationExecution } from "#hosts/runtime/workflow-host.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  createPublishedTools,
  MCP_TOOL_SESSIONS_EXTENSION,
} from "#channels/mcp/published-tools.js";
import {
  resolveMcpRequestPrincipals,
  type McpRequestPrincipals,
} from "#channel/mcp-forwarded-principal-header.js";
import type { TrustedForwarders } from "#channel/forwarded-principal.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createMcpSkillsFeature } from "#channels/mcp/skills.js";
import {
  createMcpResourcesFeature,
  validateMcpAgentMeta,
  validateMcpResources,
  validateMcpToolMeta,
  type NormalizedMcpResource,
} from "#channels/mcp/resources.js";
import {
  clientUrl,
  type PlainHttpPolicy,
  validateHttpEndpointRequest,
  validateHttpMetadataRequest,
} from "#services/http/request-guards.js";
import {
  createMcpStreamableHttpServer,
  defineMcpTool,
  McpToolOperationError,
  type McpCallToolResult,
  type McpServerFeature,
  type McpServerTool,
} from "#channels/mcp/streamable-http-server.js";
import { createMcpProtectedResourceMetadata } from "#channels/mcp/protected-resource.js";
import {
  augmentInsufficientScopeChallenge,
  mergeMcpBearerChallenge,
} from "#channels/mcp/auth-challenge.js";
import type { Answer } from "#shared/input.js";
import { routeAuth, type AuthFn, type OAuthResourceOptions } from "#channels/auth.js";
import {
  readAgentInfoRouteResponse,
  readRouteChannelName,
  readRouteSessionCreator,
  readSkillFileSource,
} from "#channel/route-context.js";

const log = createLogger("mcp.instructions");

/** JSON-serializable MCP `_meta` object attached to a tool, resource, or resource content item. */
export type McpMeta = Readonly<Record<string, unknown>>;

/** Built-in durable invocation tool names served when `agent` is enabled on {@link mcpChannel}. */
export type McpAgentToolName = "agent_start" | "agent_get" | "agent_update" | "agent_cancel";

/** Options for publishing the built-in `agent_*` tools on {@link mcpChannel}. */
export interface McpAgentOptions {
  /**
   * Additional MCP `_meta` entries attached to built-in `agent_*` tools in
   * `tools/list`, keyed by tool name.
   */
  readonly meta?: Readonly<Partial<Record<McpAgentToolName, McpMeta>>>;
}

/** Context for selecting which agent tools an MCP request can see and call. */
export interface McpToolsFilterContext {
  /** The identity published tools run as: the accepted forwarded user, or the authenticated caller. */
  readonly principal: SessionAuthContext;
  /** Eligible agent tools after applying `include`; does not contain built-in invocation tools. */
  readonly tools: readonly AgentToolDescription[];
  /** Abort signal for the HTTP request. */
  readonly signal: AbortSignal;
}

/** Selects tool names from the candidates for an authenticated MCP request. */
export type McpToolsFilter = (
  context: McpToolsFilterContext,
) => readonly string[] | ReadonlySet<string> | Promise<readonly string[] | ReadonlySet<string>>;

/** Options for publishing the agent's invocable tools on {@link mcpChannel}. */
export interface McpToolsOptions {
  /**
   * Only publish these agent tool names for direct MCP `tools/list` and
   * `tools/call`. An empty array publishes no agent tools. Does not restrict
   * tools invoked inside `agent_start` turns; set `agent: false` or enforce
   * authorization in-turn when needed.
   */
  readonly include?: readonly string[];
  /**
   * Further narrow the tools available to this caller on `tools/list` and
   * non-built-in `tools/call` (still called with `tools: []` when no candidates
   * remain). Throws and invalid results fail that MCP request with a sanitized
   * internal error. Does not restrict tools invoked inside `agent_start` turns.
   */
  readonly filter?: McpToolsFilter;
  /**
   * Additional MCP `_meta` entries attached to published agent tools in
   * `tools/list`, keyed by tool name (for example, `ui.resourceUri` and
   * `ui.visibility` for MCP Apps).
   */
  readonly meta?: Readonly<Record<string, McpMeta>>;
}

/** Context passed to an {@link McpInstructionsResolver} for an MCP handshake. */
export interface McpInstructionsContext {
  /** Authenticated route caller for the MCP request. */
  readonly auth: SessionAuthContext;
  /** Abort signal cancelled when the client disconnects. */
  readonly signal: AbortSignal;
}

/** Returns custom MCP server instructions for the authenticated caller, or `undefined` to omit them. */
export type McpInstructionsResolver = (
  context: McpInstructionsContext,
) => string | undefined | Promise<string | undefined>;

/** Context passed to an {@link McpResource} `read` callback during `resources/read`. */
export interface McpResourceReadContext {
  /** Authenticated caller for the MCP request. */
  readonly auth: SessionAuthContext;
  /** Abort signal cancelled when the client disconnects. */
  readonly signal: AbortSignal;
  /** Requested resource URI. */
  readonly uri: string;
}

/** Structured body returned by an {@link McpResource} `read` callback. */
export type McpResourceContent =
  | {
      /** UTF-8 text body of the resource. */
      readonly text: string;
      /** Override the resource's declared MIME type for this response. */
      readonly mimeType?: string;
      /** Override the resource's declared MCP `_meta` on the returned content item. */
      readonly meta?: McpMeta;
    }
  | {
      /** Binary body of the resource, encoded as base64 on the wire. */
      readonly bytes: Uint8Array;
      /** Override the resource's declared MIME type for this response. */
      readonly mimeType?: string;
      /** Override the resource's declared MCP `_meta` on the returned content item. */
      readonly meta?: McpMeta;
    };

/** Static or dynamic MCP resource served by {@link mcpChannel}. */
export interface McpResource {
  /** Unique resource URI, such as `ui://app/approval-card`. */
  readonly uri: string;
  /** Human-readable name returned in `resources/list`. */
  readonly name: string;
  /** Optional description returned in `resources/list`. */
  readonly description?: string;
  /** MIME type of the resource. Defaults to `text/html;profile=mcp-app` for `ui://` URIs. */
  readonly mimeType?: string;
  /** Optional MCP `_meta` included on `resources/list` and by default on `resources/read` contents. */
  readonly meta?: McpMeta;
  /**
   * Returns the resource body for `resources/read`, or `undefined` to answer
   * with resource not found.
   */
  read(
    context: McpResourceReadContext,
  ):
    | string
    | Uint8Array
    | McpResourceContent
    | undefined
    | Promise<string | Uint8Array | McpResourceContent | undefined>;
}

/**
 * Options for {@link mcpChannel}: the required route auth, the route path, and which of the agent's
 * `agent_*` tools, tools, skills, and custom resources to publish.
 */
export interface McpChannelConfig {
  /** Existing eve route-auth policy. Use `none()` for explicit public access. */
  readonly auth: AuthFn<Request> | readonly AuthFn<Request>[];
  /** Override the default MCP route path (`/eve/v1/mcp`). */
  readonly route?: string;
  /**
   * Serve the `agent_*` tools, which start and follow a durable agent task.
   * Pass an options object to attach per-tool MCP `_meta` (implies enabled).
   * With `false`, the channel serves only what `tools`, `skills`, and
   * `resources` publish.
   * @default true
   */
  readonly agent?: boolean | McpAgentOptions;
  /**
   * Custom client guidance sent in `initialize` (2025-11-25) and
   * `server/discover` (2026-07-28). Strings are trimmed and blank text is
   * omitted. A resolver runs after auth on these requests with the
   * route-authenticated caller (`auth`, not a forwarded principal) and lowers
   * `server/discover`'s `ttlMs` cache hint to `0`; if it throws or returns a
   * non-string, eve logs the error (unless the client aborted) and omits the
   * custom text. Never reads the agent's model instructions automatically.
   */
  readonly instructions?: string | McpInstructionsResolver;
  /**
   * `"append"` keeps the built-in `agent_*` guidance after any custom text.
   * `"replace"` omits the built-in guidance even if there is no custom text.
   * Has no effect with `agent: false` and does not change which tools are served.
   * @default "append"
   */
  readonly instructionsMode?: "append" | "replace";
  /**
   * Also publish the agent's invocable tools, each `tools/call` running the
   * tool as the route-authenticated caller or accepted forwarded user. Pass an
   * options object to select tools or attach per-tool MCP `_meta` (implies
   * enabled). While `agent` is on, agent tools with built-in `agent_*` names
   * are not published. Also advertises the
   * `dev.eve/tool-sessions` extension: a client that declares it joins a tool
   * session by sending `_meta["dev.eve/tool-session"]` on `tools/call`.
   * @default false
   */
  readonly tools?: boolean | McpToolsOptions;
  /**
   * Lets a route-authenticated forwarder, such as another eve agent's
   * `forwardPrincipal` connection, run the published tools as a user it names
   * in the `eve-forwarded-principal` header. Receives the verified forwarder
   * and what it asserts, as eveChannel's `trustedForwarders` does; match the
   * forwarder precisely. Accepted principals carry the forwarder's id as the
   * `eve:forwarded-by` attribute. `agent_*` tools still act as the route
   * caller. Omit to refuse any request carrying the header with 403.
   */
  readonly trustedForwarders?: TrustedForwarders;
  /**
   * Also serve the agent's skills as SEP-2640 skills under `skill://`
   * (`skills/list`, `skills/get`, and the `resources/*` methods), readable
   * by every route-authenticated caller.
   * @default false
   */
  readonly skills?: boolean;
  /**
   * Additional MCP resources served through `resources/list` and
   * `resources/read`, readable by every route-authenticated caller. Any `ui://`
   * resource defaults to `text/html;profile=mcp-app` and advertises the
   * `io.modelcontextprotocol/ui` extension capability. Composes with
   * `skills: true`; `skill://` URIs are reserved for agent skills.
   */
  readonly resources?: readonly McpResource[];
  /**
   * When a request that reached eve over plain HTTP is accepted. `"loopback"` accepts it only
   * from a loopback host, such as a local `eve dev`. `"forwarded-https"` also accepts it when
   * `X-Forwarded-Proto` says the client used HTTPS, for a proxy that terminates TLS and sets
   * the header itself; any client can send the header, so use it only when every request passes
   * through such a proxy. `"allow"` accepts it from any host, for a network kept private some
   * other way. The Host and Origin checks apply either way.
   * @default "loopback"
   */
  readonly plainHttp?: "loopback" | "forwarded-https" | "allow";
}

/** Public MCP channel publishing this agent's `agent_*` tools and, optionally, its tools and skills. */
export type McpChannel = Channel;

/**
 * Publishes this agent as a stateless Streamable HTTP MCP server.
 *
 * This channel owns MCP transport, durable eve invocation through the
 * `agent_*` tools (unless `agent: false`), with `tools: true` the agent's
 * invocable tools, each call run through `invokeTool`, and with
 * `skills: true` the agent's skills and their files. It reuses
 * eve's inbound auth strategies and recognizes `oauthResource(...)` metadata
 * when OAuth discovery is needed.
 * The file containing this channel must be `agent/channels/mcp.ts`.
 */
export function mcpChannel(input: McpChannelConfig): McpChannel {
  if (input?.auth === undefined) {
    throw new Error("mcpChannel requires auth. Use none() for explicit public access.");
  }
  const agentOption = input.agent ?? true;
  const instructions = configureInstructions(input, agentOption !== false);
  const toolsOption = input.tools ?? false;
  const toolOptions = typeof toolsOption === "object" ? toolsOption : undefined;
  if (toolOptions?.filter !== undefined && typeof toolOptions.filter !== "function") {
    throw new TypeError("mcpChannel tools.filter must be a function.");
  }
  const publish: McpPublishOptions = {
    agent: agentOption !== false,
    agentMeta:
      typeof agentOption === "object" && agentOption !== null
        ? validateMcpAgentMeta(agentOption.meta)
        : new Map(),
    instructions,
    resources: validateMcpResources(input.resources),
    skills: input.skills ?? false,
    toolFilter: toolOptions?.filter,
    toolInclude: normalizeMcpToolInclude(toolOptions?.include),
    toolMeta: validateMcpToolMeta(toolOptions?.meta, "tools.meta"),
    tools: toolsOption !== false,
  };
  if (!publish.agent && !publish.tools && !publish.skills && publish.resources.length === 0) {
    throw new Error(
      "mcpChannel publishes nothing with agent, tools, and skills all false. Enable one.",
    );
  }
  const path = input.route ?? "/eve/v1/mcp";
  const oauth = readOAuthResourceOptions(input.auth);
  const handle = async (request: Request, args: RouteHandlerArgs) =>
    await authenticateMcpRequest(request, args, input, oauth, publish);
  const routes = [GET(path, handle), POST(path, handle), DELETE(path, handle)];
  if (oauth !== undefined) {
    routes.unshift(...protectedResourceMetadataRoutes(oauth, path, input.plainHttp));
  }
  return defineChannel({ routes });
}

function normalizeMcpToolInclude(include: unknown): ReadonlySet<string> | undefined {
  if (include === undefined) return undefined;
  const result = z.array(z.string().min(1)).safeParse(include);
  if (!result.success) {
    throw new TypeError("mcpChannel tools.include must be an array of non-empty tool names.");
  }
  return new Set(result.data);
}

function protectedResourceMetadataRoutes(
  options: OAuthResourceOptions,
  resourcePath: string,
  plainHttp: PlainHttpPolicy | undefined,
) {
  const metadataPath = protectedResourceMetadataPath(options, resourcePath);
  return [
    GET(metadataPath, async (request) =>
      protectedResourceMetadataResponse(request, options, resourcePath, false, plainHttp),
    ),
    HEAD(metadataPath, async (request) =>
      protectedResourceMetadataResponse(request, options, resourcePath, true, plainHttp),
    ),
    OPTIONS(metadataPath, async (request) =>
      protectedResourceMetadataOptionsResponse(request, plainHttp),
    ),
  ] as const;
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

function protectedResourceMetadataResponse(
  request: Request,
  options: OAuthResourceOptions,
  resourcePath: string,
  head: boolean,
  plainHttp: PlainHttpPolicy | undefined,
): Response {
  const securityFailure = validateHttpMetadataRequest(request, "MCP", plainHttp);
  if (securityFailure !== undefined) return securityFailure;
  const resource =
    options.resource ?? new URL(resourcePath, clientUrl(request, plainHttp).origin).toString();
  const authorizationServers =
    options.issuer !== undefined ? [options.issuer] : options.authorizationServers;
  const response = Response.json(
    createMcpProtectedResourceMetadata({
      authorizationServers,
      resource,
      scopesSupported: options.scopes,
    }),
    {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    },
  );
  return head
    ? new Response(null, { headers: response.headers, status: response.status })
    : response;
}

function protectedResourceMetadataOptionsResponse(
  request: Request,
  plainHttp: PlainHttpPolicy | undefined,
): Response {
  const securityFailure = validateHttpMetadataRequest(request, "MCP", plainHttp);
  if (securityFailure !== undefined) return securityFailure;
  const headers = new Headers({
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  const requestedHeaders = request.headers.get("access-control-request-headers");
  if (requestedHeaders !== null) {
    headers.set("access-control-allow-headers", requestedHeaders);
    headers.set("vary", "Access-Control-Request-Headers");
  }
  return new Response(null, { headers, status: 204 });
}

function addResourceChallenge(
  response: Response,
  request: Request,
  options: OAuthResourceOptions,
  plainHttp: PlainHttpPolicy | undefined,
): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const metadataPath = protectedResourceMetadataPath(options, new URL(request.url).pathname);
  const publicBase = options.resource ?? clientUrl(request, plainHttp).origin;
  const metadataUrl = new URL(metadataPath, publicBase).toString();
  const headers = new Headers(response.headers);
  const existing = headers.get("www-authenticate");
  if (response.status === 401) {
    headers.set("www-authenticate", mergeMcpBearerChallenge(existing, metadataUrl, options.scopes));
  } else {
    const challenge = augmentInsufficientScopeChallenge(existing, metadataUrl);
    if (challenge === undefined) return response;
    headers.set("www-authenticate", challenge);
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

async function authenticateMcpRequest(
  request: Request,
  args: RouteHandlerArgs,
  input: McpChannelConfig,
  oauth: OAuthResourceOptions | undefined,
  publish: McpPublishOptions,
): Promise<Response> {
  const securityFailure = validateHttpEndpointRequest(request, "MCP", input.plainHttp);
  if (securityFailure !== undefined) return securityFailure;
  const auth = await routeAuth(request, input.auth);
  if (auth instanceof Response) {
    return oauth === undefined ? auth : addResourceChallenge(auth, request, oauth, input.plainHttp);
  }
  const sessionAuth = sessionAuthFromResult(auth);
  const principals = await resolveMcpRequestPrincipals(
    request,
    sessionAuth,
    input.trustedForwarders,
  );
  if (principals instanceof Response) return principals;
  return await handleMcpRequest(request, args, sessionAuth, principals, publish);
}

interface McpPublishOptions {
  readonly agent: boolean;
  readonly agentMeta: ReadonlyMap<string, JsonObject>;
  readonly instructions?: McpChannelConfig["instructions"];
  readonly resources: readonly NormalizedMcpResource[];
  readonly skills: boolean;
  readonly toolFilter: McpToolsFilter | undefined;
  readonly toolInclude: ReadonlySet<string> | undefined;
  readonly toolMeta: ReadonlyMap<string, JsonObject>;
  readonly tools: boolean;
}

async function handleMcpRequest(
  request: Request,
  args: RouteHandlerArgs,
  auth: SessionAuthContext,
  principals: McpRequestPrincipals,
  publish: McpPublishOptions,
): Promise<Response> {
  const createSession = readRouteSessionCreator(args);
  const channelName = readRouteChannelName(args);
  const respondWithAgentInfo = readAgentInfoRouteResponse(args);
  if (
    channelName === undefined ||
    createSession === undefined ||
    respondWithAgentInfo === undefined
  ) {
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
  const description =
    typeof agentInfo.agent.description === "string" ? agentInfo.agent.description : undefined;
  const execution = await workflowRuns.createAgentInvocationExecution({
    createSession,
    from: args.from,
    request,
  });
  const agentTools = publish.agent
    ? createInvocationTools(
        execution,
        description,
        auth.authenticator === "none" && auth.principalType === "anonymous",
        publish.agentMeta,
      )
    : [];
  const described = publish.tools || publish.skills ? await args.describe() : undefined;
  const publishedTools =
    publish.tools && described !== undefined
      ? () =>
          createPublishedTools({
            filter: publish.toolFilter,
            include: publish.toolInclude,
            invokeTool: args.invokeTool,
            principals,
            reserved: new Set(agentTools.map((tool) => tool.name)),
            signal: request.signal,
            toolMeta: publish.toolMeta,
            tools: described.tools,
          })
      : undefined;
  const features: McpServerFeature[] = [];
  if (publish.tools) {
    features.push({
      capabilities: { extensions: { [MCP_TOOL_SESSIONS_EXTENSION]: {} } },
    });
  }
  if (publish.resources.length > 0) {
    features.push(createMcpResourcesFeature({ auth, resources: publish.resources }));
  }
  if (publish.skills && described !== undefined) {
    const files = readSkillFileSource(args);
    if (files === undefined) {
      return Response.json({ error: "MCP requires agent route context." }, { status: 500 });
    }
    features.push(createMcpSkillsFeature({ files, skills: described.skills }));
  }
  const instructions = publish.instructions;
  return await createMcpStreamableHttpServer({
    authenticate: async () => auth,
    features,
    instructions:
      typeof instructions === "function"
        ? () => instructions({ auth, signal: request.signal })
        : instructions,
    name: agentInfo.agent.name,
    publishedTools,
    tools: publish.agent ? agentTools : undefined,
    version: resolveInstalledPackageInfo().version,
  })(request);
}

const MCP_SERVER_INSTRUCTIONS = [
  "Each invocation is one durable agent task.",
  "Call agent_start once per task and keep the returned invocationId.",
  "Poll agent_get, waiting at least pollAfterMs between calls, until status is completed, failed, or cancelled.",
  "If status is input_required, answer all non-sign-in interactions in one agent_update by interactionId; repeating accepted answers is safe.",
  "For sign-in interactions, follow signIn instructions outside agent_update and keep polling.",
  "isError on a tool result means your call was rejected; a failed status means the task failed.",
  "agent_start is not idempotent and a lost response leaves no invocationId, so ask the user before starting again.",
  "Work continues after your connection drops; agent_cancel stops it, then poll until any terminal status.",
].join(" ");

function configureInstructions(
  { instructions, instructionsMode }: McpChannelConfig,
  agent: boolean,
): McpChannelConfig["instructions"] {
  if (
    instructionsMode !== undefined &&
    instructionsMode !== "append" &&
    instructionsMode !== "replace"
  ) {
    throw new TypeError('mcpChannel instructionsMode must be "append" or "replace".');
  }
  const builtIn = agent && instructionsMode !== "replace" ? MCP_SERVER_INSTRUCTIONS : undefined;
  const compose = (custom: unknown) => {
    if (custom !== undefined && typeof custom !== "string") {
      throw new TypeError("mcpChannel instructions resolver must return a string or undefined.");
    }
    const text = custom?.trim();
    return text ? (builtIn ? `${text}\n\n${builtIn}` : text) : builtIn;
  };
  if (typeof instructions === "function") {
    return async (context) => {
      try {
        return compose(await instructions(context));
      } catch (error) {
        if (!context.signal.aborted) {
          logError(log, "MCP instructions resolver failed", error);
        }
        return builtIn;
      }
    };
  }
  if (instructions !== undefined && typeof instructions !== "string") {
    throw new TypeError("mcpChannel instructions must be a string or a function.");
  }
  return compose(instructions);
}

function createInvocationTools(
  execution: AgentInvocationExecution,
  agentDescription: string | undefined,
  publicAccess: boolean,
  toolMeta: ReadonlyMap<string, JsonObject>,
): readonly McpServerTool[] {
  const publicHandleDescription = publicAccess
    ? " On this public channel, the invocation ID is a bearer capability until workflow retention expires."
    : "";
  const startDescription =
    "Starts durable work and returns an invocation handle immediately. " +
    "Call once per task; keep invocationId and poll agent_get. Not idempotent: if the response is lost, " +
    `ask the user before starting again rather than retrying.${publicHandleDescription}`;
  const tools: McpServerTool[] = [
    defineMcpTool({
      definition: {
        annotations: {
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
          readOnlyHint: false,
        },
        description:
          agentDescription === undefined
            ? startDescription
            : `${agentDescription} ${startDescription}`,
        inputSchema: z.strictObject({
          message: utf8Bounded(MAX_MESSAGE_BYTES).min(1),
        }),
        meta: toolMeta.get("agent_start"),
        name: "agent_start",
        outputSchema: AGENT_INVOCATION_OUTPUT_SCHEMA,
      },
      async call(body, context) {
        const invocation = await execution.create({
          auth: context.auth,
          message: body.message,
        });
        return invocationResult(invocation);
      },
    }),
    defineMcpTool({
      definition: {
        annotations: {
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
          readOnlyHint: true,
        },
        description:
          "Reads complete durable invocation state. Wait at least pollAfterMs between calls. " +
          "While working, statusMessage, when present, describes the current activity. " +
          "Terminal statuses are completed, failed, and cancelled. input_required includes questions, approvals, and sign-ins. " +
          `Answer questions and approvals with agent_update; follow sign-in instructions and poll for sign-ins.${publicHandleDescription}`,
        inputSchema: z.strictObject({ invocationId: z.string().min(1).max(MAX_ID_CHARS) }),
        meta: toolMeta.get("agent_get"),
        name: "agent_get",
        outputSchema: AGENT_INVOCATION_OUTPUT_SCHEMA,
      },
      async call(body, context) {
        return invocationResult(
          requiredInvocation(
            await execution.read({
              auth: context.auth,
              invocationId: body.invocationId,
            }),
          ),
        );
      },
    }),
    defineMcpTool({
      definition: {
        annotations: {
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
          readOnlyHint: false,
        },
        description:
          "Answers the pending input batch on an input_required invocation. Include one response per " +
          "entry in interactions, naming it by its key as interactionId, in a single call; partial batches " +
          "are rejected. " +
          "Returns the current invocation state; repeating the same accepted answers is safe.",
        inputSchema: z.strictObject({
          invocationId: z.string().min(1).max(MAX_ID_CHARS),
          responses: z.array(MCP_INPUT_RESPONSE_SCHEMA).min(1).max(MAX_RESPONSES_PER_UPDATE),
        }),
        meta: toolMeta.get("agent_update"),
        name: "agent_update",
        outputSchema: AGENT_INVOCATION_OUTPUT_SCHEMA,
      },
      async call(body, context) {
        return invocationResult(
          requiredMutation(
            await execution.update({
              auth: context.auth,
              invocationId: body.invocationId,
              responses: body.responses,
            }),
          ),
        );
      },
    }),
    defineMcpTool({
      definition: {
        annotations: {
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
          readOnlyHint: false,
        },
        description:
          "Requests cooperative cancellation of a non-terminal invocation. Cancellation is asynchronous and " +
          "can race with completion: poll agent_get until status is terminal (cancelled, completed, or failed). " +
          "Safe to call repeatedly.",
        inputSchema: z.strictObject({ invocationId: z.string().min(1).max(MAX_ID_CHARS) }),
        meta: toolMeta.get("agent_cancel"),
        name: "agent_cancel",
        outputSchema: AGENT_INVOCATION_OUTPUT_SCHEMA,
      },
      async call(body, context) {
        return invocationResult(
          requiredInvocation(
            await execution.cancel({
              auth: context.auth,
              invocationId: body.invocationId,
            }),
          ),
        );
      },
    }),
  ];
  return tools;
}

const INVOCATION_NOT_FOUND =
  "Invocation not found. It may have expired or belong to another caller.";

function requiredInvocation(invocation: AgentInvocation | undefined): AgentInvocation {
  if (invocation === undefined) {
    throw new McpToolOperationError("not_found", INVOCATION_NOT_FOUND);
  }
  return invocation;
}

function requiredMutation(result: AgentInvocationMutationResult): AgentInvocation {
  switch (result.type) {
    case "success":
      return result.invocation;
    case "conflict":
      throw new McpToolOperationError(
        "conflict",
        `${result.message} Call agent_get to read the current state before answering again.`,
      );
    case "not_found":
      throw new McpToolOperationError("not_found", INVOCATION_NOT_FOUND);
  }
}

function invocationResult(invocation: AgentInvocation): McpCallToolResult {
  const structuredContent = parseJsonObject({
    ...invocation,
    status: invocation.status === "awaiting-input" ? "input_required" : invocation.status,
  });
  return {
    content: [{ text: JSON.stringify(structuredContent), type: "text" }],
    structuredContent,
  };
}

const MAX_MESSAGE_BYTES = 64 * 1_024;
const MAX_RESPONSE_TEXT_BYTES = 16 * 1_024;
const MAX_ID_CHARS = 256;
const MAX_RESPONSES_PER_UPDATE = 64;

function utf8Bounded(maxBytes: number) {
  const encoder = new TextEncoder();
  return z.string().refine((value) => encoder.encode(value).byteLength <= maxBytes, {
    message: `must be at most ${String(maxBytes)} bytes when UTF-8 encoded`,
  });
}

const MCP_INPUT_RESPONSE_SCHEMA = z.strictObject({
  optionId: z.string().max(MAX_ID_CHARS).optional(),
  interactionId: z.string().min(1).max(MAX_ID_CHARS),
  text: utf8Bounded(MAX_RESPONSE_TEXT_BYTES).optional(),
}) satisfies z.ZodType<Answer>;

const AGENT_INVOCATION_BASE_SCHEMA = z.strictObject({
  sessionEnded: z.boolean(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
  invocationId: z.string(),
});

const AGENT_INVOCATION_OUTPUT_SCHEMA = z.discriminatedUnion("status", [
  AGENT_INVOCATION_BASE_SCHEMA.extend({
    pollAfterMs: z.number().int().nonnegative(),
    result: z.json().optional(),
    status: z.literal("working"),
    statusMessage: z.string().optional(),
  }),
  AGENT_INVOCATION_BASE_SCHEMA.extend({
    interactions: z.record(z.string(), interactionJsonSchema),
    pollAfterMs: z.number().int().nonnegative().optional(),
    result: z.json().optional(),
    status: z.literal("input_required"),
  }),
  AGENT_INVOCATION_BASE_SCHEMA.extend({
    result: z.json().optional(),
    status: z.literal("completed"),
  }),
  AGENT_INVOCATION_BASE_SCHEMA.extend({
    error: z.strictObject({
      code: z.number().int(),
      data: z.json().optional(),
      message: z.string(),
    }),
    status: z.literal("failed"),
  }),
  AGENT_INVOCATION_BASE_SCHEMA.extend({ status: z.literal("cancelled") }),
]);

import { context as otelContext } from "@opentelemetry/api";
import {
  createMcpHandler,
  isInitializeRequest,
  isJSONRPCRequest,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  type CacheHint,
  type JSONRPCRequest,
  type McpServerOptions,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";

import type { SessionAuthContext } from "#channel/types.js";
import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import { readJsonBody } from "#internal/http/json-body.js";
import { createLogger, logError } from "#context/logging.js";
import { withMcpRequestTraceContext } from "#channels/mcp/request-trace-context.js";

type McpJsonObject = Readonly<Record<string, unknown>>;
type McpToolAnnotations = ToolAnnotations;
type StandardSchemaIssue = StandardSchemaV1.Issue;

const log = createLogger("mcp.server");

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_REQUEST_BODY_MAX_BYTES = 1024 * 1024;

export const MCP_LIST_CACHE_HINT = {
  cacheScope: "private",
  ttlMs: 5 * 60 * 1000,
} as const satisfies CacheHint;

const CACHE_HINTED_METHODS = [
  "resources/list",
  "resources/templates/list",
  "server/discover",
  "tools/list",
] as const;

interface McpToolDefinition<TInputSchema extends StandardSchemaWithJSON = StandardSchemaWithJSON> {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly annotations?: McpToolAnnotations;
  readonly meta?: McpJsonObject;
  readonly inputSchema: TInputSchema;
  readonly outputSchema?: StandardSchemaWithJSON;
}

export interface McpCallToolResult<TStructured = Readonly<Record<string, unknown>>> {
  readonly content: readonly McpContent[];
  readonly isError?: boolean;
  readonly structuredContent?: TStructured | McpToolOperationErrorEnvelope;
}

export interface McpToolOperationErrorEnvelope {
  readonly error: McpToolOperationErrorData;
}

export type McpContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType: string;
        readonly blob: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly name: string;
      readonly uri: string;
      readonly mimeType?: string;
    };

type McpToolOperationErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "denied"
  | "approval_required"
  | "authorization_required"
  | "internal";

interface McpToolOperationErrorData {
  readonly code: McpToolOperationErrorCode;
  readonly errorId?: string;
  readonly message: string;
  readonly retryable: boolean;
}

export class McpToolOperationError extends Error {
  readonly code: McpToolOperationErrorCode;

  constructor(code: McpToolOperationErrorCode, message: string) {
    super(message);
    this.name = "McpToolOperationError";
    this.code = code;
  }
}

const RETRYABLE_CODES: ReadonlySet<McpToolOperationErrorCode> = new Set(["conflict"]);

export interface McpToolCallContext {
  readonly auth: SessionAuthContext | null;
  readonly clientCapabilities: unknown;
  readonly meta: Readonly<Record<string, unknown>> | undefined;
  readonly signal: AbortSignal;
}

export interface McpServerTool {
  readonly name: string;
  register(server: McpServer, auth: SessionAuthContext | null): void;
}

export interface McpResourceRequestContext {
  readonly auth: SessionAuthContext | null;
  readonly signal: AbortSignal;
}

export interface McpListedResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly _meta?: Record<string, unknown>;
}

export type McpReadResourceContent =
  | {
      readonly uri: string;
      readonly mimeType?: string;
      readonly text: string;
      readonly _meta?: Record<string, unknown>;
    }
  | {
      readonly uri: string;
      readonly mimeType?: string;
      readonly blob: string;
      readonly _meta?: Record<string, unknown>;
    };

export interface McpResourceProvider {
  readonly readCacheHint?: CacheHint;
  list(context: McpResourceRequestContext): Promise<readonly McpListedResource[]>;
  read(
    uri: string,
    context: McpResourceRequestContext,
  ): Promise<McpReadResourceContent | undefined>;
}

export interface McpServerFeature {
  readonly capabilities: McpJsonObject;
  readonly resources?: McpResourceProvider;
  register?(server: McpServer): void;
}

type InferSchemaOutput<TSchema> =
  TSchema extends StandardSchemaWithJSON<unknown, infer TOutput> ? TOutput : never;

export function defineMcpTool<
  const TInputSchema extends StandardSchemaWithJSON<unknown, unknown>,
  TStructured = Readonly<Record<string, unknown>>,
>(input: {
  readonly definition: McpToolDefinition<TInputSchema>;
  call(
    value: InferSchemaOutput<TInputSchema>,
    context: McpToolCallContext,
  ): Promise<McpCallToolResult<TStructured>>;
}): McpServerTool {
  return {
    name: input.definition.name,
    register(server, auth) {
      const config: {
        _meta?: Record<string, unknown>;
        annotations?: McpToolAnnotations;
        description?: string;
        inputSchema: StandardSchemaWithJSON;
        outputSchema?: StandardSchemaWithJSON;
        title?: string;
      } = {
        inputSchema: advertiseOnly(input.definition.inputSchema),
      };
      if (input.definition.annotations !== undefined) {
        config.annotations = { ...input.definition.annotations };
      }
      if (input.definition.description !== undefined) {
        config.description = input.definition.description;
      }
      if (input.definition.meta !== undefined) {
        config._meta = { ...input.definition.meta };
      }
      if (input.definition.outputSchema !== undefined) {
        config.outputSchema = input.definition.outputSchema;
      }
      if (input.definition.title !== undefined) {
        config.title = input.definition.title;
      }
      type RegisteredToolResult = Awaited<ReturnType<Parameters<typeof server.registerTool>[2]>>;
      server.registerTool(input.definition.name, config, async (value, context) => {
        const checked = await input.definition.inputSchema["~standard"].validate(value);
        if (checked.issues !== undefined) {
          return toolError({
            code: "invalid_input",
            message: formatInputError(input.definition.name, checked.issues),
            retryable: false,
          }) as RegisteredToolResult;
        }
        return (await callTool(input.call, checked.value as InferSchemaOutput<TInputSchema>, {
          auth,
          clientCapabilities: declaredClientCapabilities(context.mcpReq.envelope),
          meta: context.mcpReq._meta,
          signal: context.mcpReq.signal,
        })) as RegisteredToolResult;
      });
    },
  };
}

function advertiseOnly(schema: StandardSchemaWithJSON): StandardSchemaWithJSON {
  const standard = schema["~standard"];
  return {
    "~standard": {
      jsonSchema: standard.jsonSchema,
      validate: (value) => ({ value }),
      vendor: standard.vendor,
      version: standard.version,
    },
  };
}

const MAX_VALIDATION_ISSUES = 10;
const MAX_VALIDATION_MESSAGE_CHARS = 4_096;
const VALIDATION_TRUNCATED = " ... (validation details truncated)";

function formatInputError(name: string, issues: readonly StandardSchemaIssue[]): string {
  let message = "Invalid arguments for tool ";
  const limit = MAX_VALIDATION_MESSAGE_CHARS - VALIDATION_TRUNCATED.length;
  const append = (part: string): boolean => {
    const remaining = limit - message.length;
    message += part.slice(0, remaining);
    return part.length <= remaining;
  };
  if (!append(name) || !append(": ")) return message + VALIDATION_TRUNCATED;

  for (let index = 0; index < Math.min(issues.length, MAX_VALIDATION_ISSUES); index++) {
    const issue = issues[index]!;
    if (index > 0 && !append(", ")) return message + VALIDATION_TRUNCATED;
    if (issue.path !== undefined && issue.path.length > 0) {
      let first = true;
      for (const segment of issue.path) {
        if (!first && !append(".")) return message + VALIDATION_TRUNCATED;
        first = false;
        if (!append(String(typeof segment === "object" ? segment.key : segment))) {
          return message + VALIDATION_TRUNCATED;
        }
      }
      if (!append(": ")) return message + VALIDATION_TRUNCATED;
    }
    if (!append(issue.message)) return message + VALIDATION_TRUNCATED;
  }
  return issues.length > MAX_VALIDATION_ISSUES ? message + VALIDATION_TRUNCATED : message;
}

interface McpStreamableHttpServerOptions {
  readonly name: string;
  readonly version: string;
  readonly instructions?: string | (() => string | undefined | Promise<string | undefined>);
  readonly tools?: readonly McpServerTool[];
  readonly publishedTools?: () => Promise<readonly McpServerTool[]>;
  readonly features?: readonly McpServerFeature[];
  authenticate(request: Request): Promise<SessionAuthContext | null | Response>;
}

export function createMcpStreamableHttpServer(
  options: McpStreamableHttpServerOptions,
): (request: Request) => Promise<Response> {
  const tools = new Map((options.tools ?? []).map((tool) => [tool.name, tool]));
  if (tools.size !== (options.tools?.length ?? 0)) {
    throw new Error("MCP tool names must be unique.");
  }

  return async (request) => {
    const auth = await options.authenticate(request);
    if (auth instanceof Response) return auth;

    const inspected =
      request.method.toUpperCase() === "POST"
        ? await readJsonBody(request, MCP_REQUEST_BODY_MAX_BYTES)
        : undefined;
    if (inspected?.kind === "too-large") return requestBodyTooLargeResponse();
    if (inspected?.kind === "invalid-json") return invalidJsonResponse();
    const parsedBody = inspected?.kind === "json" ? inspected.value : undefined;
    const handler = createMcpHandler(
      async ({ era }) => {
        const { instructions, publishedTools } = options;
        const text =
          typeof instructions !== "function"
            ? instructions
            : requestsServerInstructions(parsedBody, era)
              ? await instructions()
              : undefined;
        let resolvedTools = tools;
        let publishedToolsError: ProtocolError | undefined;
        if (
          publishedTools !== undefined &&
          requestsPublishedTools(parsedBody, tools, era, request)
        ) {
          try {
            const extra = await publishedTools();
            const merged = new Map(tools);
            for (const tool of extra) {
              if (merged.has(tool.name)) {
                throw new Error("MCP tool names must be unique.");
              }
              merged.set(tool.name, tool);
            }
            resolvedTools = merged;
          } catch (error) {
            if (error instanceof ProtocolError) {
              publishedToolsError = error;
            } else {
              throw error;
            }
          }
        }
        return createServer(options, resolvedTools, auth, text, {
          dynamicToolCall:
            publishedToolsError !== undefined &&
            jsonRpcRequestsOf(parsedBody, era).some((message) => isDynamicToolCall(message, tools)),
          error: publishedToolsError,
        });
      },
      {
        legacy: "stateless",
        maxRequestBodySize: MCP_REQUEST_BODY_MAX_BYTES,
      },
    );
    if (inspected?.kind !== "json") return await handler.fetch(request);

    const preflightFailure = await preflightModernRequest(request, parsedBody);
    if (preflightFailure !== undefined) return preflightFailure;

    return await otelContext.with(
      withMcpRequestTraceContext(otelContext.active(), parsedBody),
      () => handler.fetch(request, { parsedBody }),
    );
  };
}

function requestsServerInstructions(body: unknown, era: "legacy" | "modern"): boolean {
  if (era === "legacy") {
    return Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body);
  }
  return isJSONRPCRequest(body) && body.method === "server/discover";
}

function acceptsLegacyStreamableHttp(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  return (
    accept.includes("application/json") &&
    accept.includes("text/event-stream") &&
    contentType.includes("application/json")
  );
}

function jsonRpcRequestsOf(body: unknown, era: "legacy" | "modern"): readonly JSONRPCRequest[] {
  const messages = era === "legacy" && Array.isArray(body) ? body : [body];
  return messages.filter(isJSONRPCRequest);
}

function isDynamicToolCall(
  message: JSONRPCRequest,
  staticTools: ReadonlyMap<string, McpServerTool>,
): boolean {
  if (message.method !== "tools/call") return false;
  const name = message.params?.name;
  return typeof name !== "string" || !staticTools.has(name);
}

function requestsPublishedTools(
  body: unknown,
  staticTools: ReadonlyMap<string, McpServerTool>,
  era: "legacy" | "modern",
  request: Request,
): boolean {
  if (era === "legacy" && !acceptsLegacyStreamableHttp(request)) return false;
  return jsonRpcRequestsOf(body, era).some(
    (message) => message.method === "tools/list" || isDynamicToolCall(message, staticTools),
  );
}

async function preflightModernRequest(
  request: Request,
  parsedBody: unknown,
): Promise<Response | undefined> {
  if (request.headers.has("mcp-protocol-version")) return undefined;
  if (!claimsCurrentProtocolVersion(parsedBody)) return undefined;

  const earlierFailure = await probeEarlierValidationFailure(request, parsedBody);
  return earlierFailure ?? headerMismatchResponse(parsedBody);
}

function invalidJsonResponse(): Response {
  return Response.json(
    {
      error: { code: -32_700, message: "Parse error" },
      id: null,
      jsonrpc: "2.0",
    },
    { status: 400 },
  );
}

function requestBodyTooLargeResponse(): Response {
  return Response.json(
    {
      error: { code: -32_000, message: "Request body too large" },
      id: null,
      jsonrpc: "2.0",
    },
    { status: 413, statusText: "Request Entity Too Large" },
  );
}

function claimsCurrentProtocolVersion(body: unknown): boolean {
  return (
    isPlainRecord(body) &&
    isPlainRecord(body.params) &&
    isPlainRecord(body.params._meta) &&
    body.params._meta["io.modelcontextprotocol/protocolVersion"] === MCP_PROTOCOL_VERSION
  );
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function probeEarlierValidationFailure(
  request: Request,
  parsedBody: unknown,
): Promise<Response | undefined> {
  const headers = new Headers(request.headers);
  headers.set("mcp-protocol-version", MCP_PROTOCOL_VERSION);
  const probeRequest = new Request(request.url, {
    body: JSON.stringify(parsedBody),
    headers,
    method: request.method,
  });
  const probe = createMcpHandler(() => new McpServer({ name: "eve-mcp-preflight", version: "0" }), {
    legacy: "reject",
  });
  try {
    const response = await probe.fetch(probeRequest, { parsedBody });
    if (response.status === 406 || response.status === 415) {
      return response;
    }
    if (response.status === 400) {
      const body = (await response
        .clone()
        .json()
        .catch(() => undefined)) as { readonly error?: { readonly code?: unknown } } | undefined;
      if (
        body?.error?.code === -32_700 ||
        body?.error?.code === -32_600 ||
        body?.error?.code === -32_602 ||
        body?.error?.code === -32_022
      ) {
        return response;
      }
    }
    await response.body?.cancel();
    return undefined;
  } finally {
    await probe.close().catch(() => {});
  }
}

function headerMismatchResponse(body: unknown): Response {
  const mismatchBody =
    "the body carries a modern MCP envelope but the required MCP-Protocol-Version header is absent";
  return Response.json(
    {
      error: {
        code: -32_020,
        data: {
          mismatch: {
            body: mismatchBody,
            header: "(missing)",
          },
        },
        message: `Bad Request: the request headers and body disagree: ${mismatchBody}`,
      },
      id: readJsonRpcRequestId(body),
      jsonrpc: "2.0",
    },
    { status: 400 },
  );
}

function readJsonRpcRequestId(body: unknown): string | number | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const id = Reflect.get(body, "id");
  return typeof id === "string" || typeof id === "number" ? id : null;
}

function createServer(
  options: Pick<
    McpStreamableHttpServerOptions,
    "features" | "instructions" | "name" | "publishedTools" | "tools" | "version"
  >,
  tools: ReadonlyMap<string, McpServerTool>,
  auth: SessionAuthContext | null,
  instructions: string | undefined,
  publishedToolsFailure?: {
    readonly dynamicToolCall: boolean;
    readonly error: ProtocolError | undefined;
  },
): McpServer {
  const capabilities: Record<string, McpJsonObject> =
    options.tools === undefined && options.publishedTools === undefined
      ? {}
      : { tools: { listChanged: false } };
  for (const feature of options.features ?? []) {
    for (const [key, value] of Object.entries(feature.capabilities)) {
      capabilities[key] = { ...capabilities[key], ...(value as McpJsonObject) };
    }
  }
  const serverOptions: { -readonly [K in keyof McpServerOptions]: McpServerOptions[K] } = {
    cacheHints: Object.fromEntries(
      CACHE_HINTED_METHODS.map((method) => [
        method,
        method === "server/discover" && typeof options.instructions === "function"
          ? { ...MCP_LIST_CACHE_HINT, ttlMs: 0 }
          : MCP_LIST_CACHE_HINT,
      ]),
    ),
    capabilities,
    maxToolInputElements: 10_000,
  };
  if (instructions !== undefined) serverOptions.instructions = instructions;
  const server = new McpServer({ name: options.name, version: options.version }, serverOptions);

  for (const tool of tools.values()) tool.register(server, auth);
  if (publishedToolsFailure?.error !== undefined) {
    const failure = publishedToolsFailure.error;
    server.server.setRequestHandler("tools/list", () => {
      throw failure;
    });
    if (publishedToolsFailure.dynamicToolCall) {
      server.server.setRequestHandler("tools/call", () => {
        throw failure;
      });
    }
  }
  const resourceProviders: McpResourceProvider[] = [];
  for (const feature of options.features ?? []) {
    feature.register?.(server);
    if (feature.resources !== undefined) resourceProviders.push(feature.resources);
  }
  if (resourceProviders.length > 0) {
    registerResourceHandlers(server, resourceProviders, auth);
  }

  return server;
}

function registerResourceHandlers(
  server: McpServer,
  providers: readonly McpResourceProvider[],
  auth: SessionAuthContext | null,
): void {
  const low = server.server;

  low.setRequestHandler("resources/list", async (request, context) => {
    rejectResourceCursor(request.params?.cursor);
    const resources: McpListedResource[] = [];
    for (const provider of providers) {
      resources.push(...(await provider.list({ auth, signal: context.mcpReq.signal })));
    }
    return { resources };
  });

  low.setRequestHandler("resources/templates/list", async (request) => {
    rejectResourceCursor(request.params?.cursor);
    return { resourceTemplates: [] };
  });

  low.setRequestHandler("resources/read", async (request, context) => {
    const uri = request.params?.uri;
    if (typeof uri !== "string") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "params.uri must be a string.");
    }
    for (const provider of providers) {
      const content = await provider.read(uri, { auth, signal: context.mcpReq.signal });
      if (content !== undefined) return { contents: [content], ...provider.readCacheHint };
    }
    throw new ResourceNotFoundError(uri);
  });
}

function rejectResourceCursor(cursor: unknown): void {
  if (cursor !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown cursor.");
  }
}

function declaredClientCapabilities(
  envelope: Readonly<Record<string, unknown>> | undefined,
): unknown {
  if (envelope?.["io.modelcontextprotocol/protocolVersion"] !== MCP_PROTOCOL_VERSION) {
    return undefined;
  }
  return envelope["io.modelcontextprotocol/clientCapabilities"];
}

async function callTool<TInput, TStructured>(
  call: (input: TInput, context: McpToolCallContext) => Promise<McpCallToolResult<TStructured>>,
  input: TInput,
  context: McpToolCallContext,
): Promise<McpCallToolResult<TStructured>> {
  try {
    return await call(input, context);
  } catch (error) {
    if (error instanceof McpToolOperationError) {
      return toolError({
        code: error.code,
        message: error.message,
        retryable: RETRYABLE_CODES.has(error.code),
      });
    }
    const errorId = logError(log, "MCP tool call failed", error);
    return toolError({
      code: "internal",
      errorId,
      message: "The server could not complete this tool call.",
      retryable: false,
    });
  }
}

function toolError<TStructured>(error: McpToolOperationErrorData): McpCallToolResult<TStructured> {
  const text =
    error.errorId === undefined ? error.message : `${error.message} (errorId: ${error.errorId})`;
  return {
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: { error },
  };
}

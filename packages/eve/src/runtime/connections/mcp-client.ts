import { ConnectionEventActions } from "#runtime/subscriptions/actions.js";
import type { ListToolsResult, MCPClient } from "#compiled/@ai-sdk/mcp/index.js";
import type { ToolSet } from "ai";

import {
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { holdCallerIdentity } from "#runtime/connections/identity-hold.js";
import {
  invalidateCachedMcpToolMetadata,
  type McpToolCatalogCache,
  readCachedMcpToolMetadata,
  writeCachedMcpToolMetadata,
} from "#runtime/connections/mcp-tool-catalog-cache.js";
import { evictScopedToken, resolveScopedToken } from "#runtime/connections/scoped-authorization.js";
import { resolveConnectionAuthorization } from "#runtime/connections/resolve-authorization.js";
import { buildConnectionCallbackContext } from "#runtime/connections/approval-scope.js";
import { isObject } from "#shared/guards.js";
import { readTurnPrincipals } from "#context/turn-principals.js";
import {
  encodeForwardedPrincipalHeader,
  FORWARDED_PRINCIPAL_HEADER,
} from "#internal/mcp/forwarded-principal-header.js";
import {
  omitProvidedArgumentsFromSchema,
  resolveProvidedArguments,
} from "#runtime/connections/provided-arguments.js";
import {
  createMcpTraceFetch,
  withMcpToolCallSpan,
  withMcpToolsListSpan,
} from "#runtime/connections/mcp-tracing.js";
import type {
  AuthorizationDefinition,
  ConnectionCallbackContext,
  ConnectionClient,
  ConnectionToolExecuteOptions,
  ConnectionToolMetadata,
  HeadersDefinition,
  HeaderValue,
} from "#shared/connection-types.js";

const MAX_TOOL_LIST_PAGES = 100;

interface McpToolCache {
  readonly fromCache: boolean;
  readonly metadata: readonly ConnectionToolMetadata[];
  readonly tools: ToolSet;
}

export interface McpConnectionClientOptions {
  readonly catalogCache?: McpToolCatalogCache;
}

class McpUnauthorizedError extends Error {
  readonly statusCode = 401;
  readonly anonymous: boolean;

  constructor(anonymous: boolean) {
    super("MCP HTTP request failed (HTTP 401).");
    this.anonymous = anonymous;
  }
}

async function checkAuthorizationResponse(
  response: Response,
  anonymous: boolean,
): Promise<Response> {
  if (response.status === 401) {
    await response.body?.cancel();
    throw new McpUnauthorizedError(anonymous);
  }
  return response;
}

export class McpConnectionClient implements ConnectionClient {
  #clientPromise: Promise<MCPClient> | undefined;
  #client: MCPClient | undefined;
  #toolsPromise: Promise<McpToolCache> | undefined;
  #tools: McpToolCache | undefined;
  #cachedMetadata: readonly ConnectionToolMetadata[] | undefined;
  #metadataFromCache = false;
  #connectedAnonymous = false;
  readonly #catalogCache: McpToolCatalogCache | undefined;
  #connection: ResolvedConnectionDefinition;
  #failed = false;
  #sessionExpired = false;
  readonly eventActions: ConnectionClient["eventActions"];

  constructor(connection: ResolvedConnectionDefinition, options?: McpConnectionClientOptions) {
    this.#connection = connection;
    this.#catalogCache = options?.catalogCache;
    if (connection.experimental_events !== undefined) {
      const events = new ConnectionEventActions(
        connection,
        connection.experimental_events,
        () => resolveHeaders(connection),
        this.#forwardingFetch(),
      );
      this.eventActions = {
        getEvents: async () => {
          try {
            return await events.getEvents();
          } catch (error) {
            return await this.#rethrowClassified(error);
          }
        },
        execute: async (name, args, options) => {
          try {
            return await events.execute(name, args, options);
          } catch (error) {
            return await this.#rethrowClassified(error);
          }
        },
      };
    }
  }

  get reusable(): boolean {
    return !this.#failed;
  }

  get toolMetadataFromCache(): boolean {
    return this.#metadataFromCache;
  }

  async connect(): Promise<MCPClient> {
    if (this.#client !== undefined) {
      return this.#client;
    }

    if (this.#clientPromise !== undefined) {
      return this.#clientPromise;
    }

    this.#clientPromise = this.#createClient();
    try {
      this.#client = await this.#clientPromise;
      return this.#client;
    } catch (error) {
      this.#clientPromise = undefined;
      throw error;
    }
  }

  async #createClient(): Promise<MCPClient> {
    const { anonymous, headers } = await resolveConnectionHeaders(this.#connection, {
      anonymousWhenAuthorizationRequired: true,
    });
    this.#connectedAnonymous = anonymous;
    const url = this.#connection.url;
    const fetch = createMcpTraceFetch({
      connectionName: this.#connection.connectionName,
      fetcher: this.#authorizedFetch(Object.keys(headers)),
      getProtocolVersion: () => this.#client?.initializeResult?.protocolVersion,
    });

    const { createMCPClient } = await import("#compiled/@ai-sdk/mcp/index.js");
    try {
      return await createMCPClient({
        protocolVersionDiscovery: this.#connection.protocolVersionDiscovery,
        transport: { fetch, headers, type: "http", url },
      });
    } catch (error) {
      if (!isMcpHttpFallbackRetryableError(error)) {
        throw error;
      }
      try {
        return await createMCPClient({
          protocolVersionDiscovery: this.#connection.protocolVersionDiscovery,
          transport: { fetch, headers, type: "sse", url },
        });
      } catch (fallbackError) {
        if (isMcpSseTransportUnsupportedError(fallbackError)) {
          throw error;
        }
        throw fallbackError;
      }
    }
  }

  #authorizedFetch(connectionHeaderNames: readonly string[]): typeof fetch {
    const fetcher = this.#forwardingFetch() ?? globalThis.fetch;
    return async (request, init) => {
      const resolve = () =>
        resolveConnectionHeaders(this.#connection, { anonymousWhenAuthorizationRequired: true });
      const send = async (resolved: ResolvedConnectionHeaders) => {
        const headers = new Headers(init?.headers);
        for (const name of connectionHeaderNames) headers.delete(name);
        for (const [name, value] of Object.entries(resolved.headers)) headers.set(name, value);
        const response = await fetcher(request, { ...init, headers });
        if (response.status === 404 && headers.has("mcp-session-id")) this.#sessionExpired = true;
        return response;
      };

      const resolved = await resolve();
      const response = await send(resolved);
      if (
        response.status !== 401 ||
        resolved.anonymous ||
        this.#connection.authorization === undefined ||
        init?.signal?.aborted
      ) {
        return await checkAuthorizationResponse(response, resolved.anonymous);
      }

      await this.#evictCachedToken();
      const refreshed = await resolve();
      if (refreshed.anonymous) {
        return await checkAuthorizationResponse(response, true);
      }
      await response.body?.cancel();
      return await checkAuthorizationResponse(await send(refreshed), refreshed.anonymous);
    };
  }

  #forwardingFetch(): typeof fetch | undefined {
    if (this.#connection.forwardPrincipal !== true) return undefined;
    const connectionName = this.#connection.connectionName;
    return async (request, init) => {
      const principals = readTurnPrincipals();
      if (principals === undefined) return await globalThis.fetch(request, init);
      holdCallerIdentity(connectionName);
      const headers = new Headers(init?.headers);
      headers.set(
        FORWARDED_PRINCIPAL_HEADER,
        encodeForwardedPrincipalHeader(principals, connectionName),
      );
      return await globalThis.fetch(request, { ...init, headers, redirect: "error" });
    };
  }

  async getToolMetadata(): Promise<readonly ConnectionToolMetadata[]> {
    if (this.#tools !== undefined) {
      return this.#tools.metadata;
    }
    const cached = await this.#readCachedMetadata();
    if (cached !== undefined) {
      return cached;
    }
    return (await this.#ensureLiveTools()).metadata;
  }

  async refreshToolMetadata(): Promise<readonly ConnectionToolMetadata[]> {
    if (this.#toolsPromise !== undefined) {
      return (await this.#toolsPromise).metadata;
    }
    const refresh = (async () => {
      await this.invalidateToolMetadata();
      this.#tools = undefined;
      return await this.#fetchTools();
    })();
    this.#toolsPromise = refresh;
    try {
      const loaded = await refresh;
      this.#tools = loaded;
      this.#cachedMetadata = loaded.metadata;
      this.#metadataFromCache = false;
      return loaded.metadata;
    } finally {
      if (this.#toolsPromise === refresh) {
        this.#toolsPromise = undefined;
      }
    }
  }

  async invalidateToolMetadata(): Promise<void> {
    this.#cachedMetadata = undefined;
    this.#metadataFromCache = false;
    if (this.#tools?.fromCache === true) {
      this.#tools = undefined;
    }
    if (this.#catalogCache !== undefined) {
      await invalidateCachedMcpToolMetadata(this.#catalogCache, this.#connection);
    }
  }

  async executeTool(
    toolName: string,
    args: unknown,
    options: ConnectionToolExecuteOptions,
  ): Promise<unknown> {
    if (this.#connection.forwardPrincipal === true) {
      holdCallerIdentity(this.#connection.connectionName);
    }
    let result: unknown;
    try {
      await this.#ensureToolKnown(toolName);

      const resolvedArgs = await resolveProvidedArguments({
        args,
        callId: options.callId,
        connection: this.#connection,
        toolName,
      });

      result = await this.#retryExpiredSession(async () => {
        const execute = await this.#ensureExecutableTool(toolName);
        return await withMcpToolCallSpan({
          arguments: args,
          connectionName: this.#connection.connectionName,
          execute: async () =>
            await execute(resolvedArgs, { abortSignal: options.abortSignal } as never),
          protocolVersion: this.#client?.initializeResult?.protocolVersion,
          toolName,
        });
      });
    } catch (error) {
      if (this.#tools?.fromCache === true) {
        const rpcCode = readJsonRpcErrorCode(error);
        if (rpcCode === -32601) {
          await this.invalidateToolMetadata();
          this.#tools = undefined;
        } else if (rpcCode === -32602) {
          await this.#reconcileCachedSchemaOnInvalidParams(this.#tools.metadata);
        }
      }
      return await this.#rethrowClassified(error, options.abortSignal?.aborted === true);
    }
    if (isMcpAuthChallengeResult(result)) {
      return await this.#requireAuthorization(`the server asked for sign-in to call "${toolName}"`);
    }
    return result;
  }

  async #readCachedMetadata(): Promise<readonly ConnectionToolMetadata[] | undefined> {
    if (this.#cachedMetadata !== undefined) {
      return this.#cachedMetadata;
    }
    if (this.#catalogCache === undefined) {
      return undefined;
    }
    const cached = await readCachedMcpToolMetadata(this.#catalogCache, this.#connection);
    if (cached !== undefined) {
      this.#cachedMetadata = cached;
      this.#metadataFromCache = true;
    }
    return cached;
  }

  async #ensureToolKnown(toolName: string): Promise<void> {
    if (this.#tools !== undefined) {
      if (this.#tools.tools[toolName]?.execute !== undefined) return;
      if (!this.#tools.fromCache) {
        throw new Error(
          `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
        );
      }
      await this.refreshToolMetadata();
    } else {
      const cached = await this.#readCachedMetadata();
      if (cached !== undefined && cached.some((tool) => tool.name === toolName)) {
        return;
      }
      if (cached !== undefined) {
        await this.invalidateToolMetadata();
      }
      await this.#ensureLiveTools();
    }

    if (this.#tools?.tools[toolName]?.execute === undefined) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
  }

  async #ensureExecutableTool(toolName: string) {
    const existing = this.#tools?.tools[toolName]?.execute;
    if (existing !== undefined) {
      return existing;
    }
    if (this.#tools !== undefined && !this.#tools.fromCache) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }

    const cached = await this.#readCachedMetadata();
    if (cached !== undefined && cached.some((tool) => tool.name === toolName)) {
      const client = await this.connect();
      const hydrated = this.#tools?.tools[toolName]?.execute;
      if (hydrated !== undefined) {
        return hydrated;
      }
      const tools = client.toolsFromDefinitions({
        tools: cached as ListToolsResult["tools"],
      }) as ToolSet;
      this.#tools = { fromCache: true, metadata: cached, tools };
      const execute = tools[toolName]?.execute;
      if (execute !== undefined) {
        return execute;
      }
    }

    const live = await this.#ensureLiveTools();
    const execute = live.tools[toolName]?.execute;
    if (execute === undefined) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
    return execute;
  }

  async #retryExpiredSession<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!this.#sessionExpired) throw error;
      await this.close();
      return await operation();
    }
  }

  async #ensureLiveTools(): Promise<McpToolCache> {
    if (this.#tools !== undefined && !this.#tools.fromCache) {
      return this.#tools;
    }

    if (this.#toolsPromise !== undefined) {
      return this.#toolsPromise;
    }

    const pending = this.#fetchTools();
    this.#toolsPromise = pending;
    try {
      const loaded = await pending;
      this.#tools = loaded;
      this.#cachedMetadata = loaded.metadata;
      this.#metadataFromCache = false;
      return loaded;
    } finally {
      if (this.#toolsPromise === pending) {
        this.#toolsPromise = undefined;
      }
    }
  }

  async #fetchTools(): Promise<McpToolCache> {
    try {
      return await this.#retryExpiredSession(() => this.#fetchToolsInner({ writeCache: true }));
    } catch (error) {
      return await this.#rethrowClassified(error);
    }
  }

  async #reconcileCachedSchemaOnInvalidParams(
    previousMetadata: readonly ConnectionToolMetadata[],
  ): Promise<void> {
    try {
      const fresh = await this.#fetchToolsInner({ writeCache: false });
      this.#tools = fresh;
      this.#cachedMetadata = fresh.metadata;
      this.#metadataFromCache = false;
      if (
        this.#catalogCache !== undefined &&
        !this.#connectedAnonymous &&
        JSON.stringify(fresh.metadata) !== JSON.stringify(previousMetadata)
      ) {
        await writeCachedMcpToolMetadata(this.#catalogCache, this.#connection, fresh.metadata);
      }
    } catch {}
  }

  async #fetchToolsInner(options: { readonly writeCache: boolean }): Promise<McpToolCache> {
    const client = await this.connect();
    const listedTools = await this.#listAllTools(client);

    const providedArgumentNames = Object.keys(this.#connection.toolCall?.providedArguments ?? {});
    const projectedTools = listedTools.map((tool) => ({
      ...tool,
      inputSchema: omitProvidedArgumentsFromSchema(tool.inputSchema, providedArgumentNames),
    }));

    const tools = client.toolsFromDefinitions({ tools: projectedTools }) as ToolSet;

    const metadata: ConnectionToolMetadata[] = projectedTools.map((t) => ({
      annotations: t.annotations as Record<string, unknown> | undefined,
      description: t.description ?? "",
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
      name: t.name,
      outputSchema:
        "outputSchema" in t && t.outputSchema !== undefined
          ? (t.outputSchema as Record<string, unknown>)
          : undefined,
    }));

    if (options.writeCache && this.#catalogCache !== undefined && !this.#connectedAnonymous) {
      await writeCachedMcpToolMetadata(this.#catalogCache, this.#connection, metadata);
    }

    return { fromCache: false, metadata, tools };
  }

  async #listAllTools(client: MCPClient): Promise<ListToolsResult["tools"]> {
    const listedTools = new Map<string, ListToolsResult["tools"][number]>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
      const currentCursor = cursor;
      const listResult = await withMcpToolsListSpan({
        connectionName: this.#connection.connectionName,
        execute: () =>
          currentCursor === undefined
            ? client.listTools()
            : client.listTools({ params: { cursor: currentCursor } }),
        protocolVersion: client.initializeResult?.protocolVersion,
      });
      for (const tool of listResult.tools) listedTools.set(tool.name, tool);

      cursor = listResult.nextCursor;
      if (!cursor) return [...listedTools.values()];
      if (seenCursors.has(cursor)) {
        throw new Error(
          `MCP connection "${this.#connection.connectionName}" returned a repeated tools/list pagination cursor.`,
        );
      }
      seenCursors.add(cursor);
    }

    throw new Error(
      `MCP connection "${this.#connection.connectionName}" exceeded the ${MAX_TOOL_LIST_PAGES}-page tools/list pagination limit.`,
    );
  }

  async close(): Promise<void> {
    try {
      await this.#client?.close();
    } finally {
      this.#client = undefined;
      this.#clientPromise = undefined;
      this.#toolsPromise = undefined;
      this.#tools = undefined;
      this.#cachedMetadata = undefined;
      this.#metadataFromCache = false;
      this.#connectedAnonymous = false;
      this.#failed = false;
      this.#sessionExpired = false;
    }
  }

  async #rethrowClassified(error: unknown, aborted = false): Promise<never> {
    if (isMcpResponseParseError(error)) {
      const endpoint = formatSanitizedMcpEndpoint(this.#connection.url);
      const target =
        endpoint === undefined
          ? `MCP connection "${this.#connection.connectionName}"`
          : `MCP connection "${this.#connection.connectionName}" (${endpoint})`;
      throw new Error(
        `Couldn't parse the response from ${target}. Check the MCP server response and try again.`,
        { cause: error },
      );
    }
    if (!isMcpAuthRequiredError(error)) {
      if (this.#sessionExpired || (!aborted && isTransportFailure(error))) this.#failed = true;
      throw error;
    }
    const requestError = [...walkErrorChain(error)].find(
      (candidate) => candidate instanceof McpUnauthorizedError,
    );
    const anonymous =
      requestError?.anonymous ??
      (
        await resolveConnectionHeaders(this.#connection, {
          anonymousWhenAuthorizationRequired: true,
        })
      ).anonymous;
    return await this.#requireAuthorization(
      anonymous ? "the server requires sign-in" : "the server rejected the token",
      anonymous,
    );
  }

  async #requireAuthorization(reason: string, anonymous?: boolean): Promise<never> {
    anonymous ??= (
      await resolveConnectionHeaders(this.#connection, { anonymousWhenAuthorizationRequired: true })
    ).anonymous;
    if (!anonymous) {
      await this.#evictCachedToken();
    }
    await this.invalidateToolMetadata();
    await this.close();
    throw new ConnectionAuthorizationRequiredError(this.#connection.connectionName, {
      message: `Connection "${this.#connection.connectionName}" requires authorization (${reason}).`,
    });
  }

  async #evictCachedToken(): Promise<void> {
    const authorization = await resolveConnectionAuthorization(this.#connection);
    if (authorization === undefined) return;
    await evictScopedToken({
      authorization,
      connection: { url: this.#connection.url },
      instanceId: this.#connection.instanceId,
      scope: this.#connection.connectionName,
    });
  }
}

export const MCP_RESPONSE_PARSE_ERROR_MESSAGE = "Failed to parse server response";

function isMcpResponseParseError(error: unknown): boolean {
  for (const candidate of walkErrorChain(error)) {
    if (isObject(candidate) && candidate.message === MCP_RESPONSE_PARSE_ERROR_MESSAGE) {
      return true;
    }
  }
  return false;
}

function formatSanitizedMcpEndpoint(rawUrl: string): string | undefined {
  const parsed = URL.parse(rawUrl);
  if (parsed === null || parsed.origin === "null") return undefined;
  return parsed.origin;
}

export function isMcpAuthRequiredError(error: unknown): boolean {
  return readHttpStatus(error) === 401;
}

export const MCP_WWW_AUTHENTICATE_META_KEY = "mcp/www_authenticate";

export function isMcpAuthChallengeResult(result: unknown): boolean {
  if (!isObject(result) || result.isError !== true || !isObject(result._meta)) {
    return false;
  }
  const challenge = result._meta[MCP_WWW_AUTHENTICATE_META_KEY];
  if (typeof challenge === "string") return challenge.length > 0;
  return Array.isArray(challenge) && challenge.length > 0;
}

function isTransportFailure(error: unknown): boolean {
  if (error instanceof TypeError || readHttpStatus(error) !== undefined) return true;
  return isObject(error) && error.name === "MCPClientError" && error.code === undefined;
}

function readJsonRpcErrorCode(error: unknown): number | undefined {
  for (const candidate of walkErrorChain(error)) {
    if (!isObject(candidate)) continue;
    if (typeof candidate.code === "number") return candidate.code;
  }
  return undefined;
}

function isMcpHttpFallbackRetryableError(error: unknown): boolean {
  const status = readHttpStatus(error);
  return status === 400 || status === 404 || status === 405;
}

function isMcpSseTransportUnsupportedError(error: unknown): boolean {
  const status = readHttpStatus(error);
  return status === 404 || status === 405;
}

export function readHttpStatus(error: unknown): number | undefined {
  for (const candidate of walkErrorChain(error)) {
    if (!isObject(candidate)) {
      continue;
    }

    const status = readStatusField(candidate);
    if (status !== undefined) {
      return status;
    }

    const response = candidate.response;
    if (isObject(response)) {
      const responseStatus = readStatusField(response);
      if (responseStatus !== undefined) {
        return responseStatus;
      }
    }

    if (typeof candidate.message === "string") {
      const match = /\bHTTP\s+(\d{3})\b/u.exec(candidate.message);
      if (match?.[1] !== undefined) {
        return Number(match[1]);
      }
      const transportMatch = /\bTransport Error:\s*(\d{3})\b/u.exec(candidate.message);
      if (transportMatch?.[1] !== undefined) {
        return Number(transportMatch[1]);
      }
    }
  }

  return undefined;
}

function readStatusField(value: Record<string, unknown>): number | undefined {
  if (typeof value.status === "number") {
    return value.status;
  }
  if (typeof value.statusCode === "number") {
    return value.statusCode;
  }
  return undefined;
}

function* walkErrorChain(error: unknown): Generator<unknown> {
  let current: unknown = error;
  const seen = new Set<unknown>();

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    yield current;

    if (!isObject(current) || !("cause" in current)) {
      return;
    }
    current = current.cause;
  }
}

export async function resolveHeaders(
  connection: ResolvedConnectionDefinition,
): Promise<Record<string, string>> {
  const { headers } = await resolveConnectionHeaders(connection, {
    anonymousWhenAuthorizationRequired: false,
  });
  return headers;
}

interface ResolvedConnectionHeaders {
  readonly anonymous: boolean;
  readonly headers: Record<string, string>;
}

async function resolveConnectionHeaders(
  connection: ResolvedConnectionDefinition,
  options: { readonly anonymousWhenAuthorizationRequired: boolean },
): Promise<ResolvedConnectionHeaders> {
  const merged: Record<string, string> = {};
  let anonymous = false;
  const authorization = await resolveConnectionAuthorization(connection);

  if (authorization !== undefined) {
    try {
      const result = await resolveToken(connection, authorization);
      merged.Authorization = `Bearer ${result.token}`;
    } catch (error) {
      if (
        !options.anonymousWhenAuthorizationRequired ||
        !isConnectionAuthorizationRequiredError(error)
      ) {
        throw error;
      }
      anonymous = true;
    }
  }

  if (connection.headers !== undefined) {
    let context: ConnectionCallbackContext | undefined;
    const resolved = await resolveHeadersDefinition(
      connection.headers,
      () => (context ??= buildConnectionCallbackContext()),
    );
    for (const [key, value] of Object.entries(resolved)) {
      if (authorization !== undefined && key.toLowerCase() === "authorization") {
        throw new Error(
          `Connection "${connection.connectionName}" headers must not include an "Authorization" key when "authorization" is also provided.`,
        );
      }
      merged[key] = value;
    }
  }

  return { anonymous, headers: merged };
}

async function resolveToken(
  connection: ResolvedConnectionDefinition,
  authorization: Readonly<AuthorizationDefinition>,
) {
  return await resolveScopedToken({
    authorization,
    connection: { url: connection.url },
    instanceId: connection.instanceId,
    scope: connection.connectionName,
  });
}

async function resolveHeadersDefinition(
  headers: Readonly<HeadersDefinition>,
  getContext: () => ConnectionCallbackContext,
): Promise<Record<string, string>> {
  if (typeof headers === "function") {
    return { ...(await headers(getContext())) };
  }

  const result: Record<string, string> = {};
  const entries = Object.entries(headers);

  for (const [key, value] of entries) {
    result[key] = await resolveHeaderValue(value, getContext);
  }

  return result;
}

async function resolveHeaderValue(
  value: HeaderValue,
  getContext: () => ConnectionCallbackContext,
): Promise<string> {
  if (typeof value === "function") {
    return await value(getContext());
  }
  return await value;
}

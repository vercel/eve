import { ConnectionEventActions } from "#runtime/subscriptions/actions.js";
import type { ListToolsResult, MCPClient } from "#compiled/@ai-sdk/mcp/index.js";
import type { ToolSet } from "ai";

import {
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { holdCallerIdentity } from "#runtime/connections/identity-hold.js";
import type { McpToolCatalogCache } from "#runtime/connections/mcp-tool-catalog-cache.js";
import { evictScopedToken, resolveScopedToken } from "#runtime/connections/scoped-authorization.js";
import { resolveConnectionAuthorization } from "#runtime/connections/resolve-authorization.js";
import {
  buildConnectionCallbackContext,
  hasConnectionApproval,
} from "#runtime/connections/approval-scope.js";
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

interface McpToolCatalog {
  client?: MCPClient;
  readonly fromCache: boolean;
  readonly metadata: readonly ConnectionToolMetadata[];
  tools?: ToolSet;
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
  #toolsPromise: Promise<McpToolCatalog> | undefined;
  #catalog: McpToolCatalog | undefined;
  #catalogEpoch = 0;
  #connectedAnonymous = false;
  readonly #catalogCache: McpToolCatalogCache | undefined;
  #connection: ResolvedConnectionDefinition;
  #failed = false;
  #sessionExpired = false;
  readonly eventActions: ConnectionClient["eventActions"];

  constructor(
    connection: ResolvedConnectionDefinition,
    options?: { readonly catalogCache?: McpToolCatalogCache },
  ) {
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
    return this.#catalog?.fromCache === true;
  }

  async connect(): Promise<MCPClient> {
    if (this.#client !== undefined) {
      return this.#client;
    }

    if (this.#clientPromise !== undefined) {
      return this.#clientPromise;
    }

    const pending: Promise<MCPClient> = this.#createClient().then(
      async (client) => {
        if (this.#clientPromise !== pending) {
          await client.close().catch(() => {});
          throw new Error(
            `Connection "${this.#connection.connectionName}" was closed while connecting.`,
          );
        }
        this.#client = client;
        return client;
      },
      (error) => {
        if (this.#clientPromise === pending) this.#clientPromise = undefined;
        throw error;
      },
    );
    this.#clientPromise = pending;
    return await pending;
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
        this.#connectedAnonymous = resolved.anonymous;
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

  async getToolMetadata(options?: {
    readonly refresh?: boolean;
  }): Promise<readonly ConnectionToolMetadata[]> {
    const catalog =
      options?.refresh === true ? await this.#loadLiveTools(true) : await this.#getCatalog();
    return catalog.metadata;
  }

  async invalidateToolMetadata(): Promise<void> {
    this.#catalogEpoch += 1;
    this.#catalog = undefined;
    await this.#catalogCache?.invalidate(this.#connection);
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
      let catalog: McpToolCatalog | undefined = await this.#ensureToolCatalog(toolName);

      const resolvedArgs = await resolveProvidedArguments({
        args,
        callId: options.callId,
        connection: this.#connection,
        toolName,
      });

      result = await this.#retryExpiredSession(async () => {
        const preloaded = catalog;
        catalog = undefined;
        const execute = await this.#sdkTool(toolName, preloaded);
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
      if (this.#catalog?.fromCache === true) {
        const rpcCode = readJsonRpcErrorCode(error);
        if (rpcCode === -32601 || (rpcCode === -32602 && hasConnectionApproval())) {
          await this.invalidateToolMetadata();
        } else if (rpcCode === -32602) {
          await this.#reconcileCachedSchemaOnInvalidParams(this.#catalog.metadata);
        }
      }
      return await this.#rethrowClassified(error, options.abortSignal?.aborted === true);
    }
    if (isMcpAuthChallengeResult(result)) {
      return await this.#requireAuthorization(`the server asked for sign-in to call "${toolName}"`);
    }
    return result;
  }

  async #getCatalog(): Promise<McpToolCatalog> {
    if (this.#catalog !== undefined) return this.#catalog;
    if (this.#toolsPromise !== undefined) return await this.#toolsPromise;
    const epoch = this.#catalogEpoch;
    const cached = await this.#catalogCache?.read(this.#connection);
    if (this.#toolsPromise !== undefined) return await this.#toolsPromise;
    if (cached !== undefined) {
      const entry: McpToolCatalog = { fromCache: true, metadata: cached };
      if (this.#catalogEpoch === epoch) return (this.#catalog ??= entry);
      return this.#catalog ?? entry;
    }
    return await this.#loadLiveTools();
  }

  async #ensureToolCatalog(toolName: string): Promise<McpToolCatalog> {
    let catalog = await this.#getCatalog();
    if (!catalog.metadata.some((tool) => tool.name === toolName) && catalog.fromCache) {
      catalog = await this.#loadLiveTools(true);
    }
    if (!catalog.metadata.some((tool) => tool.name === toolName)) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
    return catalog;
  }

  async #sdkTool(toolName: string, preloaded?: McpToolCatalog) {
    let catalog = preloaded ?? (await this.#ensureToolCatalog(toolName));
    if (catalog.tools !== undefined && catalog.client !== this.#client) {
      catalog = await this.#ensureToolCatalog(toolName);
    }
    while (catalog.tools === undefined || catalog.client !== this.#client) {
      const client = await this.connect();
      if (this.#catalog === catalog) {
        catalog.client = client;
        catalog.tools = client.toolsFromDefinitions({
          tools: catalog.metadata as ListToolsResult["tools"],
        }) as ToolSet;
      } else {
        catalog = await this.#ensureToolCatalog(toolName);
      }
    }
    const execute = catalog.tools[toolName]?.execute;
    if (execute === undefined) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
    return execute;
  }

  async #retryExpiredSession<T>(
    operation: () => Promise<T>,
    options?: { readonly preserveToolsPromise?: boolean },
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!this.#sessionExpired) throw error;
      if (options?.preserveToolsPromise === true) {
        await this.#resetTransport();
      } else {
        await this.close();
      }
      return await operation();
    }
  }

  async #loadLiveTools(invalidate = false): Promise<McpToolCatalog> {
    if (hasConnectionApproval()) {
      if (invalidate) {
        await this.invalidateToolMetadata();
      }
      return await this.#fetchTools({ writeCache: false });
    }
    if (!invalidate && this.#catalog !== undefined && !this.#catalog.fromCache) {
      return this.#catalog;
    }
    if (this.#toolsPromise !== undefined) {
      return await this.#toolsPromise;
    }

    if (invalidate) {
      this.#catalogEpoch += 1;
      this.#catalog = undefined;
    }
    const epoch = this.#catalogEpoch;
    const pending = (async () => {
      if (invalidate) {
        await this.#catalogCache?.invalidate(this.#connection);
      }
      return await this.#fetchTools({ writeCache: true });
    })();
    this.#toolsPromise = pending;
    try {
      const loaded = await pending;
      if (this.#catalogEpoch === epoch) this.#catalog = loaded;
      return loaded;
    } finally {
      if (this.#toolsPromise === pending) {
        this.#toolsPromise = undefined;
      }
    }
  }

  async #fetchTools(options: { readonly writeCache: boolean }): Promise<McpToolCatalog> {
    try {
      return await this.#retryExpiredSession(() => this.#fetchToolsInner(options), {
        preserveToolsPromise: true,
      });
    } catch (error) {
      return await this.#rethrowClassified(error);
    }
  }

  async #reconcileCachedSchemaOnInvalidParams(
    previousMetadata: readonly ConnectionToolMetadata[],
  ): Promise<void> {
    const epoch = this.#catalogEpoch;
    try {
      const fresh = await this.#fetchToolsInner({ writeCache: false });
      if (this.#catalogEpoch !== epoch) return;
      this.#catalog = fresh;
      if (
        !this.#connectedAnonymous &&
        JSON.stringify(fresh.metadata) !== JSON.stringify(previousMetadata)
      ) {
        await this.#catalogCache?.write(this.#connection, fresh.metadata);
      }
    } catch {}
  }

  async #fetchToolsInner(options: { readonly writeCache: boolean }): Promise<McpToolCatalog> {
    const client = await this.connect();
    const listedTools = await this.#listAllTools(client);

    const providedArgumentNames = Object.keys(this.#connection.toolCall?.providedArguments ?? {});
    const projectedTools = listedTools.map((tool) => ({
      ...tool,
      inputSchema: omitProvidedArgumentsFromSchema(tool.inputSchema, providedArgumentNames),
    }));

    const tools = client.toolsFromDefinitions({ tools: projectedTools }) as ToolSet;

    const metadata: ConnectionToolMetadata[] = projectedTools.map((t) => ({
      ...(t.annotations !== undefined && { annotations: t.annotations as Record<string, unknown> }),
      description: t.description ?? "",
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
      name: t.name,
      ...("outputSchema" in t &&
        t.outputSchema !== undefined && {
          outputSchema: t.outputSchema as Record<string, unknown>,
        }),
    }));

    if (options.writeCache && !this.#connectedAnonymous && !hasConnectionApproval()) {
      await this.#catalogCache?.write(this.#connection, metadata);
    }

    return { client, fromCache: false, metadata, tools };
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

  async #resetTransport(): Promise<void> {
    try {
      await this.#client?.close();
    } finally {
      this.#client = undefined;
      this.#clientPromise = undefined;
      this.#connectedAnonymous = false;
      this.#failed = false;
      this.#sessionExpired = false;
    }
  }

  async close(): Promise<void> {
    this.#catalogEpoch += 1;
    this.#toolsPromise = undefined;
    this.#catalog = undefined;
    await this.#resetTransport();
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

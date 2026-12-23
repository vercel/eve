import { resolveEvePackageVersion } from "#instrumentation/setup-context.js";
import { ConnectionEventActions } from "#execution/subscriptions/actions.js";
import type { ListToolsResult, MCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

import {
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { holdCallerIdentity } from "#connections/runtime/identity-hold.js";
import type { McpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import {
  evictScopedToken,
  refetchScopedToken,
  resolveScopedToken,
} from "#connections/runtime/scoped-authorization.js";
import { resolveConnectionAuthorization } from "#connections/runtime/resolve-authorization.js";
import {
  buildConnectionCallbackContext,
  hasConnectionApproval,
} from "#connections/runtime/approval-scope.js";
import { isObject } from "#shared/guards.js";
import { readHttpStatus, walkErrorChain } from "#shared/error-status.js";
import { readTurnPrincipals } from "#context/turn-principals.js";
import {
  encodeForwardedPrincipalHeader,
  FORWARDED_PRINCIPAL_HEADER,
} from "#channel/mcp-forwarded-principal-header.js";
import {
  omitProvidedArgumentsFromSchema,
  resolveProvidedArguments,
} from "#connections/runtime/provided-arguments.js";
import {
  createMcpTraceFetch,
  withMcpToolCallSpan,
  withMcpToolsListSpan,
} from "#connections/runtime/mcp-tracing.js";
import type {
  AuthorizationDefinition,
  ConnectionCallbackContext,
  ConnectionClient,
  ConnectionToolExecuteOptions,
  ConnectionToolMetadata,
  HeadersDefinition,
  HeaderValue,
} from "#shared/connection-types.js";

import { sha256Base64Url } from "#shared/sha256.js";
import { McpSkillCache, readMcpSkill } from "./mcp-skills.js";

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
  #toolsPromise:
    | { readonly invalidated: boolean; readonly promise: Promise<McpToolCatalog> }
    | undefined;
  #catalog: McpToolCatalog | undefined;
  #catalogEpoch = 0;
  #skillEpoch = 0;
  #tokenRefreshes = 0;
  #skills: { key: string; cache: McpSkillCache } | undefined;
  readonly #catalogCache: McpToolCatalogCache | undefined;
  #connection: ResolvedConnectionDefinition;
  #failed = false;
  #sessionExpired = false;
  #transportKind: "http" | "sse" | undefined;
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
        resolveEvePackageVersion(),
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

  get canRefreshConnection(): boolean {
    return this.#transportKind !== "sse";
  }

  hasConnection(connection: ResolvedConnectionDefinition): boolean {
    return this.#connection === connection;
  }

  setConnection(connection: ResolvedConnectionDefinition): void {
    if (this.#connection === connection) return;
    if (
      !connection.skills ||
      !connection.instanceId ||
      connection.instanceId !== this.#connection.instanceId ||
      connection.url !== this.#connection.url
    )
      this.#skills = undefined;
    this.#connection = connection;
    this.#skillEpoch += 1;
    this.#catalogEpoch += 1;
    this.#catalog = undefined;
    this.#toolsPromise = undefined;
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
    const { headers } = await resolveConnectionHeaders(this.#connection, {
      anonymousWhenAuthorizationRequired: true,
    });
    const url = this.#connection.url;
    const fetch = createMcpTraceFetch({
      connectionName: this.#connection.connectionName,
      fetcher: this.#authorizedFetch(Object.keys(headers)),
      getProtocolVersion: () => this.#client?.initializeResult?.protocolVersion,
    });

    const { createMCPClient } = await import("@ai-sdk/mcp");
    const version = resolveEvePackageVersion();
    try {
      const client = await createMCPClient({
        clientName: "eve",
        protocolVersionDiscovery: this.#connection.protocolVersionDiscovery,
        transport: { fetch, headers, type: "http", url },
        version,
      });
      this.#transportKind = "http";
      return client;
    } catch (error) {
      if (!isMcpHttpFallbackRetryableError(error)) {
        throw error;
      }
      try {
        const client = await createMCPClient({
          clientName: "eve",
          protocolVersionDiscovery: this.#connection.protocolVersionDiscovery,
          transport: { fetch, headers, type: "sse", url },
          version,
        });
        this.#transportKind = "sse";
        return client;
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
    const managedHeaderNames = new Set(connectionHeaderNames);
    return async (request, init) => {
      const resolve = (rejectedToken?: string) =>
        resolveConnectionHeaders(this.#connection, {
          anonymousWhenAuthorizationRequired: true,
          ...(rejectedToken !== undefined && { rejectedToken }),
        });
      const send = async (resolved: ResolvedConnectionHeaders) => {
        const headers = new Headers(init?.headers);
        for (const name of managedHeaderNames) headers.delete(name);
        for (const [name, value] of Object.entries(resolved.headers)) {
          managedHeaderNames.add(name);
          headers.set(name, value);
        }
        const scope = hasConnectionApproval() ? undefined : this.#skills;
        if (scope && scope.key !== this.#skillKey(resolved)) this.#skills = undefined;
        const response = await fetcher(request, { ...init, headers });
        if (scope && this.#skills === scope && (response.status === 401 || response.status === 403))
          this.#skills = undefined;
        if (response.status === 404 && headers.has("mcp-session-id")) this.#sessionExpired = true;
        return response;
      };

      const resolved = await resolve();
      const response = await send(resolved);
      if (
        response.status !== 401 ||
        resolved.anonymous ||
        resolved.token === undefined ||
        this.#connection.authorization === undefined ||
        init?.signal?.aborted
      ) {
        return await checkAuthorizationResponse(response, resolved.anonymous);
      }

      const refreshed = await resolve(resolved.token);
      this.#tokenRefreshes += 1;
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

  #skillKey(resolved: ResolvedConnectionHeaders): string | undefined {
    if (resolved.anonymous) return undefined;
    const { connectionName, instanceId, url, forwardPrincipal } = this.#connection;
    const principals = readTurnPrincipals();
    if (forwardPrincipal) {
      if (!principals) return undefined;
      holdCallerIdentity(connectionName);
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(resolved.headers)) headers.set(key, value);
    return sha256Base64Url(
      JSON.stringify([connectionName, instanceId, url, forwardPrincipal, principals, [...headers]]),
    );
  }

  async #skillCache(): Promise<McpSkillCache> {
    if (hasConnectionApproval()) return new McpSkillCache();
    const connection = this.#connection;
    const epoch = this.#skillEpoch;
    const resolved = await resolveConnectionHeaders(connection, {
      anonymousWhenAuthorizationRequired: true,
    });
    if (epoch !== this.#skillEpoch) throw new Error("MCP connection changed while loading skills.");
    const key = this.#skillKey(resolved);
    if (!key) this.#skills = undefined;
    else if (this.#skills?.key !== key) this.#skills = { key, cache: new McpSkillCache() };
    return this.#skills?.cache ?? new McpSkillCache();
  }

  async listSkills() {
    if (!this.#connection.skills) return [];
    const signal = AbortSignal.timeout(this.#connection.listingTimeoutMs ?? 10_000);
    try {
      return await this.#retryExpiredSession(async () => {
        const client = await this.connect();
        const epoch = this.#skillEpoch;
        const cache = await this.#skillCache();
        return await cache.list(client, signal, () => {
          if (epoch !== this.#skillEpoch)
            throw new Error("MCP credentials changed during skill discovery. Search again.");
          return this.#skills?.cache === cache;
        });
      });
    } catch (error) {
      return await this.#rethrowClassified(error, signal.aborted);
    }
  }

  async readSkill(
    name: string,
    path: string | undefined,
    abortSignal: AbortSignal,
  ): Promise<string> {
    if (!this.#connection.skills) throw new Error("MCP skills are disabled.");
    const signal = AbortSignal.any([
      abortSignal,
      AbortSignal.timeout(this.#connection.listingTimeoutMs ?? 10_000),
    ]);
    try {
      return await this.#retryExpiredSession(async () => {
        const client = await this.connect();
        const epoch = this.#skillEpoch;
        for (let attempt = 0; attempt < 2; attempt++) {
          const cache = await this.#skillCache();
          const refreshes = this.#tokenRefreshes;
          const text = await readMcpSkill(
            client,
            name,
            path,
            signal,
            cache,
            () => this.#skills?.cache === cache,
          );
          if (epoch !== this.#skillEpoch)
            throw new Error("MCP connection changed while loading skills.");
          if (text !== undefined && refreshes === this.#tokenRefreshes) return text;
        }
        throw new Error("MCP credentials changed repeatedly while loading a skill.");
      });
    } catch (error) {
      return await this.#rethrowClassified(error, signal.aborted);
    }
  }

  async invalidateToolMetadata(): Promise<void> {
    this.#skillEpoch += 1;
    this.#skills = undefined;
    await this.#invalidateToolCatalog();
  }

  async #invalidateToolCatalog(): Promise<void> {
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
        if (options.onProgress !== undefined) {
          const client = await this.#connectedClient(toolName, preloaded);
          if (typeof client.callTool === "function") {
            const onProgress = options.onProgress;
            return await withMcpToolCallSpan({
              arguments: args,
              connectionName: this.#connection.connectionName,
              execute: async () => {
                options.abortSignal?.throwIfAborted();
                return await client.callTool({
                  arguments: resolvedArgs as Record<string, unknown>,
                  name: toolName,
                  options: {
                    onProgress: (event) => {
                      onProgress({
                        ...(event.message !== undefined && { message: event.message }),
                        progress: event.progress,
                        ...(event.total !== undefined && { total: event.total }),
                      });
                    },
                    signal: options.abortSignal,
                  },
                });
              },
              protocolVersion: this.#client?.initializeResult?.protocolVersion,
              toolName,
            });
          }
        }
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
          await this.#invalidateToolCatalog();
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
    if (this.#toolsPromise !== undefined) return await this.#toolsPromise.promise;
    const epoch = this.#catalogEpoch;
    const cached = await this.#catalogCache?.read(this.#connection);
    const inFlight = this.#toolsPromise as
      | { readonly invalidated: boolean; readonly promise: Promise<McpToolCatalog> }
      | undefined;
    if (inFlight !== undefined) return await inFlight.promise;
    if (cached !== undefined && this.#catalogEpoch === epoch) {
      return (this.#catalog ??= { fromCache: true, metadata: cached });
    }
    if (this.#catalog !== undefined) return this.#catalog;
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

  async #connectedClient(toolName: string, preloaded?: McpToolCatalog): Promise<MCPClient> {
    let catalog = preloaded ?? (await this.#ensureToolCatalog(toolName));
    if (catalog.client !== undefined && catalog.client !== this.#client) {
      catalog = await this.#ensureToolCatalog(toolName);
    }
    while (catalog.client === undefined || catalog.client !== this.#client) {
      const client = await this.connect();
      if (this.#catalog === catalog) {
        catalog.client = client;
      } else {
        catalog = await this.#ensureToolCatalog(toolName);
      }
    }
    return catalog.client;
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
        await this.#invalidateToolCatalog();
      }
      return await this.#fetchTools({ writeCache: false });
    }
    if (!invalidate && this.#catalog !== undefined && !this.#catalog.fromCache) {
      return this.#catalog;
    }
    if (this.#toolsPromise !== undefined && (!invalidate || this.#toolsPromise.invalidated)) {
      return await this.#toolsPromise.promise;
    }

    if (invalidate) {
      this.#catalogEpoch += 1;
      this.#catalog = undefined;
    }
    const epoch = this.#catalogEpoch;
    const pending = {
      invalidated: invalidate,
      promise: (async () => {
        if (invalidate) {
          await this.#catalogCache?.invalidate(this.#connection);
        }
        return await this.#fetchTools({ epoch, writeCache: true });
      })(),
    };
    this.#toolsPromise = pending;
    try {
      const loaded = await pending.promise;
      if (this.#catalogEpoch === epoch) this.#catalog = loaded;
      return loaded;
    } finally {
      if (this.#toolsPromise === pending) {
        this.#toolsPromise = undefined;
      }
    }
  }

  async #fetchTools(options: {
    readonly epoch?: number;
    readonly writeCache: boolean;
  }): Promise<McpToolCatalog> {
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
        this.#catalogCache !== undefined &&
        JSON.stringify(fresh.metadata) !== JSON.stringify(previousMetadata) &&
        !(await isAnonymousAuthorization(this.#connection))
      ) {
        await this.#catalogCache.write(this.#connection, fresh.metadata);
      }
    } catch {}
  }

  async #fetchToolsInner(options: {
    readonly epoch?: number;
    readonly writeCache: boolean;
  }): Promise<McpToolCatalog> {
    const client = await this.connect();
    const skillsOnly =
      this.#connection.skills && client.initializeResult?.capabilities.tools === undefined;
    const listedTools = skillsOnly ? [] : await this.#listAllTools(client);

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

    if (
      options.writeCache &&
      (options.epoch === undefined || this.#catalogEpoch === options.epoch) &&
      this.#catalogCache !== undefined &&
      !hasConnectionApproval() &&
      !(await isAnonymousAuthorization(this.#connection)) &&
      (options.epoch === undefined || this.#catalogEpoch === options.epoch)
    ) {
      await this.#catalogCache.write(this.#connection, metadata);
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

      cursor = listResult.nextCursor ?? undefined;
      if (cursor === undefined) return [...listedTools.values()];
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
      this.#failed = false;
      this.#sessionExpired = false;
      this.#transportKind = undefined;
    }
  }

  async close(): Promise<void> {
    this.#skillEpoch += 1;
    this.#skills = undefined;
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
  readonly token?: string;
}

async function resolveConnectionHeaders(
  connection: ResolvedConnectionDefinition,
  options: {
    readonly anonymousWhenAuthorizationRequired: boolean;
    readonly rejectedToken?: string;
  },
): Promise<ResolvedConnectionHeaders> {
  const merged: Record<string, string> = {};
  let anonymous = false;
  let token: string | undefined;
  const authorization = await resolveConnectionAuthorization(connection);

  if (authorization !== undefined) {
    try {
      const result =
        options.rejectedToken !== undefined
          ? await refetchScopedToken(
              {
                authorization,
                connection: { url: connection.url },
                instanceId: connection.instanceId,
                scope: connection.connectionName,
              },
              options.rejectedToken,
            )
          : await resolveToken(connection, authorization);
      token = result.token;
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

  return { anonymous, headers: merged, ...(token !== undefined && { token }) };
}

async function isAnonymousAuthorization(
  connection: ResolvedConnectionDefinition,
): Promise<boolean> {
  const authorization = await resolveConnectionAuthorization(connection);
  if (authorization === undefined) {
    return false;
  }
  try {
    await resolveToken(connection, authorization);
    return false;
  } catch (error) {
    if (isConnectionAuthorizationRequiredError(error)) {
      return true;
    }
    throw error;
  }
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

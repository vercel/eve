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
  connectionRequestScope,
  currentConnectionApproval,
  hasConnectionApproval,
  withConnectionApprovalScope,
} from "#connections/runtime/approval-scope.js";
import type { ApprovedCall } from "#tools/definition.js";
import { isObject } from "#shared/guards.js";
import { sha256Base64Url } from "#shared/sha256.js";
import { waitWithSignal } from "#shared/wait-with-signal.js";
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

import { listMcpSkills, readMcpSkill, type SkillManifest } from "./mcp-skills.js";
import { McpSkillCache } from "./mcp-skill-cache.js";

const MAX_TOOL_LIST_PAGES = 100;

interface McpToolCatalog {
  client?: MCPClient;
  readonly fromCache: boolean;
  readonly metadata: readonly ConnectionToolMetadata[];
  tools?: ToolSet;
}

interface McpTransport {
  active: number;
  client?: MCPClient;
  credentials?: string;
  kind?: "http" | "sse";
  retired: boolean;
}

interface McpRequest {
  readonly signal?: AbortSignal;
  allowTransportRefresh: boolean;
  headers: ResolvedConnectionHeaders;
}

interface McpSentBearer {
  digest: string | undefined;
}

class McpSessionExpiredError extends Error {
  readonly statusCode = 404;
  readonly transport: McpTransport;

  constructor(transport: McpTransport) {
    super("MCP HTTP request failed (HTTP 404): session expired.");
    this.transport = transport;
  }
}

class McpUnauthorizedError extends Error {
  readonly statusCode = 401;
  readonly anonymous: boolean;
  readonly bearerDigest: string | undefined;
  readonly transport: McpTransport;

  constructor(resolved: ResolvedConnectionHeaders, transport: McpTransport) {
    super("MCP HTTP request failed (HTTP 401).");
    this.anonymous = resolved.anonymous;
    this.bearerDigest = bearerDigest(resolved);
    this.transport = transport;
  }
}

function bearerDigest(resolved: ResolvedConnectionHeaders): string | undefined {
  if (resolved.anonymous || resolved.token === undefined) return undefined;
  return sha256Base64Url(resolved.token);
}

async function checkAuthorizationResponse(
  response: Response,
  resolved: ResolvedConnectionHeaders,
  transport: McpTransport,
): Promise<Response> {
  if (response.status === 401) {
    await response.body?.cancel();
    throw new McpUnauthorizedError(resolved, transport);
  }
  return response;
}

export class McpConnectionClient implements ConnectionClient {
  #clientPromise: Promise<MCPClient> | undefined;
  #toolsPromise:
    | { readonly invalidated: boolean; readonly promise: Promise<McpToolCatalog> }
    | undefined;
  #catalog: McpToolCatalog | undefined;
  #catalogEpoch = 0;
  #skills: { key: string; cache: McpSkillCache<SkillManifest> } | undefined;
  readonly #request = connectionRequestScope<McpRequest>();
  readonly #sentBearer = connectionRequestScope<McpSentBearer>();
  readonly #catalogCache: McpToolCatalogCache | undefined;
  #connection: ResolvedConnectionDefinition;
  #failed = false;
  #transport: McpTransport | undefined;
  readonly #transports = new Set<McpTransport>();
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
    return this.#transport?.kind !== "sse";
  }

  get #credentialBound(): boolean {
    return this.#connection.credentialBoundSessions === true;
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
    this.#catalogEpoch += 1;
    this.#catalog = undefined;
    this.#toolsPromise = undefined;
  }

  async connect(): Promise<MCPClient> {
    if (this.#clientPromise !== undefined) {
      return await this.#clientPromise;
    }

    const transport: McpTransport = { active: 0, retired: false };
    this.#transport = transport;
    this.#transports.add(transport);
    const pending: Promise<MCPClient> = this.#createClient(transport).then(
      async (client) => {
        if (!this.#transports.has(transport)) {
          await client.close().catch(() => {});
          throw new Error(
            `Connection "${this.#connection.connectionName}" was closed while connecting.`,
          );
        }
        transport.client = client;
        return client;
      },
      (error: unknown) => {
        this.#transports.delete(transport);
        if (this.#transport === transport) {
          this.#transport = undefined;
          this.#clientPromise = undefined;
        }
        throw error;
      },
    );
    this.#clientPromise = pending;
    return await pending;
  }

  async #createClient(transport: McpTransport): Promise<MCPClient> {
    const initial =
      this.#request.current()?.headers ??
      (await resolveConnectionHeaders(this.#connection, {
        anonymousWhenAuthorizationRequired: true,
      }));
    const { headers } = initial;
    const url = this.#connection.url;
    const fetch = createMcpTraceFetch({
      connectionName: this.#connection.connectionName,
      fetcher: this.#authorizedFetch(initial, transport),
      getProtocolVersion: () => transport.client?.initializeResult?.protocolVersion,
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
      transport.kind = "http";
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
        transport.kind = "sse";
        return client;
      } catch (fallbackError) {
        if (isMcpSseTransportUnsupportedError(fallbackError)) {
          throw error;
        }
        throw fallbackError;
      }
    }
  }

  #authorizedFetch(initial: ResolvedConnectionHeaders, transport: McpTransport): typeof fetch {
    const fetcher = this.#forwardingFetch() ?? globalThis.fetch;
    const managedHeaderNames = new Set(Object.keys(initial.headers));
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
        if (transport.credentials && transport.credentials !== this.#credentialScope(resolved)) {
          throw new McpSessionExpiredError(transport);
        }
        const sent = init?.method === "GET" ? undefined : this.#sentBearer.current();
        if (sent !== undefined) sent.digest = bearerDigest(resolved);
        const response = await fetcher(request, { ...init, headers });
        if (response.status === 404 && headers.has("mcp-session-id")) {
          await response.body?.cancel();
          throw new McpSessionExpiredError(transport);
        }
        if (
          response.ok &&
          (response.headers.has("mcp-session-id") ||
            transport.kind === "sse" ||
            init?.method === "GET")
        ) {
          if (this.#credentialBound) transport.credentials ??= this.#credentialScope(resolved);
        }
        return response;
      };

      const scope = this.#request.current();
      const initializing = this.#credentialBound && transport.client === undefined;
      const resolved = scope?.headers ?? (initializing ? initial : await resolve());
      const response = await send(resolved);
      if (
        scope?.allowTransportRefresh === false ||
        response.status !== 401 ||
        resolved.anonymous ||
        resolved.token === undefined ||
        this.#connection.authorization === undefined ||
        init?.signal?.aborted
      ) {
        return await checkAuthorizationResponse(response, resolved, transport);
      }

      const refreshed = await resolve(resolved.token);
      if (refreshed.anonymous) {
        return await checkAuthorizationResponse(response, refreshed, transport);
      }
      await response.body?.cancel();
      if (scope !== undefined) {
        scope.headers = refreshed;
        scope.allowTransportRefresh = false;
      }
      return await checkAuthorizationResponse(await send(refreshed), refreshed, transport);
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

  #credentialScope(resolved: ResolvedConnectionHeaders): string {
    const headers = new Headers();
    for (const [key, value] of Object.entries(resolved.headers)) headers.set(key, value);
    return sha256Base64Url(
      JSON.stringify([this.#connection.instanceId, readTurnPrincipals(), [...headers]]),
    );
  }

  async #skillOperation<T>(
    signal: AbortSignal,
    run: (cache: McpSkillCache<SkillManifest>) => Promise<T>,
  ): Promise<T> {
    const connection = this.#connection;
    let rejectedToken: string | undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (connection.forwardPrincipal) holdCallerIdentity(connection.connectionName);
        const headers = await resolveConnectionHeaders(connection, {
          anonymousWhenAuthorizationRequired: rejectedToken === undefined,
          rejectedToken,
        });
        if (connection !== this.#connection)
          throw new Error("MCP connection changed during skill retrieval.");
        const cache = this.#skillCache(headers);
        try {
          return await this.#request.run({ headers, signal, allowTransportRefresh: false }, () =>
            run(cache),
          );
        } catch (error) {
          if (
            this.#skills?.cache === cache &&
            (isMcpAuthRequiredError(error) || readHttpStatus(error) === 403)
          )
            this.#skills = undefined;
          if (rejectedToken !== undefined || !headers.token || !isMcpAuthRequiredError(error))
            throw error;
          rejectedToken = headers.token;
        }
      }
    } catch (error) {
      return await this.#rethrowClassified(error, signal.aborted);
    }
  }

  #skillCache(headers: ResolvedConnectionHeaders): McpSkillCache<SkillManifest> {
    if (
      headers.anonymous ||
      hasConnectionApproval() ||
      (this.#connection.forwardPrincipal && !readTurnPrincipals())
    )
      return new McpSkillCache();
    const key = this.#credentialScope(headers);
    if (this.#skills?.key !== key) this.#skills = { key, cache: new McpSkillCache() };
    return this.#skills.cache;
  }

  async listSkills() {
    if (!this.#connection.skills) return [];
    const signal = AbortSignal.timeout(this.#connection.listingTimeoutMs ?? 10_000);
    return await this.#skillOperation(signal, (cache) =>
      cache.list(() => this.#retryExpiredSession((client) => listMcpSkills(client, signal))),
    );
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
    return await this.#skillOperation(signal, (cache) =>
      this.#retryExpiredSession((client) => readMcpSkill(client, name, path, signal, cache)),
    );
  }

  async invalidateToolMetadata(): Promise<void> {
    this.#skills = undefined;
    await this.#invalidateTools();
  }

  async #invalidateTools(): Promise<void> {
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
    const approval = options.approval ?? currentConnectionApproval();
    return await withConnectionApprovalScope(approval, async () => {
      let result: unknown;
      let transport: McpTransport | undefined;
      const sentBearer: McpSentBearer = { digest: undefined };
      try {
        const catalog = await this.#ensureToolCatalog(toolName, approval);

        const resolvedArgs = await resolveProvidedArguments({
          ...(approval !== undefined && { approval }),
          args,
          callId: options.callId,
          connection: this.#connection,
          toolName,
        });

        result = await this.#retryExpiredSession((client, active) => {
          transport = active;
          sentBearer.digest = undefined;
          return this.#sentBearer.run(sentBearer, () =>
            this.#callTool(toolName, args, resolvedArgs, options, client, catalog),
          );
        });
      } catch (error) {
        if (this.#catalog?.fromCache === true) {
          const rpcCode = readJsonRpcErrorCode(error);
          if (rpcCode === -32601 || (rpcCode === -32602 && approval !== undefined)) {
            await this.#invalidateTools();
          } else if (rpcCode === -32602) {
            await this.#reconcileCachedSchemaOnInvalidParams(this.#catalog.metadata);
          }
        }
        return await this.#rethrowClassified(error, options.abortSignal?.aborted === true);
      }
      if (isMcpAuthChallengeResult(result)) {
        return await this.#requireAuthorization(
          `the server asked for sign-in to call "${toolName}"`,
          undefined,
          transport,
          sentBearer.digest,
        );
      }
      return result;
    });
  }

  async #callTool(
    toolName: string,
    args: unknown,
    resolvedArgs: unknown,
    options: ConnectionToolExecuteOptions,
    client: MCPClient,
    catalog: McpToolCatalog,
  ): Promise<unknown> {
    const onProgress = options.onProgress;
    if (onProgress !== undefined && typeof client.callTool === "function") {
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
        protocolVersion: client.initializeResult?.protocolVersion,
        toolName,
      });
    }
    const execute = this.#sdkTool(toolName, client, catalog);
    return await withMcpToolCallSpan({
      arguments: args,
      connectionName: this.#connection.connectionName,
      execute: async () =>
        await execute(resolvedArgs, { abortSignal: options.abortSignal } as never),
      protocolVersion: client.initializeResult?.protocolVersion,
      toolName,
    });
  }

  async #getCatalog(approval?: ApprovedCall): Promise<McpToolCatalog> {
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
    return await this.#loadLiveTools(false, approval);
  }

  async #ensureToolCatalog(toolName: string, approval?: ApprovedCall): Promise<McpToolCatalog> {
    let catalog = await this.#getCatalog(approval);
    if (!catalog.metadata.some((tool) => tool.name === toolName) && catalog.fromCache) {
      catalog = await this.#loadLiveTools(true, approval);
    }
    if (!catalog.metadata.some((tool) => tool.name === toolName)) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
    return catalog;
  }

  #sdkTool(toolName: string, client: MCPClient, catalog: McpToolCatalog) {
    if (catalog.tools === undefined || catalog.client !== client) {
      catalog.client = client;
      catalog.tools = client.toolsFromDefinitions({
        tools: catalog.metadata as ListToolsResult["tools"],
      }) as ToolSet;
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
    operation: (client: MCPClient, transport: McpTransport) => Promise<T>,
  ): Promise<T> {
    if (!this.#credentialBound || this.#request.current() !== undefined) {
      return await this.#runOnTransport(operation);
    }
    const headers = await resolveConnectionHeaders(this.#connection, {
      anonymousWhenAuthorizationRequired: true,
    });
    return await this.#request.run({ allowTransportRefresh: true, headers }, () =>
      this.#runOnTransport(operation),
    );
  }

  async #runOnTransport<T>(
    operation: (client: MCPClient, transport: McpTransport) => Promise<T>,
  ): Promise<T> {
    const request = this.#request.current();
    let retried = false;
    for (;;) {
      request?.signal?.throwIfAborted();
      const credentials = request && this.#credentialScope(request.headers);
      const prior = this.#transport;
      const replaced =
        prior?.credentials && credentials && prior.credentials !== credentials ? prior : undefined;
      if (replaced !== undefined) this.#retireTransport(replaced);
      const pending = this.connect();
      const transport = this.#transport;
      if (transport === undefined) throw new Error("MCP transport is unavailable.");
      if (replaced !== undefined) transport.credentials = credentials;
      transport.active += 1;
      try {
        const client = await waitWithSignal(pending, request?.signal);
        if (credentials && transport.credentials && transport.credentials !== credentials) continue;
        return await operation(client, transport);
      } catch (error) {
        const expired = [...walkErrorChain(error)].find(
          (candidate) => candidate instanceof McpSessionExpiredError,
        );
        if (retried || expired === undefined) throw error;
        retried = true;
        this.#retireTransport(expired.transport);
      } finally {
        transport.active -= 1;
        if (replaced !== undefined) await this.#closeRetiredTransport(replaced);
        await this.#closeRetiredTransport(transport);
      }
    }
  }

  async #loadLiveTools(invalidate = false, approval?: ApprovedCall): Promise<McpToolCatalog> {
    const activeApproval = approval ?? currentConnectionApproval();
    if (activeApproval !== undefined) {
      if (invalidate) {
        await this.#invalidateTools();
      }
      return await this.#fetchTools({ approval: activeApproval, writeCache: false });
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
    readonly approval?: ApprovedCall;
    readonly epoch?: number;
    readonly writeCache: boolean;
  }): Promise<McpToolCatalog> {
    try {
      return await this.#retryExpiredSession((client) => this.#fetchToolsInner(options, client));
    } catch (error) {
      return await this.#rethrowClassified(error);
    }
  }

  async #reconcileCachedSchemaOnInvalidParams(
    previousMetadata: readonly ConnectionToolMetadata[],
  ): Promise<void> {
    const epoch = this.#catalogEpoch;
    try {
      const fresh = await this.#retryExpiredSession((client) =>
        this.#fetchToolsInner({ writeCache: false }, client),
      );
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

  async #fetchToolsInner(
    options: {
      readonly approval?: ApprovedCall;
      readonly epoch?: number;
      readonly writeCache: boolean;
    },
    client: MCPClient,
  ): Promise<McpToolCatalog> {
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
      options.approval === undefined &&
      !(await isAnonymousAuthorization(this.#connection)) &&
      (options.epoch === undefined || this.#catalogEpoch === options.epoch)
    ) {
      await this.#catalogCache.write(this.#connection, metadata, { approval: options.approval });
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

  #retireTransport(transport: McpTransport): void {
    transport.retired = true;
    if (this.#transport !== transport) return;
    this.#failed = false;
    this.#clientPromise = undefined;
    this.#transport = undefined;
    this.#catalog = undefined;
  }

  async #closeRetiredTransport(transport: McpTransport): Promise<void> {
    if (!transport.retired || transport.active !== 0 || !this.#transports.delete(transport)) return;
    try {
      await transport.client?.close();
    } catch {}
  }

  async close(): Promise<void> {
    this.#skills = undefined;
    this.#catalogEpoch += 1;
    this.#toolsPromise = undefined;
    this.#catalog = undefined;
    this.#clientPromise = undefined;
    this.#transport = undefined;
    this.#failed = false;
    const transports = [...this.#transports];
    this.#transports.clear();
    await Promise.all(transports.map(async (transport) => await transport.client?.close()));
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
      if (!aborted && isTransportFailure(error)) this.#failed = true;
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
      requestError?.transport,
      requestError?.bearerDigest,
    );
  }

  async #requireAuthorization(
    reason: string,
    anonymous?: boolean,
    transport = this.#transport,
    rejectedBearer?: string,
  ): Promise<never> {
    anonymous ??= (
      await resolveConnectionHeaders(this.#connection, { anonymousWhenAuthorizationRequired: true })
    ).anonymous;
    if (transport === this.#transport) {
      if (transport !== undefined) this.#retireTransport(transport);
      this.#toolsPromise = undefined;
      await this.invalidateToolMetadata();
      if (!anonymous) await this.#evictCachedToken();
      if (transport !== undefined) await this.#closeRetiredTransport(transport);
    } else if (
      !anonymous &&
      rejectedBearer !== undefined &&
      (await this.#evictCachedToken(rejectedBearer))
    ) {
      this.#toolsPromise = undefined;
      await this.invalidateToolMetadata();
    }
    throw new ConnectionAuthorizationRequiredError(this.#connection.connectionName, {
      message: `Connection "${this.#connection.connectionName}" requires authorization (${reason}).`,
    });
  }

  async #evictCachedToken(bearer?: string): Promise<boolean> {
    const authorization = await resolveConnectionAuthorization(this.#connection);
    if (authorization === undefined) return false;
    return await evictScopedToken(
      {
        authorization,
        connection: { url: this.#connection.url },
        instanceId: this.#connection.instanceId,
        scope: this.#connection.connectionName,
      },
      bearer === undefined ? undefined : (token) => sha256Base64Url(token) === bearer,
    );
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
  approval?: ApprovedCall,
): Promise<Record<string, string>> {
  const { headers } = await resolveConnectionHeaders(connection, {
    anonymousWhenAuthorizationRequired: false,
    ...(approval !== undefined && { approval }),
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
    readonly approval?: ApprovedCall;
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
      () => (context ??= buildConnectionCallbackContext(options.approval)),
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

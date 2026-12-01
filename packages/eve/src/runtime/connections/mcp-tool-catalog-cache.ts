import { createHash } from "node:crypto";

import { type AlsContext, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { SessionKey, type Session } from "#context/keys.js";
import { entryVersions, readDefinitionsState, slotsOf } from "#definitions/state.js";
import { holdCallerIdentity } from "#runtime/connections/identity-hold.js";
import { principalKey, resolveConnectionPrincipal } from "#runtime/connections/principal.js";
import { resolveConnectionAuthorization } from "#runtime/connections/resolve-authorization.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ConnectionToolMetadata, HeadersDefinition } from "#shared/connection-types.js";

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 256;
const MAX_SESSION_CATALOG_ENTRIES = 16;
const MAX_SESSION_CATALOG_BYTES = 256 * 1024;
const MAX_SESSION_CATALOG_ENTRY_BYTES = 128 * 1024;

export interface SessionMcpToolCatalogEntry {
  readonly cachedAt: number;
  readonly key: string;
  readonly tools: readonly ConnectionToolMetadata[];
}

export const McpToolCatalogKey = new ContextKey<
  Readonly<Record<string, SessionMcpToolCatalogEntry>>
>("eve.mcpToolCatalog");

interface CacheEntry {
  readonly cachedAt: number;
  readonly expiresAt: number;
  readonly metadata: readonly ConnectionToolMetadata[];
}

export class McpToolCatalogCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #invalidatedAt = new Map<string, number>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(
    options: {
      readonly maxEntries?: number;
      readonly now?: () => number;
      readonly ttlMs?: number;
    } = {},
  ) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  now(): number {
    return this.#now();
  }

  get(key: string): readonly ConnectionToolMetadata[] | undefined {
    return this.getEntry(key)?.metadata;
  }

  getEntry(
    key: string,
  ):
    | { readonly cachedAt: number; readonly metadata: readonly ConnectionToolMetadata[] }
    | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return { cachedAt: entry.cachedAt, metadata: entry.metadata };
  }

  set(key: string, metadata: readonly ConnectionToolMetadata[], cachedAt = this.#now()): void {
    const expiresAt = cachedAt + this.#ttlMs;
    if (expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return;
    }
    this.#invalidatedAt.delete(key);
    this.#entries.delete(key);
    this.#entries.set(key, { cachedAt, expiresAt, metadata });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.#entries.delete(key);
    const now = this.#now();
    this.#invalidatedAt.delete(key);
    this.#invalidatedAt.set(key, now);
    while (this.#invalidatedAt.size > this.#maxEntries) {
      const oldest = this.#invalidatedAt.keys().next().value;
      if (oldest === undefined) break;
      this.#invalidatedAt.delete(oldest);
    }
  }

  isInvalidated(key: string, cachedAt: number): boolean {
    const invalidatedAt = this.#invalidatedAt.get(key);
    if (invalidatedAt === undefined) return false;
    if (invalidatedAt + this.#ttlMs <= this.#now()) {
      this.#invalidatedAt.delete(key);
      return false;
    }
    return cachedAt <= invalidatedAt;
  }

  clear(): void {
    this.#entries.clear();
    this.#invalidatedAt.clear();
  }
}

export const mcpToolCatalogCache = new McpToolCatalogCache();

export async function readCachedMcpToolMetadata(
  cache: McpToolCatalogCache,
  connection: ResolvedConnectionDefinition,
): Promise<readonly ConnectionToolMetadata[] | undefined> {
  const ctx = contextStorage.getStore();
  if (ctx === undefined) return undefined;
  const key = await resolveMcpToolCatalogKey(connection, ctx);
  if (key === undefined) return undefined;

  const now = cache.now();
  const inProcess = cache.getEntry(key);
  if (inProcess !== undefined) {
    const existingSession = readSessionCatalog(
      ctx,
      connection.connectionName,
      key,
      cache.ttlMs,
      now,
    );
    if (existingSession === undefined || existingSession.cachedAt < inProcess.cachedAt) {
      writeSessionCatalog(
        ctx,
        connection.connectionName,
        key,
        inProcess.metadata,
        cache.ttlMs,
        inProcess.cachedAt,
        now,
      );
    }
    return inProcess.metadata;
  }

  const fromSession = readSessionCatalog(ctx, connection.connectionName, key, cache.ttlMs, now);
  if (fromSession !== undefined) {
    if (cache.isInvalidated(key, fromSession.cachedAt)) {
      deleteSessionCatalog(ctx, connection.connectionName);
      return undefined;
    }
    cache.set(key, fromSession.tools, fromSession.cachedAt);
    return fromSession.tools;
  }

  return undefined;
}

export async function writeCachedMcpToolMetadata(
  cache: McpToolCatalogCache,
  connection: ResolvedConnectionDefinition,
  metadata: readonly ConnectionToolMetadata[],
): Promise<void> {
  const ctx = contextStorage.getStore();
  if (ctx === undefined) return;
  const key = await resolveMcpToolCatalogKey(connection, ctx);
  if (key === undefined) return;

  const compact = metadata.map(compactToolMetadata);
  const now = cache.now();
  cache.set(key, compact, now);
  writeSessionCatalog(ctx, connection.connectionName, key, compact, cache.ttlMs, now, now);
}

export async function invalidateCachedMcpToolMetadata(
  cache: McpToolCatalogCache,
  connection: ResolvedConnectionDefinition,
): Promise<void> {
  const ctx = contextStorage.getStore();
  if (ctx === undefined) return;
  deleteSessionCatalog(ctx, connection.connectionName);
  try {
    const key = await resolveMcpToolCatalogKey(connection, ctx);
    if (key !== undefined) cache.delete(key);
  } catch {}
}

export async function resolveMcpToolCatalogKey(
  connection: ResolvedConnectionDefinition,
  ctx: AlsContext,
): Promise<string | undefined> {
  const session = ctx.get(SessionKey);
  if (session === undefined) return undefined;

  const authorization = await resolveConnectionAuthorization(connection);
  if (connection.forwardPrincipal === true) {
    holdCallerIdentity(connection.connectionName, ctx);
  }
  const principal =
    authorization === undefined
      ? undefined
      : resolveConnectionPrincipal(connection.connectionName, authorization, ctx);

  const dynamicHeaders = hasDynamicHeaders(connection.headers);
  const staticHeaders = dynamicHeaders ? undefined : sortedStaticHeaders(connection.headers);
  const callerScope = resolveCallerScope({
    authorization,
    connection,
    dynamicHeaders,
    principalKeyValue: principal === undefined ? undefined : principalKey(principal),
    session,
  });
  const instanceIdentity =
    connection.instanceId ??
    JSON.stringify([connection.sourceId, connection.connectionName, connection.url]);
  const revision =
    dynamicConnectionVersion(ctx, connection.connectionName) ??
    readDefinitionsState(ctx).revision ??
    process.env.VERCEL_DEPLOYMENT_ID?.trim() ??
    "";
  const providedArgs = Object.keys(connection.toolCall?.providedArguments ?? {}).sort();

  return createHash("sha256")
    .update(
      JSON.stringify([
        instanceIdentity,
        connection.url,
        revision,
        providedArgs,
        staticHeaders ?? null,
        callerScope,
      ]),
    )
    .digest("base64url");
}

function resolveCallerScope(input: {
  readonly authorization: Awaited<ReturnType<typeof resolveConnectionAuthorization>>;
  readonly connection: ResolvedConnectionDefinition;
  readonly dynamicHeaders: boolean;
  readonly principalKeyValue: string | undefined;
  readonly session: Session;
}): unknown {
  const connector = input.authorization?.vercelConnect?.connector ?? null;
  if (input.dynamicHeaders) {
    return [
      "session",
      input.session.sessionId,
      input.session.auth,
      input.principalKeyValue ?? null,
      connector,
    ];
  }
  if (input.connection.forwardPrincipal === true) {
    return ["forwarded", input.session.auth, input.principalKeyValue ?? null, connector];
  }
  if (typeof input.connection.authorization === "function") {
    return [
      "dynamic-auth",
      input.session.sessionId,
      input.session.auth,
      input.principalKeyValue ?? null,
      connector,
    ];
  }
  if (input.authorization === undefined || input.authorization.principalType === "app") {
    return ["shared", connector];
  }
  return ["user", input.principalKeyValue ?? null, connector];
}

function hasDynamicHeaders(headers: Readonly<HeadersDefinition> | undefined): boolean {
  if (headers === undefined) return false;
  if (typeof headers === "function") return true;
  return Object.values(headers).some((value) => typeof value !== "string");
}

function sortedStaticHeaders(
  headers: Readonly<HeadersDefinition> | undefined,
): readonly (readonly [string, string])[] | undefined {
  if (headers === undefined || typeof headers === "function") return undefined;
  const entries = Object.entries(headers)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? undefined : entries;
}

function dynamicConnectionVersion(ctx: AlsContext, connectionName: string): string | undefined {
  for (const { id, slot } of slotsOf(ctx, "connection")) {
    const versionOf = entryVersions(ctx, id);
    for (const target of Array.isArray(slot.value) ? slot.value : []) {
      const name = (target as { readonly name?: unknown } | null)?.name;
      if (name === connectionName) return versionOf(target);
    }
  }
  return undefined;
}

function compactToolMetadata(tool: ConnectionToolMetadata): ConnectionToolMetadata {
  return {
    ...(tool.annotations !== undefined && { annotations: tool.annotations }),
    description: tool.description,
    inputSchema: tool.inputSchema,
    name: tool.name,
    ...(tool.operationId !== undefined && { operationId: tool.operationId }),
    ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
  };
}

function readSessionCatalog(
  ctx: AlsContext,
  connectionName: string,
  key: string,
  ttlMs: number,
  now: number,
): SessionMcpToolCatalogEntry | undefined {
  const entry = ctx.get(McpToolCatalogKey)?.[connectionName];
  if (entry === undefined || entry.key !== key) return undefined;
  if (entry.cachedAt + ttlMs <= now) return undefined;
  return entry;
}

function writeSessionCatalog(
  ctx: AlsContext,
  connectionName: string,
  key: string,
  metadata: readonly ConnectionToolMetadata[],
  ttlMs: number,
  cachedAt: number,
  now: number,
): void {
  if (cachedAt + ttlMs <= now) return;
  const entry: SessionMcpToolCatalogEntry = {
    cachedAt,
    key,
    tools: metadata,
  };
  if (Buffer.byteLength(JSON.stringify(entry)) > MAX_SESSION_CATALOG_ENTRY_BYTES) {
    deleteSessionCatalog(ctx, connectionName);
    return;
  }

  const existing = ctx.get(McpToolCatalogKey) ?? {};
  const retained: [string, SessionMcpToolCatalogEntry][] = [];
  for (const [name, candidate] of Object.entries(existing)) {
    if (name === connectionName) continue;
    if (candidate.cachedAt + ttlMs <= now) continue;
    retained.push([name, candidate]);
  }
  retained.push([connectionName, entry]);

  while (retained.length > MAX_SESSION_CATALOG_ENTRIES) {
    retained.shift();
  }

  let next = Object.fromEntries(retained);
  while (
    retained.length > 1 &&
    Buffer.byteLength(JSON.stringify(next)) > MAX_SESSION_CATALOG_BYTES
  ) {
    retained.shift();
    next = Object.fromEntries(retained);
  }

  if (Buffer.byteLength(JSON.stringify(next)) > MAX_SESSION_CATALOG_BYTES) {
    ctx.delete(McpToolCatalogKey);
    return;
  }

  ctx.set(McpToolCatalogKey, next);
}

function deleteSessionCatalog(ctx: AlsContext, connectionName: string): void {
  const existing = ctx.get(McpToolCatalogKey);
  if (existing === undefined || !Object.hasOwn(existing, connectionName)) return;
  const { [connectionName]: _removed, ...rest } = existing;
  if (Object.keys(rest).length === 0) {
    ctx.delete(McpToolCatalogKey);
  } else {
    ctx.set(McpToolCatalogKey, rest);
  }
}

import { processPlatformNow } from "#platform/process.js";
import { sha256 } from "#runtime-env/sha256.js";

function sha256Base64Url(input: string): string {
  return btoa(String.fromCharCode(...sha256(input)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

import { type AlsContext, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { SessionKey, type Session } from "#context/keys.js";
import { entryVersions, readDefinitionsState, slotsOf } from "#definitions/state.js";
import { getRuntimeCompiledArtifactsCacheKey } from "#runtime/compiled-artifacts-source.js";
import { hasConnectionApproval } from "#runtime/connections/approval-scope.js";
import { holdCallerIdentity } from "#runtime/connections/identity-hold.js";
import { principalKey, resolveConnectionPrincipal } from "#runtime/connections/principal.js";
import { resolveConnectionAuthorization } from "#runtime/connections/resolve-authorization.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { runtimeNodeId } from "#runtime/sessions/session-agent.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ConnectionToolMetadata, HeadersDefinition } from "#shared/connection-types.js";

const DEFAULT_TTL_MS = 5 * 60_000;
const DEV_TTL_MS = 10_000;
const DEFAULT_MAX_ENTRIES = 256;
const MAX_SESSION_CATALOG_ENTRIES = 16;
const MAX_SESSION_CATALOG_BYTES = 256 * 1024;
const MAX_SESSION_CATALOG_ENTRY_BYTES = 128 * 1024;

interface CatalogRecord {
  readonly at: number;
  readonly tools?: readonly ConnectionToolMetadata[];
}

interface SessionCatalogEntry extends CatalogRecord {
  readonly key: string;
}

export const McpToolCatalogKey = new ContextKey<Readonly<Record<string, SessionCatalogEntry>>>(
  "eve.mcpToolCatalog",
);

export class McpToolCatalogCache {
  readonly #records = new Map<string, CatalogRecord>();
  readonly #explicitTtlMs: number | undefined;
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(
    options: {
      readonly maxEntries?: number;
      readonly now?: () => number;
      readonly ttlMs?: number;
    } = {},
  ) {
    this.#explicitTtlMs = options.ttlMs;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#now = options.now ?? (() => Date.now());
  }

  async read(
    connection: ResolvedConnectionDefinition,
  ): Promise<readonly ConnectionToolMetadata[] | undefined> {
    const ctx = contextStorage.getStore();
    if (ctx === undefined) return undefined;
    const key = await resolveCatalogKey(connection, ctx);
    if (key === undefined) return undefined;

    const now = this.#now();
    const ttlMs = this.#ttlMs();
    const mem = this.#getRecord(key, now, ttlMs);
    const sess = readSessionEntry(ctx, connection.connectionName, key, ttlMs, now);

    if (sess !== undefined && isFresher(sess, mem)) {
      this.#putRecord(
        key,
        { at: sess.at, ...(sess.tools !== undefined && { tools: sess.tools }) },
        now,
        ttlMs,
      );
      return sess.tools;
    }

    if (mem !== undefined) {
      if (isFresher(mem, sess)) {
        updateSessionCatalog(
          ctx,
          connection.connectionName,
          { at: mem.at, key, ...(mem.tools !== undefined && { tools: mem.tools }) },
          ttlMs,
          now,
        );
      }
      return mem.tools;
    }

    return undefined;
  }

  async write(
    connection: ResolvedConnectionDefinition,
    metadata: readonly ConnectionToolMetadata[],
  ): Promise<void> {
    if (hasConnectionApproval()) return;
    const ctx = contextStorage.getStore();
    if (ctx === undefined) return;
    const key = await resolveCatalogKey(connection, ctx);
    if (key === undefined) return;

    const now = this.#now();
    const ttlMs = this.#ttlMs();
    this.#putRecord(key, { at: now, tools: metadata }, now, ttlMs);
    updateSessionCatalog(
      ctx,
      connection.connectionName,
      { at: now, key, tools: metadata },
      ttlMs,
      now,
    );
  }

  async invalidate(connection: ResolvedConnectionDefinition): Promise<void> {
    const ctx = contextStorage.getStore();
    if (ctx === undefined) return;
    const ttlMs = this.#ttlMs();
    try {
      const key = await resolveCatalogKey(connection, ctx);
      if (key !== undefined) {
        const now = this.#now();
        this.#putRecord(key, { at: now }, now, ttlMs);
        updateSessionCatalog(ctx, connection.connectionName, { at: now, key }, ttlMs, now);
        return;
      }
    } catch {}
    updateSessionCatalog(ctx, connection.connectionName, undefined, ttlMs, this.#now());
  }

  clear(): void {
    this.#records.clear();
  }

  #ttlMs(): number {
    return this.#explicitTtlMs ?? (process.env.EVE_DEV === "1" ? DEV_TTL_MS : DEFAULT_TTL_MS);
  }

  #getRecord(key: string, now: number, ttlMs: number): CatalogRecord | undefined {
    const record = this.#records.get(key);
    if (record === undefined) return undefined;
    if (record.at + ttlMs <= now) {
      this.#records.delete(key);
      return undefined;
    }
    this.#records.delete(key);
    this.#records.set(key, record);
    return record;
  }

  #putRecord(key: string, record: CatalogRecord, now: number, ttlMs: number): void {
    this.#records.delete(key);
    if (record.at + ttlMs <= now) return;
    this.#records.set(key, record);
    while (this.#records.size > this.#maxEntries) {
      const oldest = this.#records.keys().next().value;
      if (oldest === undefined) break;
      this.#records.delete(oldest);
    }
  }
}

export const mcpToolCatalogCache = new McpToolCatalogCache();

function isFresher(candidate: CatalogRecord, current: CatalogRecord | undefined): boolean {
  if (current === undefined) return true;
  if (candidate.at !== current.at) return candidate.at > current.at;
  return candidate.tools === undefined && current.tools !== undefined;
}

async function resolveCatalogKey(
  connection: ResolvedConnectionDefinition,
  ctx: AlsContext,
): Promise<string | undefined> {
  const session = ctx.get(SessionKey);
  if (session === undefined) return undefined;
  const agentScope = resolveAgentScope(ctx);
  if (agentScope === undefined) return undefined;

  const authorization = await resolveConnectionAuthorization(connection);
  if (connection.forwardPrincipal === true) {
    holdCallerIdentity(connection.connectionName, ctx);
  }
  const principal =
    authorization === undefined
      ? undefined
      : resolveConnectionPrincipal(connection.connectionName, authorization, ctx);

  const dynamicVersion = dynamicConnectionVersion(ctx, connection.connectionName);
  const staticHeadersDigest = staticHeadersFingerprint(connection.headers);
  const dynamicHeaders =
    connection.headers !== undefined &&
    (staticHeadersDigest === undefined || dynamicVersion !== undefined);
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
    dynamicVersion ??
    readDefinitionsState(ctx).revision ??
    processPlatformNow().deployment.deploymentId() ??
    "";
  const providedArgs = Object.keys(connection.toolCall?.providedArguments ?? {}).sort();

  return sha256Base64Url(
    JSON.stringify([
      agentScope,
      instanceIdentity,
      connection.url,
      revision,
      providedArgs,
      staticHeadersDigest ?? null,
      callerScope,
    ]),
  );
}

function resolveAgentScope(ctx: AlsContext): unknown {
  const agent = ctx.get(SessionAgentKey);
  if (agent === undefined) return undefined;
  const nodeId = runtimeNodeId(agent);
  const compiled = agent.compiled;
  if (compiled !== undefined) {
    const source = compiled.compiledArtifactsSource;
    const bundleKey =
      source === undefined
        ? null
        : [getRuntimeCompiledArtifactsCacheKey(source), source.sandboxScope ?? null];
    return ["bundle", bundleKey, compiled.turnAgent?.id ?? null, nodeId];
  }
  const ref = agent.reference;
  if (ref === undefined) return undefined;
  if (ref.kind === "bundle") {
    const bundleKey = [
      getRuntimeCompiledArtifactsCacheKey(ref.source),
      ref.source.sandboxScope ?? null,
    ];
    return ["bundle", bundleKey, agent.id, ref.nodeId ?? nodeId];
  }
  return ["runtime", ref.id, agent.id, nodeId];
}

function resolveCallerScope(input: {
  readonly authorization: Awaited<ReturnType<typeof resolveConnectionAuthorization>>;
  readonly connection: ResolvedConnectionDefinition;
  readonly dynamicHeaders: boolean;
  readonly principalKeyValue: string | undefined;
  readonly session: Session;
}): unknown {
  const authKind =
    input.authorization === undefined
      ? "none"
      : input.authorization.principalType === "app"
        ? "app"
        : "user";
  const connector = input.authorization?.vercelConnect?.connector ?? null;
  if (input.dynamicHeaders || typeof input.connection.authorization === "function") {
    return [
      "session",
      authKind,
      input.session.sessionId,
      input.session.auth,
      input.principalKeyValue ?? null,
      connector,
    ];
  }
  if (input.connection.forwardPrincipal === true) {
    return ["forwarded", authKind, input.session.auth, input.principalKeyValue ?? null, connector];
  }
  if (authKind === "none") {
    return ["anonymous"];
  }
  if (authKind === "app") {
    return ["app", connector];
  }
  return ["user", input.principalKeyValue ?? null, connector];
}

function staticHeadersFingerprint(
  headers: Readonly<HeadersDefinition> | undefined,
): string | undefined {
  if (headers === undefined || typeof headers === "function") return undefined;
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") return undefined;
    entries.push([name.toLowerCase(), value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Base64Url(`eve.mcpToolCatalog.staticHeaders\0${JSON.stringify(entries)}`);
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

function readSessionEntry(
  ctx: AlsContext,
  connectionName: string,
  key: string,
  ttlMs: number,
  now: number,
): SessionCatalogEntry | undefined {
  const entry = ctx.get(McpToolCatalogKey)?.[connectionName];
  if (entry === undefined || entry.key !== key) return undefined;
  return entry.at + ttlMs > now ? entry : undefined;
}

function updateSessionCatalog(
  ctx: AlsContext,
  connectionName: string,
  entry: SessionCatalogEntry | undefined,
  ttlMs: number,
  now: number,
): void {
  const keepEntry =
    entry !== undefined &&
    entry.at + ttlMs > now &&
    Buffer.byteLength(JSON.stringify(entry)) <= MAX_SESSION_CATALOG_ENTRY_BYTES;

  const existing = ctx.get(McpToolCatalogKey);
  if (!keepEntry && (existing === undefined || !Object.hasOwn(existing, connectionName))) return;

  const retained: [string, SessionCatalogEntry][] = [];
  for (const [name, candidate] of Object.entries(existing ?? {})) {
    if (name !== connectionName && candidate.at + ttlMs > now) retained.push([name, candidate]);
  }
  if (keepEntry) retained.push([connectionName, entry]);

  while (retained.length > MAX_SESSION_CATALOG_ENTRIES) retained.shift();
  if (retained.length === 0) {
    ctx.delete(McpToolCatalogKey);
    return;
  }

  let next = Object.fromEntries(retained);
  while (
    retained.length > 1 &&
    Buffer.byteLength(JSON.stringify(next)) > MAX_SESSION_CATALOG_BYTES
  ) {
    retained.shift();
    next = Object.fromEntries(retained);
  }
  ctx.set(McpToolCatalogKey, next);
}

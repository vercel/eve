import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import {
  createBlobSpillStorage,
  DEFAULT_BLOB_SPILL_THRESHOLD_BYTES,
} from "#hosts/storage/blob-spill-storage.js";
import type { PlatformBlobStore } from "#hosts/storage/blobs.js";
import {
  normalizePostgresClient,
  type DrizzlePostgresLike,
  type NeonHttpClientLike,
  type PostgresClientLike,
  type PostgresJsLike,
  type PrismaClientLike,
} from "#hosts/storage/postgres-drivers.js";
import {
  createPostgresPubSub,
  type PlatformPubSub,
  type PostgresPubSubQueryable,
} from "#hosts/storage/postgres-pubsub.js";
import { createPostgresStorage, type PostgresQueryable } from "#hosts/storage/postgres-storage.js";
import {
  createSupabaseStorage,
  SUPABASE_STORAGE_SQL,
  type SupabaseClientLike,
  type SupabaseErrorLike,
  type SupabaseQueryBuilderLike,
  type SupabaseResponseLike,
} from "#hosts/storage/supabase-storage.js";
import { createUpstashStorage, type UpstashRedisLike } from "#hosts/storage/upstash-storage.js";
import { createStorageStrategy, type StorageStrategyOptions } from "./fenced-strategy.js";
import { constantTimeEqual, PayloadTooLargeError, readLimitedText } from "./http-security.js";
import { registerLoadedAgent } from "./internal.js";
import type { EncryptionConfig, LoadedAgent, SessionStrategy } from "./types.js";
import { loadNodeAgentModules } from "#hosts/runtime/load-agent-modules.js";

export { SUPABASE_STORAGE_SQL };
export type {
  DrizzlePostgresLike,
  NeonHttpClientLike,
  PostgresClientLike,
  PostgresJsLike,
  PostgresQueryable,
  PrismaClientLike,
  SupabaseClientLike,
  SupabaseErrorLike,
  SupabaseQueryBuilderLike,
  SupabaseResponseLike,
  UpstashRedisLike,
};

/** Options accepted by `sqlite()`. */
export interface SqliteStrategyOptions {
  /** Optional custom blob store for spilling large binary attachments. */
  readonly blobs?: PlatformBlobStore;
  /** Optional encryption wrapper for stored SQLite rows. */
  readonly encryption?: EncryptionConfig;
  /** Reserve window in milliseconds before `maxDurationMs` when a slice checkpoints and hands over cleanly. Defaults to `5_000`. */
  readonly handoverReserveMs?: number;
  /** Lease duration in milliseconds. Defaults to `30_000`. */
  readonly leaseMs?: number;
  /** Optional maximum wall-clock duration in milliseconds per request before proactive slice handover. */
  readonly maxDurationMs?: number;
  /** Optional callback invoked after proactive handover releases the lease so callers can trigger immediate resume. */
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  /** AbortSignal triggering graceful slice-boundary handover (for example on `SIGTERM`). */
  readonly shutdownSignal?: AbortSignal;
}

/** Options accepted by `postgres()`. */
export interface PostgresStrategyOptions {
  /** Optional custom blob store for spilling large binary attachments and oversized rows. */
  readonly blobs?: PlatformBlobStore;
  /** SQL table name for durable session state. Defaults to `"eve_kv"`. */
  readonly table?: string;
  /** Optional encryption wrapper for stored Postgres rows and spilled blobs. */
  readonly encryption?: EncryptionConfig;
  /** Reserve window in milliseconds before `maxDurationMs` when a slice checkpoints and hands over cleanly. Defaults to `5_000`. */
  readonly handoverReserveMs?: number;
  /** Lease duration in milliseconds. Defaults to `30_000`. */
  readonly leaseMs?: number;
  /** Optional maximum wall-clock duration in milliseconds per request before proactive slice handover. */
  readonly maxDurationMs?: number;
  /** Optional callback invoked after proactive handover releases the lease so callers can trigger immediate resume. */
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  /** AbortSignal triggering graceful slice-boundary handover (for example on `SIGTERM`). */
  readonly shutdownSignal?: AbortSignal;
  /**
   * Enable Postgres `LISTEN/NOTIFY` cross-replica live stream wakeups.
   * Defaults to `true` when the client exposes `.listen()` or `.connect()`.
   */
  readonly listen?: boolean | { readonly channel?: string };
  /**
   * Byte threshold above which values automatically spill to chunked blob storage.
   * Without `blobs`, spilling is off by default. With `blobs`, the default is 65,536 bytes. Pass `false` to disable spilling.
   */
  readonly spillThresholdBytes?: number | false;
  /** Bearer token required by `createQueueHandler()` when handling wake webhooks. */
  readonly wakeSecret?: string;
  /** Explicitly allows unauthenticated wake webhooks when `wakeSecret` is omitted. Defaults to `false` (fail-closed). */
  readonly publicWake?: boolean;
}

/** Options accepted by `supabase()`. */
export interface SupabaseStrategyOptions {
  /** Optional custom blob store for spilling large binary attachments and oversized rows. */
  readonly blobs?: PlatformBlobStore;
  /** PostgREST table name for durable session state. Defaults to `"eve_kv"`. */
  readonly table?: string;
  /** Optional Postgres RPC name implementing atomic CAS (`(p_key, p_expected_version, p_value)`). */
  readonly casRpc?: string;
  /** Optional encryption wrapper for stored rows and spilled blobs. */
  readonly encryption?: EncryptionConfig;
  /** Reserve window in milliseconds before `maxDurationMs` when a slice checkpoints and hands over cleanly. Defaults to `5_000`. */
  readonly handoverReserveMs?: number;
  /** Lease duration in milliseconds. Defaults to `30_000`. */
  readonly leaseMs?: number;
  /** Optional maximum wall-clock duration in milliseconds per request before proactive slice handover. */
  readonly maxDurationMs?: number;
  /** Optional callback invoked after proactive handover releases the lease so callers can trigger immediate resume. */
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  /** AbortSignal triggering graceful slice-boundary handover (for example on `SIGTERM`). */
  readonly shutdownSignal?: AbortSignal;
  /**
   * Byte threshold above which values automatically spill to chunked blob storage.
   * Defaults to `65536` (64 KB); pass `false` to disable spilling.
   */
  readonly spillThresholdBytes?: number | false;
  /** Bearer token required by `createQueueHandler()` when handling wake webhooks. */
  readonly wakeSecret?: string;
  /** Explicitly allows unauthenticated wake webhooks when `wakeSecret` is omitted. Defaults to `false` (fail-closed). */
  readonly publicWake?: boolean;
}

/** Options accepted by `upstash()`. */
export interface UpstashStrategyOptions {
  /** Optional custom blob store for spilling large binary attachments and oversized rows. */
  readonly blobs?: PlatformBlobStore;
  /** Key prefix prepended to all Redis keys. Defaults to `"eve:"`. */
  readonly keyPrefix?: string;
  /** Optional TTL in seconds applied to stored Redis entries. */
  readonly ttlSeconds?: number;
  /** Optional encryption wrapper for stored Redis values and spilled blobs. */
  readonly encryption?: EncryptionConfig;
  /** Reserve window in milliseconds before `maxDurationMs` when a slice checkpoints and hands over cleanly. Defaults to `5_000`. */
  readonly handoverReserveMs?: number;
  /** Lease duration in milliseconds. Defaults to `30_000`. */
  readonly leaseMs?: number;
  /** Optional maximum wall-clock duration in milliseconds per request before proactive slice handover. */
  readonly maxDurationMs?: number;
  /** Optional callback invoked after proactive handover releases the lease so callers can trigger immediate resume. */
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  /** AbortSignal triggering graceful slice-boundary handover (for example on `SIGTERM`). */
  readonly shutdownSignal?: AbortSignal;
  /**
   * Enable pub/sub cross-replica live stream wakeups when the Redis client provides
   * `.publish()` and `.subscribe()`. Defaults to `true` when both methods are present.
   */
  readonly pubsub?: boolean | { readonly channel?: string };
  /**
   * Byte threshold above which values automatically spill to chunked blob storage.
   * Defaults to `65536` (64 KB); pass `false` to disable spilling.
   */
  readonly spillThresholdBytes?: number | false;
  /** Bearer token required by `createQueueHandler()` when handling wake webhooks. */
  readonly wakeSecret?: string;
  /** Explicitly allows unauthenticated wake webhooks when `wakeSecret` is omitted. Defaults to `false` (fail-closed). */
  readonly publicWake?: boolean;
}

/** Options accepted by `loadAgent()`. */
export interface RuntimeLoadAgentOptions {
  /** Optional application root directory. Defaults to the parent of `dir`. */
  readonly appRoot?: string;
}

const MAX_WAKE_BODY_BYTES = 64 * 1024;

function createWakeQueueHandler(
  wakeSecret: string | undefined,
  publicWake: boolean | undefined,
): NonNullable<StorageStrategyOptions["handleQueueRequest"]> {
  const hasSecret = wakeSecret !== undefined && wakeSecret.length > 0;
  return async (request, controls) => {
    if (request.method.toUpperCase() !== "POST") {
      return Response.json({ error: "Method not allowed.", ok: false }, { status: 405 });
    }
    if (!hasSecret && publicWake !== true) {
      return Response.json(
        {
          error:
            "Queue wake endpoint is disabled: configure wakeSecret or explicit publicWake: true.",
          ok: false,
        },
        { headers: { "cache-control": "no-store" }, status: 503 },
      );
    }
    if (hasSecret) {
      const auth = request.headers.get("authorization") ?? "";
      if (!(await constantTimeEqual(auth, `Bearer ${wakeSecret}`))) {
        return Response.json(
          { error: "Unauthorized.", ok: false },
          { headers: { "cache-control": "no-store" }, status: 401 },
        );
      }
    }
    let raw: string;
    try {
      raw = await readLimitedText(request, MAX_WAKE_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return Response.json(
          { error: "Wake request body exceeds size limit.", ok: false },
          { headers: { "cache-control": "no-store" }, status: 413 },
        );
      }
      return Response.json(
        { error: "Failed to read request body.", ok: false },
        { headers: { "cache-control": "no-store" }, status: 400 },
      );
    }
    let body: Record<string, unknown> = {};
    if (raw.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return Response.json({ error: "Invalid JSON body.", ok: false }, { status: 400 });
      }
    }
    if (typeof body.sessionId === "string" && body.sessionId.length > 0) {
      await controls.wake(body.sessionId);
      return Response.json({ ok: true, woken: [body.sessionId] }, { status: 200 });
    }
    const woken = await controls.wakeDueSessions();
    return Response.json({ ok: true, woken }, { status: 200 });
  };
}

function createSpillWrapper(
  spillThresholdBytes: number | false | undefined,
): ((base: SessionStorage, blobs: PlatformBlobStore) => SessionStorage) | undefined {
  const threshold =
    spillThresholdBytes === false
      ? undefined
      : (spillThresholdBytes ?? DEFAULT_BLOB_SPILL_THRESHOLD_BYTES);
  if (threshold === undefined) return undefined;
  return (base, blobs) =>
    createBlobSpillStorage(base, blobs, {
      thresholdBytes: threshold,
    });
}

function createRedisPubSubBridge(
  redis: UpstashRedisLike,
  channel: string,
): PlatformPubSub | undefined {
  if (typeof redis.publish !== "function" || typeof redis.subscribe !== "function") {
    return undefined;
  }
  const publishFn = redis.publish.bind(redis);
  const subscribeFn = redis.subscribe.bind(redis);
  const listeners = new Map<string, Set<() => void>>();
  let started: Promise<(() => Promise<void> | void) | undefined> | undefined;
  let closed = false;

  const dispatch = (sessionId: string) => {
    const set = listeners.get(sessionId);
    if (set === undefined) return;
    for (const fn of set) fn();
  };

  const ensureSubscribed = () => {
    if (closed) return Promise.resolve(undefined);
    started ??= Promise.resolve(subscribeFn(channel, (msg) => dispatch(msg)))
      .then((handle) => {
        if (typeof handle === "function") return handle;
        if (
          handle !== null &&
          typeof handle === "object" &&
          typeof handle.unsubscribe === "function"
        ) {
          if ("on" in handle && typeof handle.on === "function") {
            handle.on("message", (data: unknown) => {
              if (typeof data === "string") dispatch(data);
              else if (
                data !== null &&
                typeof data === "object" &&
                "message" in data &&
                typeof (data as { readonly message?: unknown }).message === "string"
              ) {
                dispatch((data as { readonly message: string }).message);
              }
            });
          }
          return () => handle.unsubscribe();
        }
        return undefined;
      })
      .catch(() => {
        started = undefined;
        return undefined;
      });
    return started;
  };

  return {
    async close() {
      closed = true;
      const stop = await started?.catch(() => undefined);
      started = undefined;
      listeners.clear();
      await stop?.();
    },
    async publish(sessionId) {
      if (closed) return;
      await publishFn(channel, sessionId);
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(onNotify);
      void ensureSubscribed();
      return () => {
        set.delete(onNotify);
        if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
      };
    },
  };
}

/**
 * Local SQLite session strategy using Node's built-in `node:sqlite`. Pass a file path
 * (for example `".eve/sessions.db"`) or `":memory:"`.
 */
export function sqlite(path = ":memory:", options: SqliteStrategyOptions = {}): SessionStrategy {
  return createStorageStrategy("sqlite", () => createSqliteStorage(path), {
    blobs: options.blobs,
    encryption: options.encryption,
    handoverReserveMs: options.handoverReserveMs,
    leaseMs: options.leaseMs,
    maxDurationMs: options.maxDurationMs,
    onHandover: options.onHandover,
    shutdownSignal: options.shutdownSignal,
  });
}

function supportsListen(pool: PostgresQueryable): pool is PostgresPubSubQueryable {
  const candidate = pool as PostgresPubSubQueryable;
  return typeof candidate.listen === "function" || typeof candidate.connect === "function";
}

/**
 * Universal Postgres session strategy accepting `pg.Pool`, `pg.Client`, PGlite, `postgres.js`,
 * `@neondatabase/serverless` HTTP `neon()` or `Pool`, `drizzle-orm` Postgres DBs, or `@prisma/client`.
 *
 * Stores values in Postgres by default. Use `spillThresholdBytes` to spill large values to blobs.
 * Supports `LISTEN/NOTIFY`, `runtime.wakeDueSessions()`, and `createQueueHandler()` wake webhooks.
 */
export function postgres(
  client: PostgresClientLike,
  options: PostgresStrategyOptions = {},
): SessionStrategy {
  const pool = normalizePostgresClient(client);
  const listenEnabled =
    options.listen === false ? false : options.listen !== undefined || supportsListen(pool);
  const listenChannel = typeof options.listen === "object" ? options.listen.channel : undefined;

  return createStorageStrategy(
    "postgres",
    () => createPostgresStorage(pool, { table: options.table }),
    {
      blobs: options.blobs,
      createPubSub: listenEnabled
        ? () => createPostgresPubSub(pool, { channel: listenChannel })
        : undefined,
      encryption: options.encryption,
      handleQueueRequest: createWakeQueueHandler(options.wakeSecret, options.publicWake),
      handoverReserveMs: options.handoverReserveMs,
      leaseMs: options.leaseMs,
      maxDurationMs: options.maxDurationMs,
      onHandover: options.onHandover,
      shutdownSignal: options.shutdownSignal,
      wrapStorage: createSpillWrapper(
        options.spillThresholdBytes ?? (options.blobs === undefined ? false : undefined),
      ),
    },
  );
}

/**
 * Supabase HTTP session strategy accepting any `@supabase/supabase-js` `SupabaseClient` without
 * requiring a raw TCP Postgres connection. Run {@link SUPABASE_STORAGE_SQL} once to create the
 * `eve_kv` table.
 */
export function supabase(
  client: SupabaseClientLike,
  options: SupabaseStrategyOptions = {},
): SessionStrategy {
  return createStorageStrategy(
    "supabase",
    () => createSupabaseStorage(client, { casRpc: options.casRpc, table: options.table }),
    {
      blobs: options.blobs,
      encryption: options.encryption,
      handleQueueRequest: createWakeQueueHandler(options.wakeSecret, options.publicWake),
      handoverReserveMs: options.handoverReserveMs,
      leaseMs: options.leaseMs,
      maxDurationMs: options.maxDurationMs,
      onHandover: options.onHandover,
      shutdownSignal: options.shutdownSignal,
      wrapStorage: createSpillWrapper(options.spillThresholdBytes),
    },
  );
}

/**
 * Upstash Redis session strategy accepting any `@upstash/redis` `Redis` client (or compatible
 * Redis client) using atomic Lua compare-and-swap scripts with zero TOCTOU race.
 */
export function upstash(
  redis: UpstashRedisLike,
  options: UpstashStrategyOptions = {},
): SessionStrategy {
  const channel =
    typeof options.pubsub === "object" && options.pubsub.channel !== undefined
      ? options.pubsub.channel
      : "eve:session_events";

  return createStorageStrategy(
    "upstash",
    () =>
      createUpstashStorage(redis, {
        keyPrefix: options.keyPrefix,
        ttlSeconds: options.ttlSeconds,
      }),
    {
      blobs: options.blobs,
      createPubSub:
        options.pubsub === false ? undefined : () => createRedisPubSubBridge(redis, channel),
      encryption: options.encryption,
      handleQueueRequest: createWakeQueueHandler(options.wakeSecret, options.publicWake),
      handoverReserveMs: options.handoverReserveMs,
      leaseMs: options.leaseMs,
      maxDurationMs: options.maxDurationMs,
      onHandover: options.onHandover,
      shutdownSignal: options.shutdownSignal,
      wrapStorage: createSpillWrapper(options.spillThresholdBytes),
    },
  );
}

/**
 * Loads a filesystem-authored `agent/` directory so it can be passed directly to
 * `createRuntime({ agent: await loadAgent("./agent"), sessions })`.
 */
export async function loadAgent(
  dir: string,
  options: RuntimeLoadAgentOptions = {},
): Promise<LoadedAgent> {
  const { loadAgent: loadCompiledAgent, resolveRuntimeModelReference } =
    await loadNodeAgentModules();
  const sessionAgent = await loadCompiledAgent(dir, { appRoot: options.appRoot });
  return registerLoadedAgent({
    id: sessionAgent.id,
    name: sessionAgent.name,
    resolveModel: (reference) => resolveRuntimeModelReference(reference),
    sessionAgent,
  });
}

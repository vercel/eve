import type { PostgresListenClient, PostgresPubSubQueryable } from "./postgres-pubsub.js";
import type { PostgresQueryable } from "./postgres-storage.js";

/** Structural interface for a `postgres.js` SQL client (`postgres(url)`). */
export interface PostgresJsLike {
  /** Executes a parameterized raw SQL query using `$1, $2, ...` placeholders. */
  unsafe(
    query: string,
    parameters?: unknown[],
  ): Promise<readonly Record<string, unknown>[] & { readonly count?: number | null }>;
  /** Optional `LISTEN` subscription for cross-replica session notifications. */
  listen?(
    channel: string,
    onNotify: (payload: string) => void,
  ): Promise<{ readonly unlisten: () => Promise<void> }>;
}

/** Structural interface for a `@neondatabase/serverless` HTTP `neon()` SQL function. */
export interface NeonHttpClientLike {
  /** Executes a parameterized SQL query over HTTP and returns row objects or a result envelope. */
  query(
    text: string,
    params?: unknown[],
    options?: Record<string, unknown>,
  ): Promise<
    | readonly Record<string, unknown>[]
    | {
        readonly rows: readonly Record<string, unknown>[];
        readonly rowCount?: number | null;
        readonly affectedRows?: number;
      }
  >;
}

/** Structural interface for a `drizzle-orm` Postgres database or transaction instance. */
export interface DrizzlePostgresLike {
  /** Underlying Postgres client exposed by `drizzle-orm` Postgres adapters. */
  readonly $client?: unknown;
  /** Session wrapper holding the underlying Postgres client on older `drizzle-orm` builds. */
  readonly session?: { readonly client?: unknown };
}

/** Structural interface for a `@prisma/client` instance supporting raw SQL execution. */
export interface PrismaClientLike {
  /** Executes a parameterized SQL query that returns result rows (`SELECT` or `RETURNING`). */
  $queryRawUnsafe<T = Record<string, unknown>[]>(query: string, ...values: unknown[]): Promise<T>;
  /** Executes a parameterized SQL statement and returns the affected row count. */
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/**
 * Any Postgres client accepted by `postgres()`: `pg.Pool` / `pg.Client` / PGlite / Neon `Pool`,
 * `postgres.js`, `@neondatabase/serverless` HTTP `neon()`, `drizzle-orm`, or `@prisma/client`.
 */
export type PostgresClientLike =
  | PostgresQueryable
  | PostgresJsLike
  | NeonHttpClientLike
  | DrizzlePostgresLike
  | PrismaClientLike;

interface NormalizedQueryResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount?: number | null;
  readonly affectedRows?: number;
}

function isObjectOrFunction(value: unknown): value is Record<string, unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

function normalizeQueryResult(raw: unknown): NormalizedQueryResult {
  if (Array.isArray(raw)) {
    const count = (raw as { readonly count?: unknown }).count;
    return {
      rowCount: typeof count === "number" ? count : raw.length,
      rows: raw as readonly Record<string, unknown>[],
    };
  }
  if (typeof raw === "object" && raw !== null && Array.isArray((raw as { rows?: unknown }).rows)) {
    const rec = raw as {
      readonly rows: readonly Record<string, unknown>[];
      readonly rowCount?: number | null;
      readonly affectedRows?: number;
    };
    return {
      ...(rec.affectedRows !== undefined && { affectedRows: rec.affectedRows }),
      ...(rec.rowCount !== undefined && { rowCount: rec.rowCount }),
      rows: rec.rows,
    };
  }
  return { rowCount: 0, rows: [] };
}

function isRowReturningSql(text: string): boolean {
  return /^\s*(select|with)\b/i.test(text) || /\breturning\b/i.test(text);
}

function isPgClientInstance(client: Record<string, unknown>): boolean {
  return (
    "connectionParameters" in client ||
    "processID" in client ||
    "secretKey" in client ||
    "escapeIdentifier" in client ||
    "_connected" in client
  );
}

export function normalizePostgresClient(client: PostgresClientLike): PostgresPubSubQueryable {
  if (!isObjectOrFunction(client)) {
    throw new Error(
      "postgres() requires a Postgres client (pg.Pool, pg.Client, PGlite, postgres.js, neon(), drizzle-orm, or @prisma/client).",
    );
  }

  if ("$client" in client && isObjectOrFunction(client.$client)) {
    return normalizePostgresClient(client.$client as PostgresClientLike);
  }

  if (
    "session" in client &&
    isObjectOrFunction(client.session) &&
    "client" in client.session &&
    isObjectOrFunction(client.session.client)
  ) {
    return normalizePostgresClient(client.session.client as PostgresClientLike);
  }

  if (typeof client.query === "function") {
    const queryFn = client.query as NeonHttpClientLike["query"];
    const connectFn =
      typeof client.connect === "function" && !isPgClientInstance(client)
        ? (client.connect as () => Promise<PostgresListenClient>)
        : undefined;
    const listenFn =
      typeof client.listen === "function"
        ? (client.listen as (
            channel: string,
            callback: (payload: string) => void,
          ) => Promise<(() => Promise<void>) | { readonly unlisten: () => Promise<void> }>)
        : undefined;

    return {
      ...(connectFn !== undefined && {
        connect: () => connectFn.call(client),
      }),
      ...(listenFn !== undefined && {
        async listen(channel: string, callback: (payload: string) => void) {
          const handle = await listenFn.call(client, channel, callback);
          if (typeof handle === "function") return handle;
          return () => handle.unlisten();
        },
      }),
      async query(text: string, values?: unknown[]) {
        const raw = await queryFn.call(client, text, values);
        return normalizeQueryResult(raw);
      },
    };
  }

  if (typeof client.unsafe === "function") {
    const unsafeFn = client.unsafe as PostgresJsLike["unsafe"];
    const listenFn =
      typeof client.listen === "function"
        ? (client.listen as NonNullable<PostgresJsLike["listen"]>)
        : undefined;
    return {
      ...(listenFn !== undefined && {
        async listen(channel: string, callback: (payload: string) => void) {
          const subscription = await listenFn.call(client, channel, callback);
          return () => subscription.unlisten();
        },
      }),
      async query(text: string, values?: unknown[]) {
        const raw = await unsafeFn.call(client, text, values ?? []);
        return normalizeQueryResult(raw);
      },
    };
  }

  if (
    typeof client.$queryRawUnsafe === "function" &&
    typeof client.$executeRawUnsafe === "function"
  ) {
    const queryRaw = client.$queryRawUnsafe as PrismaClientLike["$queryRawUnsafe"];
    const executeRaw = client.$executeRawUnsafe as PrismaClientLike["$executeRawUnsafe"];
    return {
      async query(text: string, values: unknown[] = []) {
        if (isRowReturningSql(text)) {
          const rows = await queryRaw.call(client, text, ...values);
          return normalizeQueryResult(rows);
        }
        const rowCount = await executeRaw.call(client, text, ...values);
        return { rowCount: typeof rowCount === "number" ? rowCount : 0, rows: [] };
      },
    };
  }

  throw new Error(
    "Unsupported Postgres client passed to postgres(): expected query(), unsafe(), $client, session.client, or $queryRawUnsafe()/$executeRawUnsafe().",
  );
}

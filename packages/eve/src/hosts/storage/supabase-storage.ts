import type { SessionStorage } from "#hosts/fenced/storage.js";
import { assertValidSqlTableName } from "./postgres-storage.js";

const PAGE_SIZE = 1_000;
const MAX_LIST_PAGES = 1_000;
const DELETE_BATCH_SIZE = 200;

export const SUPABASE_STORAGE_SQL = `CREATE TABLE IF NOT EXISTS "eve_kv" (
  key text COLLATE "C" PRIMARY KEY,
  value text NOT NULL,
  version bigint NOT NULL
);
ALTER TABLE "eve_kv" ENABLE ROW LEVEL SECURITY;`;

export interface SupabaseErrorLike {
  readonly code?: string;
  readonly message: string;
  readonly details?: string | null;
}

export interface SupabaseResponseLike<T = unknown> {
  readonly data: T | null;
  readonly error: SupabaseErrorLike | null;
}

export interface SupabaseQueryBuilderLike extends PromiseLike<SupabaseResponseLike<unknown>> {
  select(columns?: string): SupabaseQueryBuilderLike;
  insert?(
    values: Record<string, unknown> | readonly Record<string, unknown>[],
  ): SupabaseQueryBuilderLike;
  update?(values: Record<string, unknown>): SupabaseQueryBuilderLike;
  delete?(): SupabaseQueryBuilderLike;
  eq(column: string, value: unknown): SupabaseQueryBuilderLike;
  gte?(column: string, value: unknown): SupabaseQueryBuilderLike;
  lt?(column: string, value: unknown): SupabaseQueryBuilderLike;
  in?(column: string, values: readonly unknown[]): SupabaseQueryBuilderLike;
  like(column: string, pattern: string): SupabaseQueryBuilderLike;
  order(column: string, options?: { readonly ascending?: boolean }): SupabaseQueryBuilderLike;
  range?(from: number, to: number): SupabaseQueryBuilderLike;
  maybeSingle?(): PromiseLike<SupabaseResponseLike<unknown>>;
}

export interface SupabaseClientLike {
  from(table: string): {
    select(columns?: string): SupabaseQueryBuilderLike;
    insert(
      values: Record<string, unknown> | readonly Record<string, unknown>[],
    ): SupabaseQueryBuilderLike;
    update(values: Record<string, unknown>): SupabaseQueryBuilderLike;
    delete(): SupabaseQueryBuilderLike;
  };
  rpc?(fn: string, args?: Record<string, unknown>): PromiseLike<SupabaseResponseLike<unknown>>;
  schema?(schema: string): Pick<SupabaseClientLike, "from" | "rpc">;
}

export interface SupabaseStorageOptions {
  readonly table?: string;
  readonly casRpc?: string;
}

function escapeLikePattern(prefix: string): string {
  return prefix.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function nextPrefix(prefix: string): string | undefined {
  if (prefix.length === 0) return undefined;
  const chars = Array.from(prefix);
  let end = chars.length;
  while (end > 0) {
    const cp = chars[end - 1]!.codePointAt(0)!;
    if (cp >= 0x10ffff) {
      end -= 1;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
    const next = cp === 0xd7ff ? 0xe000 : cp + 1;
    return `${chars.slice(0, end - 1).join("")}${String.fromCodePoint(next)}`;
  }
  return undefined;
}

function isUniqueViolation(error: SupabaseErrorLike): boolean {
  if (error.code === "23505" || error.code === "409") return true;
  return /duplicate key|unique constraint/i.test(error.message);
}

function formatSupabaseError(op: string, error: SupabaseErrorLike): Error {
  const code = error.code !== undefined ? ` (${error.code})` : "";
  return new Error(`Supabase storage ${op} failed${code}: ${error.message}`);
}

function parseCasRpcResult(
  data: unknown,
): { readonly ok: true; readonly version: string } | { readonly ok: false } {
  if (data === null || data === undefined || data === false) return { ok: false };
  if (typeof data === "string" || typeof data === "number" || typeof data === "bigint") {
    return { ok: true, version: String(data) };
  }
  if (Array.isArray(data)) {
    const first = data[0] as Record<string, unknown> | undefined;
    if (first === undefined) return { ok: false };
    if ("version" in first && first.version !== null && first.version !== undefined) {
      return { ok: true, version: String(first.version) };
    }
    return { ok: false };
  }
  if (typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (rec.ok === false) return { ok: false };
    if (rec.version !== null && rec.version !== undefined) {
      return { ok: true, version: String(rec.version) };
    }
  }
  return { ok: false };
}

export function createSupabaseStorage(
  client: SupabaseClientLike,
  options: SupabaseStorageOptions = {},
): SessionStorage {
  const qualifiedTable = assertValidSqlTableName(options.table ?? "eve_kv");
  const dotIndex = qualifiedTable.indexOf(".");
  let scopedClient: Pick<SupabaseClientLike, "from" | "rpc"> = client;
  let table = qualifiedTable;
  if (dotIndex >= 0) {
    const schemaName = qualifiedTable.slice(0, dotIndex);
    table = qualifiedTable.slice(dotIndex + 1);
    if (typeof client.schema !== "function") {
      throw new Error(
        `Supabase table "${qualifiedTable}" specifies a schema prefix, but the provided Supabase client does not implement schema(). Pass a SupabaseClient with schema() or an unqualified table name.`,
      );
    }
    scopedClient = client.schema(schemaName);
  }
  const casRpc = options.casRpc;

  const listKeys = async (prefix: string): Promise<string[]> => {
    const upper = nextPrefix(prefix);
    const keys: string[] = [];
    let offset = 0;
    let completed = false;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const selected = scopedClient.from(table).select("key");
      const rangeGte = selected.gte;
      const rangeLt = selected.lt;
      const filtered =
        typeof rangeGte === "function" && typeof rangeLt === "function"
          ? (() => {
              const lower = rangeGte.call(selected, "key", prefix);
              return upper !== undefined && typeof lower.lt === "function"
                ? lower.lt("key", upper)
                : lower;
            })()
          : selected.like("key", `${escapeLikePattern(prefix)}%`);
      const ordered = filtered.order("key", { ascending: true });
      const query =
        typeof ordered.range === "function"
          ? ordered.range(offset, offset + PAGE_SIZE - 1)
          : ordered;
      const res = await query;
      if (res.error !== null) throw formatSupabaseError("list", res.error);
      const rows = Array.isArray(res.data) ? (res.data as readonly Record<string, unknown>[]) : [];
      for (const row of rows) {
        const k = String(row.key);
        if (k.startsWith(prefix)) keys.push(k);
      }
      if (typeof ordered.range !== "function" || rows.length === 0) {
        completed = true;
        break;
      }
      offset += rows.length;
    }

    if (!completed) {
      throw new Error(
        `Supabase list for prefix "${prefix}" exceeded ${MAX_LIST_PAGES} pages before completing.`,
      );
    }

    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return keys;
  };

  return {
    async cas(key, expectedVersion, value) {
      if (casRpc !== undefined && typeof scopedClient.rpc === "function") {
        const res = await scopedClient.rpc(casRpc, {
          p_expected_version: expectedVersion,
          p_key: key,
          p_value: value,
        });
        if (res.error !== null) throw formatSupabaseError("cas", res.error);
        return parseCasRpcResult(res.data);
      }

      if (expectedVersion === null) {
        const res = await scopedClient.from(table).insert({ key, value, version: 1 });
        if (res.error !== null) {
          if (isUniqueViolation(res.error)) return { ok: false };
          throw formatSupabaseError("insert", res.error);
        }
        return { ok: true, version: "1" };
      }

      if (!/^\d+$/.test(expectedVersion)) return { ok: false };
      const nextVersion = String(BigInt(expectedVersion) + 1n);
      const res = await scopedClient
        .from(table)
        .update({ value, version: nextVersion })
        .eq("key", key)
        .eq("version", expectedVersion)
        .select("version");
      if (res.error !== null) throw formatSupabaseError("update", res.error);
      const rows = Array.isArray(res.data) ? res.data : res.data !== null ? [res.data] : [];
      if (rows.length !== 1) return { ok: false };
      const row = rows[0] as Record<string, unknown>;
      return { ok: true, version: String(row.version ?? nextVersion) };
    },

    async delete(key) {
      const res = await scopedClient.from(table).delete().eq("key", key);
      if (res.error !== null) throw formatSupabaseError("delete", res.error);
    },

    async deletePrefix(prefix) {
      const upper = nextPrefix(prefix);
      const del = scopedClient.from(table).delete();
      const delGte = del.gte;
      const delLt = del.lt;
      if (
        typeof delGte === "function" &&
        typeof delLt === "function" &&
        (prefix.length === 0 || upper !== undefined)
      ) {
        const lower = delGte.call(del, "key", prefix);
        const res =
          upper !== undefined && typeof lower.lt === "function"
            ? await lower.lt("key", upper)
            : await lower;
        if (res.error !== null) throw formatSupabaseError("deletePrefix", res.error);
        return;
      }
      const matched = await listKeys(prefix);
      for (let i = 0; i < matched.length; i += DELETE_BATCH_SIZE) {
        const batch = matched.slice(i, i + DELETE_BATCH_SIZE);
        const batchDel = scopedClient.from(table).delete();
        if (typeof batchDel.in === "function") {
          const res = await batchDel.in("key", batch);
          if (res.error !== null) throw formatSupabaseError("deletePrefix", res.error);
        } else {
          for (const key of batch) {
            const res = await scopedClient.from(table).delete().eq("key", key);
            if (res.error !== null) throw formatSupabaseError("deletePrefix", res.error);
          }
        }
      }
    },

    async get(key) {
      const query = scopedClient.from(table).select("value, version").eq("key", key);
      const res = typeof query.maybeSingle === "function" ? await query.maybeSingle() : await query;
      if (res.error !== null) throw formatSupabaseError("get", res.error);
      const row = Array.isArray(res.data)
        ? (res.data[0] as Record<string, unknown> | undefined)
        : (res.data as Record<string, unknown> | null);
      if (row === null || row === undefined) return undefined;
      return {
        value: String(row.value),
        version: String(row.version),
      };
    },

    list: listKeys,
  };
}

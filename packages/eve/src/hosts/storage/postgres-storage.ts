import type { SessionStorage, StoredEntry } from "#hosts/fenced/storage.js";

export interface PostgresQueryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{
    readonly rows: readonly Record<string, unknown>[];
    readonly rowCount?: number | null;
    readonly affectedRows?: number;
  }>;
}

const VALID_SQL_TABLE = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

export function assertValidSqlTableName(raw: string): string {
  if (!VALID_SQL_TABLE.test(raw)) {
    throw new Error(
      `Invalid SQL table name "${raw}": use letters, digits, underscores, and an optional schema prefix (for example "eve_kv" or "public.eve_kv").`,
    );
  }
  return raw;
}

function quoteSqlTable(name: string): string {
  return name
    .split(".")
    .map((part) => `"${part}"`)
    .join(".");
}

const changed = (result: Awaited<ReturnType<PostgresQueryable["query"]>>) =>
  result.rowCount ?? result.affectedRows ?? 0;

export function createPostgresStorage(
  db: PostgresQueryable,
  options: { readonly table?: string } = {},
): SessionStorage {
  const table = quoteSqlTable(assertValidSqlTableName(options.table ?? "eve_kv"));
  let ready: Promise<unknown> | undefined;
  const run = async (text: string, values: unknown[]) => {
    ready ??= db
      .query(
        `CREATE TABLE IF NOT EXISTS ${table} (key text COLLATE "C" PRIMARY KEY, value text NOT NULL, version bigint NOT NULL)`,
      )
      .catch((error: unknown) => {
        ready = undefined;
        throw error;
      });
    await ready;
    return db.query(text, values);
  };
  let batch: { keys: string[]; rows: Promise<Map<string, StoredEntry>> } | undefined;
  const readChunk = (key: string) => {
    if (!batch) {
      const keys: string[] = [];
      const rows = Promise.resolve().then(async () => {
        if (batch?.keys === keys) batch = undefined;
        const params = keys.map((_, i) => `$${i + 1}`).join(", ");
        const result = await run(
          `SELECT key, value, version FROM ${table} WHERE key IN (${params})`,
          keys,
        );
        return new Map(
          result.rows.map((row) => [
            String(row.key),
            { value: String(row.value), version: String(row.version) },
          ]),
        );
      });
      batch = { keys, rows };
    }
    const current = batch;
    if (current.keys.push(key) === 32) batch = undefined;
    return current.rows.then((rows) => rows.get(key));
  };
  return {
    async cas(key, expectedVersion, value) {
      if (expectedVersion === null) {
        const inserted = await run(
          `INSERT INTO ${table} (key, value, version) VALUES ($1, $2, 1) ON CONFLICT (key) DO NOTHING RETURNING version`,
          [key, value],
        );
        return inserted.rows.length === 1 || changed(inserted) === 1
          ? { ok: true, version: "1" }
          : { ok: false };
      }
      if (!/^\d+$/.test(expectedVersion)) return { ok: false };
      const updated = await run(
        `UPDATE ${table} SET value = $1, version = version + 1 WHERE key = $2 AND version = $3::bigint RETURNING version`,
        [value, key, expectedVersion],
      );
      return updated.rows.length === 1
        ? { ok: true, version: String(updated.rows[0]!.version) }
        : { ok: false };
    },
    async delete(key) {
      await run(`DELETE FROM ${table} WHERE key = $1`, [key]);
    },
    async deletePrefix(prefix) {
      await run(`DELETE FROM ${table} WHERE starts_with(key, $1)`, [prefix]);
    },
    async get(key) {
      if (key.startsWith("chunk:")) return readChunk(key);
      const { rows } = await run(`SELECT value, version FROM ${table} WHERE key = $1`, [key]);
      const row = rows[0];
      return row === undefined
        ? undefined
        : { value: String(row.value), version: String(row.version) };
    },
    async list(prefix) {
      const { rows } = await run(
        `SELECT key FROM ${table} WHERE starts_with(key, $1) ORDER BY key COLLATE "C"`,
        [prefix],
      );
      return rows.map((row) => String(row.key));
    },
  };
}

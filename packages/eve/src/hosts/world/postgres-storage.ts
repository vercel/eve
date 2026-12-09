import type { SessionStorage } from "#hosts/fenced/storage.js";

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

const changed = (result: Awaited<ReturnType<PostgresQueryable["query"]>>) =>
  result.rowCount ?? result.affectedRows ?? 0;

export function createPostgresStorage(
  db: PostgresQueryable,
  options: { readonly table?: string } = {},
): SessionStorage {
  const table = `"${(options.table ?? "eve_kv").replaceAll('"', '""')}"`;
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
  return {
    async cas(key, expectedVersion, value) {
      if (expectedVersion === null) {
        const inserted = await run(
          `INSERT INTO ${table} (key, value, version) VALUES ($1, $2, 1) ON CONFLICT (key) DO NOTHING`,
          [key, value],
        );
        return changed(inserted) === 1 ? { ok: true, version: "1" } : { ok: false };
      }
      if (!/^\d+$/.test(expectedVersion)) return { ok: false };
      const updated = await run(
        `UPDATE ${table} SET value = $1, version = version + 1 WHERE key = $2 AND version = $3 RETURNING version`,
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

import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { supabase } from "#hosts/runtime/node-strategies.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  createSupabaseStorage,
  SUPABASE_STORAGE_SQL,
  type SupabaseClientLike,
  type SupabaseErrorLike,
  type SupabaseQueryBuilderLike,
  type SupabaseResponseLike,
} from "./supabase-storage.js";

interface StoredRow {
  key: string;
  value: string;
  version: string;
}

function likeToRegex(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      i += 1;
      regex += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "%") {
      regex += ".*";
    } else if (ch === "_") {
      regex += ".";
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex, "s");
}

function createFakeSupabaseClient(options?: {
  readonly maxPageSize?: number;
  readonly rpcImpl?: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<SupabaseResponseLike<unknown>>;
  readonly failNext?: { readonly op: string; readonly error: SupabaseErrorLike };
}): {
  readonly client: SupabaseClientLike;
  readonly tables: Map<string, Map<string, StoredRow>>;
} {
  const tables = new Map<string, Map<string, StoredRow>>();
  const maxPageSize = options?.maxPageSize ?? 1_000;
  let pendingFail = options?.failNext;

  const tableOf = (name: string): Map<string, StoredRow> => {
    let t = tables.get(name);
    if (t === undefined) {
      t = new Map();
      tables.set(name, t);
    }
    return t;
  };

  const client: SupabaseClientLike = {
    from(table: string): ReturnType<SupabaseClientLike["from"]> & SupabaseQueryBuilderLike {
      let mode: "select" | "insert" | "update" | "delete" = "select";
      let payload: Record<string, unknown> | undefined;
      let returningSelect = false;
      const filters: Array<(row: StoredRow) => boolean> = [];
      let orderAsc: boolean | undefined;
      let rangeWindow: readonly [number, number] | undefined;

      const execute = async (): Promise<SupabaseResponseLike<unknown>> => {
        if (pendingFail !== undefined && pendingFail.op === mode) {
          const err = pendingFail.error;
          pendingFail = undefined;
          return { data: null, error: err };
        }
        const rows = tableOf(table);
        if (mode === "insert") {
          const rec = payload!;
          const key = String(rec.key);
          if (rows.has(key)) {
            return {
              data: null,
              error: {
                code: "23505",
                message: `duplicate key value violates unique constraint "${table}_pkey"`,
              },
            };
          }
          const created: StoredRow = {
            key,
            value: String(rec.value),
            version: String(rec.version),
          };
          rows.set(key, created);
          return { data: returningSelect ? [created] : null, error: null };
        }
        if (mode === "update") {
          const matched = [...rows.values()].filter((row) => filters.every((f) => f(row)));
          const updated: StoredRow[] = [];
          for (const row of matched) {
            const next: StoredRow = {
              key: row.key,
              value: payload?.value !== undefined ? String(payload.value) : row.value,
              version: payload?.version !== undefined ? String(payload.version) : row.version,
            };
            rows.set(row.key, next);
            updated.push(next);
          }
          return { data: returningSelect ? updated : null, error: null };
        }
        if (mode === "delete") {
          for (const [key, row] of rows.entries()) {
            if (filters.every((f) => f(row))) rows.delete(key);
          }
          return { data: null, error: null };
        }
        let result = [...rows.values()].filter((row) => filters.every((f) => f(row)));
        if (orderAsc !== undefined) {
          result.sort((a, b) => {
            const cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
            return orderAsc ? cmp : -cmp;
          });
        }
        if (rangeWindow !== undefined) {
          const [from, to] = rangeWindow;
          result = result.slice(from, Math.min(to + 1, from + maxPageSize));
        } else {
          result = result.slice(0, maxPageSize);
        }
        return { data: result.map((r) => ({ ...r })), error: null };
      };

      const builder: ReturnType<SupabaseClientLike["from"]> & SupabaseQueryBuilderLike = {
        delete() {
          mode = "delete";
          return builder;
        },
        eq(column, value) {
          filters.push((row) => String(row[column as keyof StoredRow]) === String(value));
          return builder;
        },
        gte(column, value) {
          const bound = Buffer.from(String(value), "utf8");
          filters.push(
            (row) =>
              Buffer.compare(Buffer.from(String(row[column as keyof StoredRow]), "utf8"), bound) >=
              0,
          );
          return builder;
        },
        lt(column, value) {
          const bound = Buffer.from(String(value), "utf8");
          filters.push(
            (row) =>
              Buffer.compare(Buffer.from(String(row[column as keyof StoredRow]), "utf8"), bound) <
              0,
          );
          return builder;
        },
        insert(values) {
          mode = "insert";
          payload = Array.isArray(values)
            ? (values[0] as Record<string, unknown>)
            : (values as Record<string, unknown>);
          return builder;
        },
        like(column, pattern) {
          const regex = likeToRegex(pattern);
          filters.push((row) => regex.test(String(row[column as keyof StoredRow])));
          return builder;
        },
        async maybeSingle() {
          const res = await execute();
          if (res.error !== null) return res;
          const arr = Array.isArray(res.data) ? res.data : [];
          return { data: arr[0] ?? null, error: null };
        },
        order(_column, opts) {
          orderAsc = opts?.ascending !== false;
          return builder;
        },
        range(from, to) {
          rangeWindow = [from, to];
          return builder;
        },
        select() {
          if (mode === "select") {
            mode = "select";
          } else {
            returningSelect = true;
          }
          return builder;
        },
        // oxlint-disable-next-line unicorn/no-thenable
        then(onfulfilled, onrejected) {
          return execute().then(onfulfilled, onrejected);
        },
        update(values) {
          mode = "update";
          payload = values;
          return builder;
        },
      };
      return builder;
    },
    ...(options?.rpcImpl !== undefined && { rpc: options.rpcImpl }),
  };

  return { client, tables };
}

describe("supabase() storage driver and session strategy", () => {
  it("enforces atomic CAS concurrency, rejects stale/invalid versions, and escapes LIKE wildcards", async () => {
    const { client } = createFakeSupabaseClient();
    const storage = createSupabaseStorage(client);

    const inserts = await Promise.all(
      Array.from({ length: 16 }, (_, i) => storage.cas("race:key", null, `winner-${i}`)),
    );
    const insertWinners = inserts.filter((r) => r.ok);
    expect(insertWinners).toHaveLength(1);
    expect(insertWinners[0]).toEqual({ ok: true, version: "1" });

    const updates = await Promise.all(
      Array.from({ length: 16 }, (_, i) => storage.cas("race:key", "1", `step2-${i}`)),
    );
    const updateWinners = updates.filter((r) => r.ok);
    expect(updateWinners).toHaveLength(1);
    expect(updateWinners[0]).toEqual({ ok: true, version: "2" });

    expect(await storage.cas("race:key", "1", "stale")).toEqual({ ok: false });
    expect(await storage.cas("race:key", "abc", "bad")).toEqual({ ok: false });

    await storage.cas("session_1:line:0", null, "a");
    await storage.cas("sessionX1:line:0", null, "b");
    await storage.cas("tag%1:item", null, "c");
    await storage.cas("tagZZ1:item", null, "d");

    expect(await storage.list("session_1:")).toEqual(["session_1:line:0"]);
    expect(await storage.list("tag%1:")).toEqual(["tag%1:item"]);

    await storage.deletePrefix?.("session_1:");
    expect(await storage.list("session_1:")).toEqual([]);
    expect(await storage.get("sessionX1:line:0")).toEqual({ value: "b", version: "1" });

    await storage.delete("race:key");
    expect(await storage.get("race:key")).toBeUndefined();
  });

  it("paginates list() past PostgREST's 1000-row page window and supports custom casRpc", async () => {
    const { client } = createFakeSupabaseClient({ maxPageSize: 1_000 });
    const storage = createSupabaseStorage(client);

    for (let i = 0; i < 1_050; i += 1) {
      await storage.cas(`bulk:${String(i).padStart(4, "0")}`, null, String(i));
    }
    const listed = await storage.list("bulk:");
    expect(listed).toHaveLength(1_050);
    expect(listed[0]).toBe("bulk:0000");
    expect(listed[1_049]).toBe("bulk:1049");

    const rpcCalls: Array<{ readonly fn: string; readonly args?: Record<string, unknown> }> = [];
    const { client: rpcClient } = createFakeSupabaseClient({
      async rpcImpl(fn, args) {
        rpcCalls.push({ args, fn });
        return { data: { ok: true, version: "7" }, error: null };
      },
    });
    const rpcStorage = createSupabaseStorage(rpcClient, { casRpc: "eve_cas_kv" });
    expect(await rpcStorage.cas("k", "6", "next")).toEqual({ ok: true, version: "7" });
    expect(rpcCalls).toEqual([
      { args: { p_expected_version: "6", p_key: "k", p_value: "next" }, fn: "eve_cas_kv" },
    ]);
  });

  it("throws when list() or fallback deletePrefix() exhausts MAX_LIST_PAGES before completion", async () => {
    let selectPages = 0;
    let deleteCalls = 0;
    const makeSelectBuilder = (): SupabaseQueryBuilderLike => {
      const builder: SupabaseQueryBuilderLike = {
        eq: () => builder,
        like: () => builder,
        order: () => builder,
        range: () => builder,
        select: () => builder,
        then(onfulfilled, onrejected) {
          selectPages += 1;
          return Promise.resolve({
            data: [{ key: `huge:${String(selectPages).padStart(6, "0")}` }],
            error: null,
          }).then(onfulfilled, onrejected);
        },
      };
      return builder;
    };
    const makeDeleteBuilder = (): SupabaseQueryBuilderLike => {
      const builder: SupabaseQueryBuilderLike = {
        eq: () => builder,
        in: () => builder,
        like: () => builder,
        order: () => builder,
        select: () => builder,
        then(onfulfilled, onrejected) {
          deleteCalls += 1;
          return Promise.resolve({ data: null, error: null }).then(onfulfilled, onrejected);
        },
      };
      return builder;
    };
    const endlessClient: SupabaseClientLike = {
      from: () => ({
        delete: () => makeDeleteBuilder(),
        insert: () => makeDeleteBuilder(),
        select: () => makeSelectBuilder(),
        update: () => makeDeleteBuilder(),
      }),
    };
    const storage = createSupabaseStorage(endlessClient);

    await expect(storage.list("huge:")).rejects.toThrow(
      /Supabase list for prefix "huge:" exceeded 1000 pages before completing/,
    );
    expect(selectPages).toBe(1_000);

    selectPages = 0;
    await expect(storage.deletePrefix?.("huge:")).rejects.toThrow(
      /Supabase list for prefix "huge:" exceeded 1000 pages before completing/,
    );
    expect(selectPages).toBe(1_000);
    expect(deleteCalls).toBe(0);
  });

  it("surfaces non-conflict Supabase errors and ships valid SUPABASE_STORAGE_SQL DDL", async () => {
    const { client } = createFakeSupabaseClient({
      failNext: {
        error: { code: "42P01", message: 'relation "eve_kv" does not exist' },
        op: "insert",
      },
    });
    const storage = createSupabaseStorage(client);
    await expect(storage.cas("k", null, "v")).rejects.toThrow(/42P01/);

    const db = await PGlite.create();
    try {
      await db.exec(SUPABASE_STORAGE_SQL);
      await db.query('INSERT INTO "eve_kv" (key, value, version) VALUES ($1, $2, $3)', [
        "ddl-check",
        "ok",
        1,
      ]);
      const res = await db.query<{ value: string }>('SELECT value FROM "eve_kv" WHERE key = $1', [
        "ddl-check",
      ]);
      expect(res.rows).toEqual([{ value: "ok" }]);
    } finally {
      await db.close();
    }
  });

  it("routes schema-qualified table names through client.schema(schema).from(table)", async () => {
    const { client: baseClient } = createFakeSupabaseClient();
    const seenSchemas: string[] = [];
    const seenTables: string[] = [];
    const schemaAwareClient: SupabaseClientLike = {
      from: (table) => baseClient.from(table),
      schema(name) {
        seenSchemas.push(name);
        return {
          from(table) {
            seenTables.push(table);
            return baseClient.from(table);
          },
        };
      },
    };

    const storage = createSupabaseStorage(schemaAwareClient, { table: "custom_schema.eve_kv" });
    expect(await storage.cas("k1", null, "v1")).toEqual({ ok: true, version: "1" });
    expect(await storage.get("k1")).toEqual({ value: "v1", version: "1" });
    expect(seenSchemas).toEqual(["custom_schema"]);
    expect(seenTables).toEqual(["eve_kv", "eve_kv"]);

    expect(() => createSupabaseStorage(baseClient, { table: "custom_schema.eve_kv" })).toThrow(
      /does not implement schema\(\)/,
    );
  });

  it("handles Unicode code point boundaries safely in list() and deletePrefix()", async () => {
    const { client } = createFakeSupabaseClient();
    const storage = createSupabaseStorage(client);

    await storage.cas("\uFFFFa", null, "v1");
    await storage.cas("\u{1F600}emoji", null, "v2");
    await storage.cas("\u{1FFFF}a", null, "v3");
    await storage.cas("\u{20000}other", null, "v4");
    await storage.cas("\u{10FFFF}a", null, "v5");

    expect(await storage.list("\uFFFF")).toEqual(["\uFFFFa"]);
    expect(await storage.list("\u{1FFFF}")).toEqual(["\u{1FFFF}a"]);
    expect(await storage.list("\u{10FFFF}")).toEqual(["\u{10FFFF}a"]);

    await storage.deletePrefix?.("\uFFFF");
    expect(await storage.get("\uFFFFa")).toBeUndefined();
    expect(await storage.get("\u{1F600}emoji")).toEqual({ value: "v2", version: "1" });

    await storage.deletePrefix?.("\u{1FFFF}");
    expect(await storage.get("\u{1FFFF}a")).toBeUndefined();
    expect(await storage.get("\u{20000}other")).toEqual({ value: "v4", version: "1" });

    await storage.deletePrefix?.("\u{10FFFF}");
    expect(await storage.get("\u{10FFFF}a")).toBeUndefined();
    expect(await storage.get("\u{1F600}emoji")).toEqual({ value: "v2", version: "1" });
  });

  it("runs createRuntime() end-to-end with encryption and wake webhook on supabase()", async () => {
    const { client, tables } = createFakeSupabaseClient();
    const key = new Uint8Array(32).fill(9);
    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Reply via Supabase.",
        model: createScriptedModel(["Persisted in Supabase."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: supabase(client, {
        encryption: { key },
        table: "custom_eve_kv",
        wakeSecret: "supa-secret",
      }),
    });

    try {
      const res = await rt.run("Secret prompt XYZ", { id: "supa-1" });
      expect(res.status).toBe("completed");
      expect(res.text).toBe("Persisted in Supabase.");

      const rows = tables.get("custom_eve_kv");
      expect(rows).toBeDefined();
      expect(rows!.size).toBeGreaterThan(0);
      for (const row of rows!.values()) {
        expect(row.value).not.toContain("Secret prompt XYZ");
        expect(row.value.startsWith("enc1:")).toBe(true);
      }

      const queue = (req: Request) => getRuntimeBackend(rt).handleQueueRequest!(req);
      expect(
        (
          await queue(
            new Request("https://eve.local/api/wake", {
              body: JSON.stringify({}),
              headers: { "content-type": "application/json" },
              method: "POST",
            }),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await queue(
            new Request("https://eve.local/api/wake", {
              body: JSON.stringify({}),
              headers: {
                authorization: "Bearer supa-secret",
                "content-type": "application/json",
              },
              method: "POST",
            }),
          )
        ).status,
      ).toBe(200);
    } finally {
      await rt.close();
    }
  });
});

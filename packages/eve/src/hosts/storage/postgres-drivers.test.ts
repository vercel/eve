import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";

import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { postgres } from "#hosts/runtime/node-strategies.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  normalizePostgresClient,
  type DrizzlePostgresLike,
  type NeonHttpClientLike,
  type PostgresClientLike,
  type PostgresJsLike,
  type PrismaClientLike,
} from "./postgres-drivers.js";
import { createPostgresStorage } from "./postgres-storage.js";

const pglite = await PGlite.create();

afterAll(async () => {
  await pglite.close();
});

function makePostgresJsShim(db: PGlite): PostgresJsLike {
  return Object.assign(() => undefined, {
    async listen(channel: string, onNotify: (payload: string) => void) {
      const unsub = await db.listen(channel, onNotify);
      return { unlisten: unsub };
    },
    async unsafe(query: string, parameters: unknown[] = []) {
      const res = await db.query<Record<string, unknown>>(query, parameters);
      const rows = Object.assign([...res.rows], {
        count: res.affectedRows ?? res.rows.length,
      });
      return rows;
    },
  });
}

function makeNeonHttpShim(db: PGlite): NeonHttpClientLike {
  return Object.assign(() => undefined, {
    async query(text: string, params: unknown[] = []) {
      const res = await db.query<Record<string, unknown>>(text, params);
      return [...res.rows];
    },
  });
}

function makeDrizzleClientShim(db: PGlite): DrizzlePostgresLike {
  return {
    $client: db,
  };
}

function makeDrizzleSessionClientShim(db: PGlite): DrizzlePostgresLike {
  return {
    session: { client: db },
  };
}

function makePrismaShim(
  db: PGlite,
  calls: { queryRaw: number; executeRaw: number },
): PrismaClientLike {
  return {
    async $executeRawUnsafe(query: string, ...values: unknown[]) {
      calls.executeRaw += 1;
      const res = await db.query(query, values);
      return res.affectedRows ?? 0;
    },
    async $queryRawUnsafe<T = Record<string, unknown>[]>(query: string, ...values: unknown[]) {
      calls.queryRaw += 1;
      const res = await db.query<Record<string, unknown>>(query, values);
      return [...res.rows] as T;
    },
  };
}

describe("normalizePostgresClient & universal postgres() strategy", () => {
  const prismaCalls = { executeRaw: 0, queryRaw: 0 };

  const drivers: ReadonlyArray<readonly [string, () => PostgresClientLike]> = [
    ["pg/pglite", () => pglite],
    ["postgres.js", () => makePostgresJsShim(pglite)],
    ["neon-http", () => makeNeonHttpShim(pglite)],
    ["drizzle-$client", () => makeDrizzleClientShim(pglite)],
    ["drizzle-session-client", () => makeDrizzleSessionClientShim(pglite)],
    ["prisma", () => makePrismaShim(pglite, prismaCalls)],
  ];

  it.each(drivers)(
    "round-trips SessionStorage CAS, list, delete, deletePrefix, and runtime.run() over %s",
    async (label, makeClient) => {
      const table = `eve_drv_${label.replaceAll(/[^a-z0-9]/gi, "_")}`;
      const client = makeClient();
      const normalized = normalizePostgresClient(client);
      const storage = createPostgresStorage(normalized, { table });

      expect(await storage.get("k1")).toBeUndefined();

      const c1 = await storage.cas("k1", null, "v1");
      expect(c1).toEqual({ ok: true, version: "1" });
      expect(await storage.cas("k1", null, "dup")).toEqual({ ok: false });
      expect(await storage.get("k1")).toEqual({ value: "v1", version: "1" });

      const c2 = await storage.cas("k1", "1", "v2");
      expect(c2).toEqual({ ok: true, version: "2" });
      expect(await storage.cas("k1", "1", "stale")).toEqual({ ok: false });
      expect(await storage.cas("k1", "not-a-number", "bad")).toEqual({ ok: false });
      expect(await storage.get("k1")).toEqual({ value: "v2", version: "2" });

      await storage.cas("line:s1:0002", null, "b");
      await storage.cas("line:s1:0001", null, "a");
      await storage.cas("line:s2:0001", null, "c");
      expect(await storage.list("line:s1:")).toEqual(["line:s1:0001", "line:s1:0002"]);

      await storage.delete("k1");
      expect(await storage.get("k1")).toBeUndefined();

      await storage.deletePrefix?.("line:s1:");
      expect(await storage.list("line:s1:")).toEqual([]);
      expect(await storage.list("line:s2:")).toEqual(["line:s2:0001"]);

      const rt = createRuntime({
        agent: defineAgent({
          instructions: "Acknowledge driver.",
          model: createScriptedModel([`OK via ${label}`]).model,
          modelContextWindowTokens: 128_000,
        }),
        sessions: postgres(client, { listen: false, table: `${table}_rt` }),
      });

      try {
        const res = await rt.run("ping", { id: `sess-${label}` });
        expect(res.status).toBe("completed");
        expect(res.text).toBe(`OK via ${label}`);
      } finally {
        await rt.close();
      }
    },
  );

  it("batches concurrent history reads without reordering, dropping or caching results", async () => {
    const db = normalizePostgresClient(pglite);
    let queries = 0;
    const storage = createPostgresStorage(
      {
        query(text, values) {
          queries++;
          return db.query(text, values);
        },
      },
      { table: "eve_history_reads" },
    );
    await storage.cas("chunk:a", null, "first");
    await storage.cas("chunk:b", null, "second");
    queries = 0;
    const entries = await Promise.all(
      ["b", "absent", "a", "b"].map((id) => storage.get(`chunk:${id}`)),
    );
    expect(entries.map((entry) => entry?.value)).toEqual(["second", undefined, "first", "second"]);
    expect(queries).toBe(1);
    await storage.delete("chunk:b");
    expect(await storage.get("chunk:b")).toBeUndefined();
  });

  it("routes Prisma SELECT/RETURNING to $queryRawUnsafe and DDL/DELETE to $executeRawUnsafe", () => {
    expect(prismaCalls.queryRaw).toBeGreaterThan(0);
    expect(prismaCalls.executeRaw).toBeGreaterThan(0);
  });

  it("adapts postgres.js listen() returning { unlisten } onto PostgresPubSubQueryable", async () => {
    const jsClient = makePostgresJsShim(pglite);
    const normalized = normalizePostgresClient(jsClient);
    expect(typeof normalized.listen).toBe("function");

    const payloads: string[] = [];
    const unsub = await normalized.listen!("eve_pgjs_test_ch", (payload) => {
      payloads.push(payload);
    });
    await normalized.query("SELECT pg_notify($1, $2)", ["eve_pgjs_test_ch", "sess-42"]);
    await expect.poll(() => payloads).toEqual(["sess-42"]);
    await unsub();
  });

  it("throws actionable errors for unsupported Postgres client values", () => {
    expect(() => normalizePostgresClient(null as never)).toThrow(
      /postgres\(\) requires a Postgres client/,
    );
    expect(() => normalizePostgresClient({} as never)).toThrow(/Unsupported Postgres client/);
    expect(() => normalizePostgresClient({ execute: async () => [] } as never)).toThrow(
      /Unsupported Postgres client/,
    );
  });

  it("does not expose pg.Client.connect() as a pool checkout method", () => {
    const pgClientLike = {
      connect: async () => undefined,
      connectionParameters: { host: "localhost" },
      processID: 42,
      query: async () => ({ rowCount: 0, rows: [] }),
    };
    const normalized = normalizePostgresClient(pgClientLike as never);
    expect(normalized.connect).toBeUndefined();
  });
});

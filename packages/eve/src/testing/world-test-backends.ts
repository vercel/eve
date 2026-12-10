import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWorld as createLocalWorld } from "@workflow/world-local";
import { createWorld as createPostgresWorld } from "@workflow/world-postgres";

import type { World } from "#compiled/@workflow/world/index.js";
import type { WorldActorRuntime } from "#hosts/world/world-actor.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { migrateWorkflowPostgres, openTestPostgres } from "#testing/pglite-pool.js";

export interface TestWorldBackend {
  readonly world: World;
  rawRows(): Promise<Buffer>;
  close(): Promise<void>;
}

export function createTestKeyResolver(seed = 7) {
  const master = new Uint8Array(32).fill(seed);
  return async (runId: string) => {
    const base = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        hash: "SHA-256",
        info: new TextEncoder().encode(runId),
        name: "HKDF",
        salt: new Uint8Array(),
      },
      base,
      256,
    );
    return new Uint8Array(bits);
  };
}

export const sid = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(read: () => Promise<T | undefined>, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

export async function checkedReplay(runtime: WorldActorRuntime, sessionId: string) {
  const checker = createStreamChecker();
  const violations: unknown[] = [];
  const types: string[] = [];
  const lines = [];
  for await (const entry of runtime.lines(sessionId, { follow: false })) {
    lines.push(entry);
    violations.push(...checker.check(entry.line, entry.seq));
    if ("facts" in entry.line) {
      for (const fact of entry.line.facts) types.push((fact as { type: string }).type);
    } else {
      types.push((entry.line.progress as { type: string }).type);
    }
  }
  return { lines, types, violations };
}

export function openLocalWorldBackend(prefix = "eve-world-actor-"): TestWorldBackend {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const world = createLocalWorld({ dataDir }) as World;
  return {
    async close() {
      await world.close?.();
      rmSync(dataDir, { force: true, recursive: true });
    },
    async rawRows() {
      return Buffer.concat(readdirSync(dataDir).map((file) => readFileSync(join(dataDir, file))));
    },
    world,
  };
}

export async function openPostgresWorldBackend(): Promise<TestWorldBackend> {
  const postgres = await openTestPostgres();
  await migrateWorkflowPostgres(postgres.pool);
  const world = createPostgresWorld({ pool: postgres.pool, skipWorkers: true }) as World;
  return {
    async close() {
      await world.close?.();
      await postgres.close();
    },
    async rawRows() {
      const { rows: tables } = await postgres.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'workflow'",
      );
      const parts: Buffer[] = [];
      for (const { table_name } of tables) {
        const { rows } = await postgres.pool.query(`SELECT * FROM "workflow"."${table_name}"`);
        for (const row of rows) {
          for (const value of Object.values(row as Record<string, unknown>)) {
            parts.push(
              Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value) ?? "", "utf8"),
            );
          }
        }
      }
      return Buffer.concat(parts);
    },
    world,
  };
}

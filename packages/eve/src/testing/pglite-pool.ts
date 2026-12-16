import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";

import type { PGlite } from "@electric-sql/pglite";
import pg from "pg";

interface SharedSession {
  connections: number;
  holder?: PgliteSocket;
  readonly queue: (() => void)[];
  readonly sockets: Set<PgliteSocket>;
}

const sessions = new WeakMap<PGlite, SharedSession>();
const LISTEN = /^\s*(UN)?LISTEN\s+"?([A-Za-z_][\w$]*)"?\s*;?\s*$/i;

function splitMessages(buffer: Buffer, started: boolean): { messages: Buffer[]; rest: Buffer } {
  const messages: Buffer[] = [];
  let offset = 0;
  let first = !started;
  while (true) {
    const header = first ? 4 : 5;
    if (buffer.length - offset < header) break;
    const length = first ? buffer.readInt32BE(offset) : 1 + buffer.readInt32BE(offset + 1);
    if (buffer.length - offset < length) break;
    messages.push(buffer.subarray(offset, offset + length));
    offset += length;
    first = false;
  }
  return { messages, rest: buffer.subarray(offset) };
}

class PgliteSocket extends Duplex {
  readonly channels = new Set<string>();
  private readonly db: PGlite;
  private readonly session: SharedSession;
  private readonly prefix: string;
  private pending: Buffer = Buffer.alloc(0);
  private started = false;

  constructor(db: PGlite, session: SharedSession) {
    super();
    this.db = db;
    this.session = session;
    this.prefix = `c${(session.connections += 1)}_`;
    session.sockets.add(this);
  }

  connect(): this {
    queueMicrotask(() => this.emit("connect"));
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
    this.pending = Buffer.concat([this.pending, chunk]);
    this.pump().then(() => callback(), callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.detach().then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.detach().then(
      () => callback(error),
      () => callback(error),
    );
  }

  private async pump(): Promise<void> {
    const { messages, rest } = splitMessages(this.pending, this.started);
    this.pending = rest;
    if (messages.length === 0) return;
    const startup = this.started ? [] : messages.splice(0, 1);
    this.started = true;
    const terminate = messages.findIndex((message) => message[0] === 0x58);
    const batch = [
      ...startup,
      ...(terminate === -1 ? messages : messages.slice(0, terminate)).map((message) =>
        this.sniff(message),
      ),
    ];
    if (batch.length > 0) {
      await this.acquire();
      const output = Buffer.from(await this.db.execProtocolRaw(Buffer.concat(batch)));
      this.route(output);
    }
    if (terminate !== -1) {
      await this.detach();
      this.push(null);
    }
  }

  private sniff(message: Buffer): Buffer {
    const type = message[0];
    if (type === 0x51) {
      const match = LISTEN.exec(message.subarray(5, message.length - 1).toString("utf8"));
      if (match !== null && match[1] === undefined) this.channels.add(match[2]!);
      else if (match !== null) this.channels.delete(match[2]!);
      return message;
    }
    if (type === 0x50) return this.renamed(message, 5);
    if (type === 0x42) return this.renamed(message, message.indexOf(0, 5) + 1);
    if ((type === 0x44 || type === 0x43) && message[5] === 0x53) return this.renamed(message, 6);
    return message;
  }

  private renamed(message: Buffer, at: number): Buffer {
    const end = message.indexOf(0, at);
    if (end === at) return message;
    const name = Buffer.from(`${this.prefix}${message.subarray(at, end).toString("utf8")}`);
    const next = Buffer.concat([message.subarray(0, at), name, message.subarray(end)]);
    next.writeInt32BE(next.length - 1, 1);
    return next;
  }

  private route(output: Buffer): void {
    const own: Buffer[] = [];
    let status: number | undefined;
    for (let offset = 0; offset < output.length;) {
      const length = 1 + output.readInt32BE(offset + 1);
      const message = output.subarray(offset, offset + length);
      offset += length;
      if (message[0] === 0x5a) status = message[5];
      if (message[0] !== 0x41) {
        own.push(message);
        continue;
      }
      const channelEnd = message.indexOf(0, 9);
      const channel = message.subarray(9, channelEnd).toString("utf8");
      for (const socket of this.session.sockets) {
        if (socket.channels.has(channel)) socket.push(Buffer.from(message));
      }
    }
    if (own.length > 0) this.push(Buffer.concat(own));
    if (status === 0x49) this.release();
  }

  private acquire(): Promise<void> {
    if (this.session.holder === this) return Promise.resolve();
    if (this.session.holder === undefined) {
      this.session.holder = this;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.session.queue.push(() => {
        this.session.holder = this;
        resolve();
      }),
    );
  }

  private release(): void {
    if (this.session.holder !== this) return;
    this.session.holder = undefined;
    this.session.queue.shift()?.();
  }

  private async detach(): Promise<void> {
    this.session.sockets.delete(this);
    this.channels.clear();
    if (this.session.holder !== this) return;
    const rollback = Buffer.from("ROLLBACK\0");
    const query = Buffer.alloc(5);
    query.write("Q", 0);
    query.writeInt32BE(4 + rollback.length, 1);
    await this.db.execProtocolRaw(Buffer.concat([query, rollback])).catch(() => undefined);
    this.release();
  }
}

export function createPglitePool(db: PGlite, options: { readonly max?: number } = {}): pg.Pool {
  let session = sessions.get(db);
  if (session === undefined) {
    session = { connections: 0, queue: [], sockets: new Set() };
    sessions.set(db, session);
  }
  const shared = session;
  return new pg.Pool({
    database: "postgres",
    host: "pglite",
    max: options.max ?? 4,
    password: "pglite",
    stream: () => new PgliteSocket(db, shared),
    user: "postgres",
  } as pg.PoolConfig);
}

export function workflowPostgresMigrationsFolder(): string {
  const require = createRequire(import.meta.url);
  const entry = require.resolve("@workflow/world-postgres");
  return join(dirname(entry), "..", "src", "drizzle", "migrations");
}

export async function migrateWorkflowPostgres(pool: pg.Pool): Promise<readonly string[]> {
  const folder = workflowPostgresMigrationsFolder();
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    readonly entries: readonly { readonly tag: string; readonly when: number }[];
  };
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA IF NOT EXISTS "workflow_drizzle"`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS "workflow_drizzle"."workflow_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
    );
    const { rows } = await client.query<{ created_at: string }>(
      `SELECT created_at FROM "workflow_drizzle"."workflow_migrations"`,
    );
    const recorded = new Set(rows.map((row) => Number(row.created_at)));
    for (const { tag, when } of journal.entries) {
      if (recorded.has(when)) continue;
      const sql = readFileSync(join(folder, `${tag}.sql`), "utf8");
      for (const statement of sql.split("--> statement-breakpoint")) {
        if (statement.trim() !== "") await client.query(statement);
      }
      await client.query(
        `INSERT INTO "workflow_drizzle"."workflow_migrations" (hash, created_at) VALUES ($1, $2)`,
        [tag, when],
      );
      applied.push(tag);
    }
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface TestPostgres {
  readonly engine: string;
  readonly pool: pg.Pool;
  close(): Promise<void>;
}

export async function openTestPostgres(
  url: string | undefined = process.env.POSTGRES_URL,
): Promise<TestPostgres> {
  if (url !== undefined && url !== "") {
    const pool = new pg.Pool({ connectionString: url, max: 8 });
    const { rows } = await pool.query<{ version: string }>("SELECT version()");
    return { close: () => pool.end(), engine: rows[0]!.version, pool };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create();
  const pool = createPglitePool(db);
  const { rows } = await pool.query<{ version: string }>("SELECT version()");
  return {
    async close() {
      await pool.end();
      await db.close();
    },
    engine: `PGlite ${rows[0]!.version}`,
    pool,
  };
}

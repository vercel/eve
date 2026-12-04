---
title: "Experimental Session Hosts"
description: "Run sessions on your own key-value store or a Workflow world with agent/platform.ts."
---

`agent/platform.ts` chooses where a deployed agent keeps its sessions. Export `definePlatform()` from `eve/experimental/platform` and give it a `sessions` host. The API is experimental and can change in any release. Without the file, eve runs sessions on its configured Workflow world.

```ts title="agent/platform.ts"
import { definePlatform, store } from "eve/experimental/platform";
import { postgresStorage } from "./lib/postgres-storage";

export default definePlatform({
  async context() {
    return { storage: await postgresStorage(process.env.DATABASE_URL!) };
  },
  deployment: () => ({
    environment: () => "production",
    deploymentId: () => process.env.GIT_SHA,
    host: () => process.env.PUBLIC_HOST,
    scope: () => undefined,
  }),
  sessions: (_app, { storage }) => store(storage),
});
```

`deployment` is required. Every other field is optional. Factories run synchronously when the server starts, so do async setup, such as opening a database pool, in `context()`, and read the result from each factory's second argument.

## Session hosts

| Host                      | Where sessions live                                          | Use it for                                                       |
| ------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| `store(storage)`          | Your key-value store                                         | Self-hosting on Postgres, Redis, SQLite, or a similar store      |
| `memory()`                | The server's memory                                          | Tests and throwaway servers; sessions end when the process stops |
| `localWorld({ dataDir })` | A local Workflow world in `dataDir`, default `.eve/sessions` | Single-machine servers that keep sessions on local disk          |
| `vercelWorld()`           | The deployment's Vercel Workflow world                       | Agents on Vercel that run sessions without Workflow replay       |

On every host, a session keeps its history across server restarts and redeploys. Several server processes can share one store or world. Only one of them runs a given session at a time.

## Implement a key-value store

`store()` takes an object with these methods. Values are bytes.

```ts title="agent/lib/postgres-storage.ts"
import type { SessionStorage } from "eve/experimental/platform";
import pg from "pg";

export async function postgresStorage(connectionString: string): Promise<SessionStorage> {
  const pool = new pg.Pool({ connectionString });
  await pool.query(
    'CREATE TABLE IF NOT EXISTS eve_kv (key text PRIMARY KEY COLLATE "C", value bytea NOT NULL)',
  );
  const bytes = (row?: { value: Buffer }) =>
    row === undefined ? undefined : new Uint8Array(row.value);
  return {
    async get(key) {
      return bytes((await pool.query("SELECT value FROM eve_kv WHERE key = $1", [key])).rows[0]);
    },
    async put(key, value) {
      await pool.query(
        "INSERT INTO eve_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2",
        [key, Buffer.from(value)],
      );
    },
    async delete(key) {
      await pool.query("DELETE FROM eve_kv WHERE key = $1", [key]);
    },
    async compareAndSet(key, expected, next) {
      const result =
        expected === undefined
          ? await pool.query(
              "INSERT INTO eve_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
              [key, Buffer.from(next)],
            )
          : await pool.query("UPDATE eve_kv SET value = $3 WHERE key = $1 AND value = $2", [
              key,
              Buffer.from(expected),
              Buffer.from(next),
            ]);
      return result.rowCount === 1;
    },
    async list(prefix) {
      const result = await pool.query(
        "SELECT key FROM eve_kv WHERE key >= $1 AND key < $2 ORDER BY key",
        [prefix, `${prefix}\uffff`],
      );
      return result.rows.map((row) => row.key);
    },
  };
}
```

| Method                               | Required                         | What eve uses it for                                                                                                                                  |
| ------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get`, `put`, `delete`               | Yes                              | Reading and writing session data                                                                                                                      |
| `compareAndSet(key, expected, next)` | Yes, unless `singleWriter: true` | Making sure only one process writes a session. `expected` is `undefined` to create a key only if it is absent. Return `true` when the write happened. |
| `getMany(keys)`                      | No                               | Reading several keys in one round trip                                                                                                                |
| `list(prefix)`                       | No                               | Finding sessions whose timeout or recovery is due after a restart                                                                                     |
| `subscribe(key, onChange)`           | No                               | Waking readers when a key changes, such as Postgres `LISTEN` or Redis pub/sub. Without it, eve polls. Return a function that unsubscribes.            |

`store(storage, { singleWriter: true })` drops the `compareAndSet` requirement. Use it only when one process ever opens the store, such as a SQLite file that a single server owns.

## Recovery

A session that stops mid-turn, because its server crashed or lost the store, resumes on another server process after about a minute. When the store implements `list`, each server checks for these sessions when it starts and every few seconds after, and session timeouts fire on time even when the process that last ran the session is gone. Without `list`, a stopped turn resumes when the session receives its next message.

## Limits

- Hosts run on long-running servers that you start with `eve build` and `eve start`. `eve dev` and `eve eval` ignore `agent/platform.ts` and run sessions in memory.
- Workflow tools, promoted tasks, and subagent calls run in the server process that started them. If that process stops, the session continues, but a run it had in progress does not finish.
- Remote agents are not supported on these hosts.
- On `vercelWorld()`, a turn interrupted by the function stopping resumes only when the session receives its next message.

To keep sessions on a Workflow world, omit `agent/platform.ts`, or omit `sessions` from it. See [Self-hosting](/docs/guides/deployment/self-hosting) for the rest of a self-hosted setup.

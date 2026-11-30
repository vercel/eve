---
title: Platforms
description: Declare where an eve application runs in agent/platform.ts
---

Platforms let you run an eve application on your own infrastructure, durable store, replay engine, or runtime (such as Node + Postgres, Kubernetes + Redis, Cloudflare Workers, or a browser) without changing the agent itself.

<Callout type="warn">
  Platforms are experimental and may change in any release. Import the platform API from `eve/platform` using its `experimental_*` exports.
</Callout>

## Declaring a platform

Create `agent/platform.ts` (or `platform.ts` in a flat project without an `agent/` directory) and export the result of `experimental_definePlatform()` as the default export. Every field is optional. Without this file, eve uses its built-in Vercel platform.

```ts title="agent/platform.ts"
import { experimental_definePlatform, experimental_memory } from "eve/platform";

export default experimental_definePlatform({
  sessions: experimental_memory(),
});
```

Restart `eve dev` after adding, changing, or removing `agent/platform.ts`.

## Composing platforms (`extends` and `experimental_vercel`)

Pass `extends: experimental_vercel` (or any shared base platform) to override only the capabilities you need:

```ts title="agent/platform.ts"
import { experimental_definePlatform, experimental_vercel } from "eve/platform";
import { postgresDocuments } from "./lib/postgres-documents";

export default experimental_definePlatform({
  extends: experimental_vercel,
  async runtime({ onClose }) {
    const pool = createPool(process.env.DATABASE_URL!);
    onClose(() => pool.end());
    return {
      documents: postgresDocuments(pool),
    };
  },
});
```

## Durable sessions on any key-value store

Pass `experimental_store(kv)` with a 3-method string key-value store (`get`, `set`, `delete`), plus optional `setIfAbsent` (for multi-replica atomicity) and `wake` (for queues, alarms, or serverless hosts):

```ts
interface ExperimentalSessionStorage {
  get(
    key: string,
    options: { readonly shard: string },
  ): string | undefined | Promise<string | undefined>;
  set(key: string, value: string, options: { readonly shard: string }): void | Promise<void>;
  delete(key: string, options: { readonly shard: string }): void | Promise<void>;
  setIfAbsent?(
    key: string,
    value: string,
    options: { readonly shard: string },
  ): boolean | Promise<boolean>;
  wake?(sessionId: string, options?: { readonly at?: number }): void | Promise<void>;
}
```

eve handles key namespaces, address claims, inbox ordering, deduplication, streaming, and large-blob offloading on top of these three methods.

- **Single-node or browser:** omit `wake` — eve wakes sessions automatically.
- **Multi-replica Node / Kubernetes:** call `wakeSession(id)` from `runtime({ onClose, wakeSession })` inside your queue worker (BullMQ, SQS, Pub/Sub) with no custom entrypoint.
- **Workflow Worlds:** pass `sessions: experimental_workflow({ world: "@workflow/world-postgres" })`.
- **Custom replay engines (Temporal, Restate, Inngest):** pass `sessions: experimental_engine(adapter)` and call `experimental_runSession(sessionId, input, host)` inside your workflow or handler.

## Example: Cloudflare Workers (zero SQL)

```ts title="agent/platform.ts"
import { experimental_definePlatform, experimental_store } from "eve/platform";

export default experimental_definePlatform({
  build: { entry: "worker.ts", target: "web", outDir: "dist" },
  async runtime() {
    const { env } = await import("cloudflare:workers");
    const stub = (id: string) => env.EVE.get(env.EVE.idFromName(id));
    return {
      sessions: experimental_store({
        get: (k, { shard }) => stub(shard).get(k),
        set: (k, v, { shard }) => stub(shard).set(k, v),
        delete: (k, { shard }) => stub(shard).del(k),
        setIfAbsent: (k, v, { shard }) => stub(shard).setIfAbsent(k, v),
        wake: (sessionId, { at } = {}) => stub(sessionId).wake(sessionId, at),
      }),
    };
  },
});
```

```ts title="worker.ts"
import { experimental_createHandler, experimental_wakeSession } from "eve:app";
import { DurableObject } from "cloudflare:workers";

export default experimental_createHandler();

export class Eve extends DurableObject {
  get(k: string) {
    return this.ctx.storage.get<string>(k);
  }
  set(k: string, v: string) {
    return this.ctx.storage.put(k, v);
  }
  async del(k: string) {
    await this.ctx.storage.delete(k);
  }
  async setIfAbsent(k: string, v: string) {
    if ((await this.ctx.storage.get(k)) !== undefined) return false;
    await this.ctx.storage.put(k, v);
    return true;
  }
  async wake(sessionId: string, at?: number) {
    await this.ctx.storage.put("__wake", sessionId);
    const target = at ?? Date.now() + 10;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || target < current) {
      await this.ctx.storage.setAlarm(target);
    }
  }
  async alarm() {
    const id = await this.ctx.storage.get<string>("__wake");
    if (id) await experimental_wakeSession(id);
  }
}
```

`experimental_createHandler()` and `experimental_wakeSession()` from `eve:app` load instrumentation, configure `AsyncLocalStorage`, memoize application boot, and forward `ctx.waitUntil` automatically.

## Configuration reference

| Field                               | When it runs    | What it sets                                                                                 |
| ----------------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `extends`                           | Build + runtime | Base platform declaration to inherit from (for example `experimental_vercel`).               |
| `build`                             | Build time only | `{ entry?, target?: "node" \| "web", outDir? }`.                                             |
| `sessions`                          | Build + runtime | Static session strategy (`experimental_workflow({ world })` or `experimental_memory()`).     |
| `runtime({ onClose, wakeSession })` | Once at boot    | Returns `{ sessions?, documents?, sandbox?, schedules?, deployment?, fetch?, verifyOidc? }`. |

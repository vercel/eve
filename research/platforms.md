---
issue: https://github.com/vercel/eve/pull/6661
status: in-progress
last_updated: "2026-11-30"
---

# Platforms for eve

## Summary

eve already runs on hosts other than Vercel, such as a self-hosted Node server with the Postgres
World. Today only Vercel has a formal contract. On other hosts, eve falls back to defaults or to
code that reads `VERCEL*` variables directly.

This design gives eve a small, host-neutral platform contract:

- One optional file, `agent/platform.ts` (or `platform.ts` in flat projects), exports
  `experimental_definePlatform()` from `eve/platform`.
- `experimental_definePlatform()` separates build-time packaging (`build`) from boot-time setup
  (`runtime({ onClose })`), with no `Context` generic and no per-field factory wrappers.
- Durable sessions run through one `sessions` strategy: `experimental_workflow({ world })`, `experimental_store(kv)` over a
  3-method string key-value store (`get`, `set`, `delete`, plus optional `setIfAbsent` and `wake`),
  or `experimental_memory()`.
- Custom entry hosts (such as edge workers or browsers) import `experimental_createHandler()` and
  `experimental_wakeSession(id)` from `eve:app`.
- Inside eve, Vercel itself is declared through the same internal platform seam, and mechanical
  guard rules block generic code from reading Vercel internals directly.

## Background

This section is for a reader who knows TypeScript servers, but not eve or durable execution.

### How eve runs an agent

An agent is a directory of files: instructions, tools, channels, and schedules. `eve build`
compiles the directory into a runnable server or entry bundle. A message from a channel (such as
HTTP or Slack) reaches a route of that server.

The route delivers the message to a session. A session is one conversation that can last for days
and wait between turns. Each turn calls the model and tools until the agent replies.

```text
channel ──► route ──► session runtime ──► durable engine ──► session program
                                               │                    │ step("turn", …)
                                               ▼                    ▼
                                      engine storage             steps ──► sandbox, memory,
                                                                           model, traces
```

### Why sessions need durable persistence

A server process or isolate can stop at any time during a crash, scale-down, or deploy. A session
must continue after that stop without repeating work, such as sending the same reply twice.

eve runs each session as a sequence of durable steps. The engine keeps the session's inbox, stream,
and checkpointed record. When a process restarts or wakes on a timer, the session resumes from its
last checkpoint.

On `main`, the only engine is the Workflow SDK, which stores state in a "World" (local disk,
Postgres, or Vercel). Other hosts — such as Kubernetes with Redis/Postgres, Cloudflare Workers with
Durable Objects, or a browser with IndexedDB — need a way to persist and wake sessions without
requiring the Workflow SDK.

### What eve needs from the host

Beyond durable sessions, eve asks a few optional questions that only the host can answer:

- **Packaging:** Does eve emit a Node server, or bundle a custom entrypoint for a host runtime?
- **Services:** Where do memory documents stay? Where do sandboxes run? What fires schedules?
- **Environment & auth:** What is the deployment host/environment? How do untrusted outbound fetches
  or inbound platform OIDC checks work?

A platform is the set of answers for one host. When `agent/platform.ts` is absent, eve uses its
built-in Vercel platform.

### Terms

| Term               | Meaning in this document                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| Platform           | `agent/platform.ts`, exporting `experimental_definePlatform()`                                                 |
| App                | One started instance of the application: its platform, durable engine, and lifetime                            |
| Lifetime           | Cleanup callbacks (`onClose`) that run when an app or session stops                                            |
| Session strategy   | How sessions persist and wake: `experimental_workflow()`, `experimental_store(kv)`, or `experimental_memory()` |
| World              | Storage backend of the Workflow SDK (only used by `experimental_workflow()`)                                   |
| Session program    | Node-free control loop of one session, from start to end                                                       |
| Delivery & address | A message sent to a session; the address identifies the target session                                         |
| Park               | A session saves its record and stops running until the next delivery or timer wake                             |
| Entry build        | A build where a host module (`build.entry`) owns HTTP ingress via `eve:app`                                    |

## Problem

On `main`, eve has five structural problems:

1. **Boot order is implicit.** Generated modules run in import order and write results into process
   globals such as the hosts registry (`Symbol.for("eve.hosts")`) and the default runtime session.
2. **Generic code knows Vercel.** 41 modules in `packages/eve/src` read `process.env.VERCEL*`, and
   generic modules import `@vercel/sandbox`, `@vercel/oidc`, and `@vercel/functions` directly.
3. **No type describes what a host provides.** Non-Vercel hosts can supply a document store,
   sandbox, or schedule provider only by passing options to each individual definition.
4. **The durable contract has the shape of Workflow.** `DurableHost` in `execution/hosts.ts` has
   nine members; `runStatus()` and `cancelRun()` take Workflow run IDs, and `installDurableHost()`
   writes into a process global.
5. **State is per process, not per application.** Two apps or tests in one process share the hosts
   registry and runtime session state.

## Public API

### The platform file

Create `agent/platform.ts` (or `platform.ts` in flat projects without an `agent/` directory) and
export the result of `experimental_definePlatform()` as the default export. Every field is optional.

`eve/platform` exports `experimental_definePlatform`, `store`, `memory`, `workflow`, `engine`,
`runSession`, and `experimental_vercel`.

```ts
// ── eve/platform ───────────────────────────────────────────────

export function experimental_definePlatform(config?: PlatformConfig): PlatformDeclaration;
export function experimental_store(kv: SessionStorage): SessionStrategy;
export function experimental_memory(): SessionStrategy;
export function experimental_workflow(options?: WorkflowOptions): SessionStrategy;
export function experimental_engine(adapter: DurableSessionEngine): SessionStrategy;
export const experimental_vercel: PlatformDeclaration;

export interface ExperimentalPlatformConfig {
  /** Optional base platform to inherit from (for example `experimental_vercel` or a shared company platform). */
  readonly extends?: PlatformDeclaration;
  /** Build-time packaging. Read by `eve build`; never runs at runtime. */
  readonly build?: PlatformBuild;
  /**
   * Static session strategy when known at build time (required for `experimental_workflow({ world })`,
   * optional for `experimental_memory()`). Omit to configure `sessions` inside `runtime()`, or omit both
   * to use eve's default Workflow engine.
   */
  readonly sessions?: SessionStrategy;
  /**
   * Runtime setup. Called once when the app boots (never during `eve build`).
   * Use normal local variables (DB pools, host env bindings, etc.), `onClose()` for cleanup,
   * and `wakeSession()` to wake sessions from queue consumers or timers.
   */
  runtime?(lifecycle: PlatformLifecycle): PlatformRuntime | Promise<PlatformRuntime>;
}

export interface ExperimentalPlatformBuild {
  /** Custom HTTP entrypoint file (relative to project root) when the host owns ingress. */
  readonly entry?: string;
  /** Target runtime for custom entry builds. `"web"` selects non-Node twins. Default `"node"`. */
  readonly target?: "node" | "web";
  /** Build output directory (relative to project root). Default `".output"`. */
  readonly outDir?: string;
}

export interface ExperimentalPlatformLifecycle {
  /** Registers a cleanup callback that runs when the application shuts down. */
  onClose(cleanup: () => void | Promise<void>): void;
  /**
   * Wakes a session inside this running app. Call from a queue consumer (SQS, BullMQ, Pub/Sub),
   * scheduler, or custom wake loop — works on both eve's default Node server and custom entries.
   */
  wakeSession(sessionId: string): Promise<void>;
}

export interface ExperimentalPlatformRuntime {
  /** How sessions execute and persist (`experimental_store(kv)` or `experimental_memory()`). */
  readonly sessions?: SessionStrategy;
  /** Default backend for `fileMemory()` (S3, R2, Postgres, etc.). */
  readonly documents?: MemoryDocumentBackend;
  /** Default sandbox environment for `defineSandbox()` (Docker + gVisor, Firecracker, Vercel, etc.). */
  readonly sandbox?: SandboxEnvironment;
  /** Default provider for `defineDynamicSchedules()`. */
  readonly schedules?: ScheduleProvider;
  /** Deployment metadata reported by eve. */
  readonly deployment?: PlatformDeployment;
  /** Outbound fetch for untrusted URLs (when `undici` is unavailable). */
  readonly fetch?: typeof fetch;
  /** Inbound platform OIDC caller verification. */
  readonly verifyOidc?: (input: OidcCallerInput) => OidcCallerVerdict;
}

export interface ExperimentalPlatformDeployment {
  readonly environment?: "development" | "preview" | "production";
  readonly deploymentId?: string;
  readonly host?: string;
  readonly scope?: { readonly orgId?: string; readonly projectId?: string };
  readonly revision?: {
    readonly deployedAt: string | undefined;
    readonly gitBranch: string | undefined;
    readonly gitSha: string | undefined;
  };
}

export interface ExperimentalSessionStorage {
  get(
    key: string,
    options: { readonly shard: string },
  ): string | undefined | Promise<string | undefined>;
  set(key: string, value: string, options: { readonly shard: string }): void | Promise<void>;
  delete(key: string, options: { readonly shard: string }): void | Promise<void>;
  /** Optional atomic create-if-absent for multi-replica stores (Redis `SET NX`, Postgres `ON CONFLICT`). */
  setIfAbsent?(
    key: string,
    value: string,
    options: { readonly shard: string },
  ): boolean | Promise<boolean>;
  /** Optional wake hook for serverless/queued hosts (alarms, SQS, Pub/Sub). Omit for in-process runtimes. */
  wake?(sessionId: string, options?: { readonly at?: number }): void | Promise<void>;
}

export interface ExperimentalWorkflowOptions {
  /** Module specifier of a `@workflow/world-*` package. */
  readonly world?: string;
}

/** First-class adapter for custom replay engines (Temporal, Restate, Inngest, etc.). */
export interface ExperimentalDurableSessionEngine {
  start(sessionId: string, input: unknown): Promise<void>;
  signal(sessionId: string, event: unknown): Promise<void>;
  status(sessionId: string): Promise<"running" | "parked" | "ended" | undefined>;
  sessionFor?(address: string): Promise<string | undefined>;
  readStream(sessionId: string, from: number): AsyncIterable<{ readonly position: number; readonly line: string }>;
}

/** Host passed to `experimental_runSession()` inside a custom engine's workflow/handler. */
export interface ExperimentalEngineSessionHost {
  step<T>(name: string, run: () => Promise<T>): Promise<T>;
  waitForEvent(timeoutMs?: number): Promise<unknown | undefined>;
  now(): number;
  emit(line: string): Promise<void>;
}

export function experimental_runSession(
  sessionId: string,
  input: unknown,
  host: EngineSessionHost,
): Promise<void>;

export interface ExperimentalPlatformDeclaration {
  /* opaque */
}
export interface ExperimentalSessionStrategy {
  /* opaque */
}
```

### Custom entrypoints (`eve:app`)

When `build.entry` is set, the host owns HTTP ingress and imports two helpers from `eve:app`:

```ts
// ── eve:app ─────────────────────────────────────────────────────────────────

export function experimental_createHandler(): {
  fetch(
    request: Request,
    env?: unknown,
    ctx?: { waitUntil?(work: Promise<unknown>): void },
  ): Promise<Response>;
};
export function wakeSession(sessionId: string): Promise<void>;
```

`experimental_createHandler()` and `wakeSession()` load instrumentation, wire `AsyncLocalStorage`, memoize
application boot, and forward `ctx.waitUntil` automatically.

### Defaults when omitted

Creating `agent/platform.ts` replaces the built-in Vercel platform completely — nothing merges.
Agent files (`agent/sandbox/*.ts`, `agent/memory/*.ts`, `agent/schedules/*.ts`) stay portable and
declare _what_ the agent needs (seed files, schemas, schedules); `agent/platform.ts` declares
_where and how_ the host runs them. Individual definitions can still pass an explicit `backend` or
`provider` when one resource needs to override the platform default.

Any omitted field falls back to eve's host-neutral default:

| Field        | Default when omitted                                                           |
| ------------ | ------------------------------------------------------------------------------ |
| `sessions`   | Workflow engine with `agent.ts`'s configured World or the local World          |
| `documents`  | Local disk store in `eve dev` only; production requires a backend              |
| `sandbox`    | Docker, then `just-bash` in `eve dev`                                          |
| `schedules`  | None (collections pass `provider` directly); authored schedules use Nitro cron |
| `deployment` | All fields `undefined`                                                         |
| `fetch`      | `globalThis.fetch` under `build.target: "web"`, `undici` guarded fetch on Node |
| `verifyOidc` | Generic OIDC verification without host-specific project rules                  |
| `build`      | eve's Node server (`node-server` preset, `.output`)                            |

### How `SessionStorage` works

`experimental_store(kv)` builds a complete durable engine on top of three string KV methods (`get`, `set`,
`delete`):

- **eve owns the data model:** key namespaces, canonical address claims, 1-based inbox ordering,
  delivery deduplication, stream line ordering, checkpoint records, >256 KiB blob offloading, and
  session-code checks.
- **Sharding (`options.shard`):** session-scoped keys pass `sessionId`; address mappings pass
  `"addresses"`. Flat stores (Postgres, Redis, DynamoDB, IndexedDB, `localStorage`) ignore
  `options.shard`; partitioned stores (Durable Objects, sharded tables) route by it without parsing
  key prefixes.
- **Concurrency (`setIfAbsent`):** multi-replica stores provide `setIfAbsent` (such as Redis
  `SET NX` or Postgres `INSERT ... ON CONFLICT DO NOTHING`) for atomic session start, address
  claims, inbox append, and stream append. Single-writer stores can omit it.
- **Waking (`wake`):** serverless or queued hosts implement `wake(sessionId, { at })` (alarms,
  SQS, Pub/Sub) and invoke `experimental_wakeSession(sessionId)` when due. In-process hosts (single-node
  servers, browsers) omit `wake` and let eve schedule timers automatically.
- **Sync or async:** every method accepts a plain value or a `Promise`, so `localStorage`,
  `better-sqlite3`, and `Map` need no `async` wrappers.

### Custom replay engines (`experimental_engine()` and `experimental_runSession()`)

Platforms built on a replay engine (such as Temporal, Restate, or Inngest) plug directly into
`sessions` with `experimental_engine(adapter)` (`start`, `signal`, `status`, `readStream`). Inside the engine's
workflow or handler, call `experimental_runSession(sessionId, input, host)` with four host methods (`step`,
`waitForEvent`, `now`, `emit`) so eve's session program runs natively on that engine's replay loop.

### Out of scope

- **Vendor-specific adapters inside `eve`:** eve ships no Cloudflare, AWS, GCP, or Temporal
  packages; those belong in user code or separate adapter packages.
- **Vercel-only developer tools:** the Discord relay daemon and `eve dev` model broker remain
  outside the platform contract.

### Composing platforms (`extends` and `experimental_vercel`)

Pass `extends: basePlatform` to override only the fields you need — works with eve's exported
`experimental_vercel` platform or any shared company platform:

```ts
// agent/platform.ts
import { experimental_definePlatform, experimental_vercel } from "eve/platform";
import { postgresDocuments } from "./lib/postgres-documents";

export default experimental_definePlatform({
  extends: experimental_vercel,
  async runtime({ onClose }) {
    const pool = createPool(process.env.DATABASE_URL!);
    onClose(() => pool.end());
    return { documents: postgresDocuments(pool) };
  },
});
```

`build` shallow-merges `{ ...base.build, ...override.build }`, and `runtime(lifecycle)` runs the
base then the override and shallow-merges the returned `PlatformRuntime`.

### Portable subagents and `defineWorkflowTool`

Subagents and `defineWorkflowTool` must work on **every** session strategy (`experimental_workflow()`,
`experimental_store(kv)`, `experimental_memory()`, and `experimental_engine()`), without requiring Vercel Workflows:

- **Subagents:** run as child sessions on the active `Durable` engine (`start` / `deliver` /
  `readStream`) rather than requiring Workflow-specific `runs`.
- **`defineWorkflowTool`:** its `ctx` exposes portable durable primitives (`ctx.step(name, fn)`,
  `ctx.sleep(ms)`, `ctx.hook(token)`). On `experimental_workflow()`, they map onto Workflow SDK steps, sleep,
  and hooks (and existing `"use workflow"` files keep working unchanged). On `experimental_store(kv)` /
  `experimental_memory()` / `experimental_engine()`, `ctx.step` checkpoints results into session storage, `ctx.sleep`
  schedules a wake, and `ctx.hook` routes through `app.hosts`. Legacy `"use workflow"` files that
  import `@workflow/core` directly remain Workflow-only and report a build-time error pointing to
  the portable `ctx.step` / `ctx.sleep` / `ctx.hook` API.

### Cold-start budget

`compiled-artifacts-instrumentation.mjs` loads before any route or tool runs and only needs
`deployment` + `telemetry`. The built-in Vercel declaration must keep `vercelBuild` build-time
only and lazy-import heavy SDKs (`@vercel/sandbox`, `@vercel/blob`, `@vercel/schedules`, `jose`,
`@vercel/oidc`) on first use rather than at top-level import of `platform/vercel/declaration.ts`.
This eliminates the ~86 ms / ~600 KB instrumentation cold-start regression measured against `main`.

## Architecture and lifecycle

### Build vs. runtime boundary

`eve build` imports `agent/platform.ts` to read `build` and static `sessions` (so
`experimental_workflow({ world })` can contribute its build routes and enable `"use workflow"`). `eve build`
never calls `runtime()`.

At runtime, a generated seam module exports the selected declaration (either `agent/platform.ts` or
eve's built-in Vercel declaration). Every part of eve reads the platform through this seam — no
backdoors to Vercel code exist.

### App, boot phases, and lifetimes

Boot runs in ordered phases that produce one explicit `App` (`{ platform, durable, hosts,
lifetime }`):

```text
phase 1: platform   ──► calls runtime({ onClose }) once, creates platform entities
phase 2: queue      ──► installs queue namespace
phase 3: artifacts  ──► registers compiled agent loader (Node disk or bundled memory)
phase 4: durable    ──► starts the selected session engine
phase 5: triggers   ──► registers authored schedules
phase 6: telemetry  ──► starts instrumentation providers
```

Routes receive the `App` explicitly, turns read it from the request's `AsyncLocalStorage` context,
and Workflow steps bind it when restoring step context. When an app stops, `endLifetime` runs every
`onClose` callback and rethrows the first error.

### Internal engine layering

Under the small public facade, eve keeps a clean internal engine contract:

- **`Durable`:** generic session operations (`start`, `deliver`, `sessionFor`, `readStream`, `tail`,
  `status`) plus optional `runs` hooks for Workflow.
- **Node-free session program (`src/execution/session/`):** runs turns, inbox admission, parking,
  and checkpoints through `RunSessionHost`, with zero Node built-ins (enforced by guard rule 74).
- **Store engine (`storeDurable` + `SessionStore`):** drives the session program on top of a
  checkpointed `SessionRecord`, with `SessionStorage` adapted onto `SessionStore`.
- **Web twins (`src/runtime-env/*.web.ts`):** swap Node-only modules (OTel registration,
  `child_process`, `AsyncLocalStorage` lookup, compiled-agent loading) cleanly when `build.target:
  "web"` is selected.

Custom replay engines (such as Temporal or Restate) fit this same internal `RunSessionHost` +
`SessionSteps` layer if exposed in a future low-level engine entry point.

### State that stays global

A small set of process-wide slots remain on `globalThis` by design:

- `Symbol.for("eve.app")` — the started `App` for Workflow steps and `wakeSession()`.
- `Symbol.for("eve.platform-selection")` — the platform declaration loaded by the generated seam.
- `Symbol.for("eve.context-storage")` — the `AsyncLocalStorage` instance (required by server entry
  builds so concurrent requests never share auth identity).

## Examples

### 1. Single-host Node + Postgres World + Docker gVisor

A single-host deployment keeps `agent/agent.ts` and `agent/sandbox/sandbox.ts` host-agnostic, while
`agent/platform.ts` wires Postgres durability and per-container gVisor (`runsc`) isolation without
setting `runsc` globally on the Docker daemon (which would slow down co-located Postgres):

```ts
// agent/platform.ts
import { experimental_definePlatform, experimental_workflow } from "eve/platform";
import { DockerSandbox } from "eve/sandbox/docker";
import { postgresDocuments } from "./lib/postgres-documents";

export default experimental_definePlatform({
  sessions: experimental_workflow({ world: "@workflow/world-postgres" }),
  async runtime({ onClose }) {
    const pool = createPool(process.env.DATABASE_URL!);
    onClose(() => pool.end());
    return {
      documents: postgresDocuments(pool),
      sandbox: DockerSandbox.environment({
        image: "ghcr.io/vercel/eve@sha256:...",
        runtime: "runsc",
        networkPolicy: "deny-all",
      }),
      deployment: { environment: "production", host: "agent.acme.internal" },
    };
  },
});
```

_(Companion change in `eve/sandbox/docker`: add `runtime?: string` and resource limits such as
`memory`, `cpus`, and `pidsLimit` to `DockerSandboxEnvironmentOptions` so `docker run` can pass
`--runtime runsc` per sandbox container.)_

### 2. Multi-replica Node / Kubernetes + Redis + queue worker

No custom `build.entry` is needed — `runtime({ onClose, wakeSession })` gives the queue consumer
direct access to `experimental_wakeSession(id)` on eve's default Node server:

```ts
// agent/platform.ts
import { experimental_definePlatform, experimental_store } from "eve/platform";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";

export default experimental_definePlatform({
  async runtime({ onClose, wakeSession }) {
    const redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    const queue = new Queue("eve-sessions", { connection: redis });
    const worker = new Worker("eve-sessions", (job) => wakeSession(job.data.sessionId), {
      connection: redis,
    });
    onClose(async () => {
      await worker.close();
      await queue.close();
      await redis.quit();
    });
    return {
      sessions: experimental_store({
        get: async (k) => (await redis.get(k)) ?? undefined,
        set: async (k, v) => {
          await redis.set(k, v);
        },
        delete: async (k) => {
          await redis.del(k);
        },
        setIfAbsent: async (k, v) => (await redis.set(k, v, "NX")) === "OK",
        wake: async (sessionId, { at } = {}) => {
          await queue.add("wake", { sessionId }, { delay: at ? Math.max(0, at - Date.now()) : 0 });
        },
      }),
    };
  },
});
```

### 3. Cloudflare Workers + Durable Objects (zero SQL)

`agent/platform.ts` (may import runtime virtual schemes like `cloudflare:workers`, which eve keeps
external at build time):

```ts
// agent/platform.ts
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

```ts
// worker.ts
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

### 4. Browser (`localStorage` or IndexedDB)

```ts
// agent/platform.ts
import { experimental_definePlatform, experimental_store } from "eve/platform";

export default experimental_definePlatform({
  build: { entry: "browser.ts", target: "web" },
  runtime() {
    return {
      sessions: experimental_store({
        get: (k) => localStorage.getItem(k) ?? undefined,
        set: (k, v) => localStorage.setItem(k, v),
        delete: (k) => localStorage.removeItem(k),
      }),
    };
  },
});
```

## Invariants

Enforced mechanically by `pnpm guard:invariants` with no growing baselines:

- **Rules 69–71:** `process.env.VERCEL*` reads and `@vercel/*` platform imports stay inside
  `packages/eve/src/platform/vercel/`. Generic code depends only on the platform contract.
- **Rule 72:** Generic code receives `App` from its caller; only `"use step"` files and owned
  runtime accessors read `processApp()`.
- **Rules 73–75:** The session program (`src/execution/session/`) imports zero Node built-ins, reads
  no clock or timers directly, and routes all durable work through `RunSessionHost`.
- **Rule 76:** Nothing outside the generated platform seam imports the built-in Vercel declaration.

## Appendix: where the Vercel code of `main` goes

| Source on `main`                                                                             | Platform target                        |
| -------------------------------------------------------------------------------------------- | -------------------------------------- |
| `VERCEL_ENV`, `VERCEL_TARGET_ENV`, `VERCEL_DEPLOYMENT_ID`, `VERCEL_URL`, `VERCEL_BRANCH_URL` | `deployment`                           |
| `VERCEL_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_REF`, `VERCEL_DEPLOYMENT_CREATED_AT`             | `deployment.revision`                  |
| `DurableHost`, `installDurableHost()`, `installWorkflowWorld()`, `WORKFLOW_DEPLOYMENT_ID`    | `sessions` (`experimental_workflow()`) |
| `vercelScheduleProvider()` as default `provider`                                             | `schedules`                            |
| `@vercel/sandbox` bindings and credentials                                                   | `sandbox`                              |
| `vercelBlob()` as default backend of `fileMemory()`                                          | `documents`                            |
| `acceptCurrentVercelProject` and `VERCEL_PROJECT_ID` in OIDC route auth                      | `verifyOidc`                           |
| `VERCEL_OIDC_TOKEN` on callbacks, `VERCEL_URL` workspace agent transport                     | Internal Vercel `network`              |
| `agentRuns` span exporter, `vercel.session_id` attribute                                     | Internal Vercel `telemetry`            |
| `resolveGatewayModelCredential()`                                                            | Internal Vercel `models`               |
| Vercel Nitro preset, `.vercel/output`, `vercel-build-prewarm.ts`                             | Internal Vercel `build`                |
| `VERCEL_AUTOMATION_BYPASS_SECRET` and `VERCEL_TOKEN` in `eve dev` and CLI                    | Outside the platform (tools)           |

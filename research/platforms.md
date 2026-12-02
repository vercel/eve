---
issue: https://github.com/vercel/eve/pull/6690
status: proposed
last_updated: "2026-12-01"
---

# Platforms, non-replay sessions, and portable durable tools

## Goals

We have three interlinked goals:

1. **Make self-hosting `eve` simple and feature-complete.** Today you can technically swap out Vercel's Workflow World for `@workflow/world-postgres`, but almost nobody does — running a separate Postgres World plus Nitro plus build-time workflow transforms is heavy and awkward. We want self-hosting on common infrastructure (single-node SQLite, Redis + a queue worker, a sharded KV / durable object runtime, or a browser) to take a small `agent/platform.ts` file and support the full `eve` feature set.
2. **Support durable tool calls without Workflows.** `eve` itself relies on durable tool calls for core capabilities like asking questions (`ask_question`), running subagents (`agent`), background `bash` tasks, and `workflow()` — and users need the same primitives for multi-step orchestration. Making durable tools work as plain TypeScript on portable `ctx` primitives gives self-hosted platforms full parity, lets users write durable tools without `"use workflow"` / `"use step"` directives, and removes per-file workflow transforms from in-process `eve dev` and `eve eval`.
3. **Lower turn latency and remove deployment pinning on Vercel.** Today every Vercel session is a Workflow run pinned to the deployment that started it, which adds replay/orchestration overhead on every follow-up and requires a complex deployment handoff protocol across deploys. Once `eve` can run sessions without replay on top of Workflow Worlds directly, we can ship that host as an opt-in Vercel platform, battle-harden it over time, and eventually extract the legacy Workflow SDK engine into its own opt-in platform package if desired.

## Why today's boundaries get in the way

On `main`, `eve` has two structural couplings:

1. **Vercel is the only formal platform.** Over 40 modules read `process.env.VERCEL*` or import `@vercel/*` packages directly, boot relies on implicit import order writing into process globals (`Symbol.for("eve.hosts")`), and `DurableHost` is shaped around Workflow run IDs.
2. **Durability is coupled to Workflow's replay model.**
   - Every deployed session is a Workflow run pinned to its starting deployment. Because you cannot safely replay a Workflow event log against changed code, old deployments must stay alive to hand idle sessions over to newer ones.
   - Durable tools (`defineWorkflowTool`, plus the framework built-ins that use it: `agent`, `ask_question`, `sleep`, background `bash`, and `workflow()`) rely on build-time `"use workflow"` / `"use step"` transforms and Workflow hooks, so they cannot run on hosts without the Workflow SDK.

Yet `eve` already models its session state explicitly (`SessionCheckpoint` and `OpenTurn`), and its outer session control flow is a simple loop. What `eve` actually needs from a durable host is not replay of an arbitrary JS call stack — it is a fenced, durable **actor**: identity and aliases, a mailbox, a versioned state record, an append-only output stream, alarms, and one writer at a time.

## The platform contract (`agent/platform.ts`)

An agent can optionally add `agent/platform.ts` exporting `definePlatform()` from `eve/experimental/platform` (following `eve`'s existing `eve/experimental/*` convention so names stay clean while the surface has no stability promise). When the file is omitted, `eve` uses its built-in Vercel declaration through the exact same internal seam.

```ts
// eve/experimental/platform
export function definePlatform(config?: PlatformConfig): PlatformDeclaration;
export function store(kv: SessionStorage): SessionStrategy;
export function memory(): SessionStrategy;
export function workflow(options?: WorkflowOptions): SessionStrategy;
export function worldHost(options?: WorldHostOptions): SessionStrategy;
export function engine(adapter: DurableSessionEngine): SessionStrategy;
export const vercel: PlatformDeclaration;
```

`definePlatform()` separates build-time packaging (`build`, read by `eve build` without executing `runtime()`) from boot-time setup (`runtime({ onClose, wakeSession })`):

```ts
export interface PlatformConfig {
  /** Inherit from a base platform (for example `vercel` or a shared company platform). */
  readonly extends?: PlatformDeclaration;
  /** Host packaging (`entry`, `target: "node" | "web"`, `outDir`). Never runs at runtime. */
  readonly build?: PlatformBuild;
  /** Static session strategy when needed at build time (e.g. `workflow({ world })`). */
  readonly sessions?: SessionStrategy;
  /** Runtime setup, called once on app boot. Returns platform entities and registers cleanup. */
  runtime?(lifecycle: PlatformLifecycle): PlatformRuntime | Promise<PlatformRuntime>;
}
```

`PlatformRuntime` provides optional overrides for `sessions`, `documents` (default `fileMemory()` backend), `sandbox` (default `defineSandbox()` environment), `schedules` (default `defineDynamicSchedules()` provider), `deployment` metadata, `fetch` (untrusted outbound fetch when `undici` is absent), and `verifyOidc`.

At boot, `eve:app`'s `start()` runs one ordered phase list and returns an explicit `App` (`{ platform, durable, hosts, lifetime }`) passed down to routes, turns, and steps — eliminating implicit global registration. Custom entry hosts (`build.entry`, such as edge workers or browsers) import `createHandler()` and `wakeSession(id)` from `eve:app`.

### Relationship to `loadAgent(dir)` and `defineAgent({ build })`

- **Agent definition vs. hosting platform:** An `agent/` directory describes _what the agent is_ (instructions, tools, skills, subagents, channels, memory, sandbox); `agent/platform.ts` describes _how and where it is hosted when deployed_. When `eve dev` or `eve eval` loads an agent from disk with `loadAgent(dir)` to run in-process, it loads the agent definition and plugs in the local in-process platform instead of the deployed platform — the same separation as `defineAgent` in code, which attaches to a platform only when booted into an `App`.
- **`build.externalDependencies` stays on `defineAgent` and extensions:** Native Node addons that cannot be bundled (such as `sharp` or `duckdb`) are a property of the _agent's own dependencies_, not of the hosting platform. `agent/platform.ts`'s `build` owns _host packaging_ (`entry`, `target`, `outDir`).

### What self-hosting looks like

**Multi-replica Node / Kubernetes + Redis + queue worker:**

```ts
// agent/platform.ts
import { definePlatform, store } from "eve/experimental/platform";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";

export default definePlatform({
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
      sessions: store({
        get: async (k) => (await redis.get(k)) ?? undefined,
        set: async (k, v) => {
          await redis.set(k, v);
        },
        delete: async (k) => {
          await redis.del(k);
        },
        setIfAbsent: async (k, v) => (await redis.set(k, v, "NX")) === "OK",
        compareAndSet: async (k, expected, value) => compareAndSetLua(redis, k, expected, value),
        wake: async (id, { at } = {}) => {
          await queue.add(
            "wake",
            { sessionId: id },
            { delay: at ? Math.max(0, at - Date.now()) : 0 },
          );
        },
      }),
    };
  },
});
```

**Single-writer / sharded KV host (e.g. a durable object, SQLite, or browser IndexedDB):**

Single-writer hosts may omit `setIfAbsent` and `compareAndSet` only by opting in explicitly with `store(kv, { singleWriter: true })` (so multi-replica stores never silently lose fencing), implementing only `get`, `set`, `delete` (plus `wake` if serverless/alarm-driven). `options.shard` carries the actor ID (or `"addresses"` for address lookups) so sharded stores route without parsing key prefixes:

```ts
export interface SessionStorage {
  get(
    key: string,
    options: { readonly shard: string },
  ): string | undefined | Promise<string | undefined>;
  set(key: string, value: string, options: { readonly shard: string }): void | Promise<void>;
  delete(key: string, options: { readonly shard: string }): void | Promise<void>;
  /** Atomic create-if-absent for multi-replica stores (e.g. Redis SET NX, Postgres ON CONFLICT DO NOTHING). */
  setIfAbsent?(
    key: string,
    value: string,
    options: { readonly shard: string },
  ): boolean | Promise<boolean>;
  /** Atomic compare-and-swap for multi-replica fencing (e.g. Redis Lua, Postgres WHERE value = $expected). */
  compareAndSet?(
    key: string,
    expected: string,
    value: string,
    options: { readonly shard: string },
  ): boolean | Promise<boolean>;
  /** Optional wake hook for serverless/queued hosts. Omit for in-process runtimes. */
  wake?(actorId: string, options?: { readonly at?: number }): void | Promise<void>;
  /** Optional push notification hook (e.g. Redis pub/sub, Postgres LISTEN) to avoid polling. */
  subscribe?(shard: string, onNotify: () => void): () => void;
}
```

## Non-replay sessions, `Actors`, and `SessionRecord`

### How `definePlatform`, `SessionStorage`, and `Actors` fit together

There are three layers, with a clear boundary between what a platform author writes and what `eve` owns internally:

1. **`definePlatform` (`agent/platform.ts`, public):** Chooses a `sessions` strategy — `store(kv)`, `worldHost()`, `memory()`, `workflow()`, or `engine(adapter)`.
2. **`SessionStorage` (public, optional):** The 3–5 method KV interface above. Platform authors targeting Redis, Postgres, SQLite, browsers, or a durable object only implement this.
3. **`Actors` (internal):** The single fenced actor interface that `eve`'s non-replay session core and portable tool runner talk to, verified by one conformance suite. Platform authors never implement `Actors` directly unless building a native actor/World backend.

```mermaid
flowchart TB
  platform["agent/platform.ts<br/>definePlatform({ sessions })"]
  core["Session core & portable tool runner<br/>(Node-free, schema-versioned state)"]
  actors["Internal Actors contract<br/>(single-writer fence · atomic checkpoint+consume · streams · alarms)"]
  kv["KV adapter<br/>store(SessionStorage)"]
  world["Workflow Worlds adapter<br/>worldHost()"]
  mem["In-memory adapter<br/>memory() / eve dev"]
  wf["Workflow SDK engine<br/>workflow()"]

  platform --> core
  core --> actors
  core --> wf
  actors --> kv
  actors --> world
  actors --> mem
```

The internal `Actors` contract enforces four guarantees:

1. **Single-writer fencing (`TakenOverError`):** Opening an actor handle fences out any earlier writer. Stale record writes, inbox consumptions, and stream appends fail closed instead of clobbering state or duplicating stream lines.
2. **Atomic checkpoint + inbox consumption:** `consumedThrough` (including unread / partially handed-on delivery state) commits together with the record, after flushing stream lines, so crashes never drop or double-deliver messages.
3. **Push-first notifications with cursor-seeded fallback:** Hosts with push (`watchInbox`, Redis pub/sub, in-process) wake turns and cancel/steer signals immediately; hosts without push poll from the known cursor (`throughSeq`), never scanning from `seq = 0`.
4. **Alarms:** Timers (session timeouts, `ctx.sleep()`, retry backoff) schedule `wake(actorId, { at })`, chaining wakes when a delay exceeds the host queue's maximum delay.

Single-writer KV hosts get these guarantees from `store(kv)` with zero extra methods; multi-replica KV hosts get them via `setIfAbsent` + `compareAndSet`; Workflow Worlds (`world-actors.ts`) implements `Actors` directly without emulating a KV store.

### `SessionRecord`: schema-versioned state with chunked history

A non-replay host resumes a session from explicit, schema-versioned data rather than replaying a function's execution log. `eve` splits the persisted session state into a **small mutable head record** and **immutable per-turn history chunks**:

```text
SessionRecord (mutable head, ~few KB, fenced by `generation`)
├── version: number               // schema version, migrated via checkpoint-migrations
├── generation: number            // monotonic writer fence
├── throughSeq: number            // durable inbox watermark (committed atomically)
├── timeoutDeadline?: number      // next idle/session timeout alarm
├── checkpointMeta                // capabilities, retention, admittedDeliveryKeys, sessionState cursor
├── historyChunks: ChunkRef[]     // ordered pointers to immutable turn/step chunks
├── open?: OpenTurn               // present only mid-turn: step | pause | cancel
└── activeRuns: RunRef[]          // in-flight child tool actors / subagent runs

Immutable chunks (written once, deleted by eve on compaction or session end)
├── chunk_0  ──► turn 1 messages & large payloads
├── chunk_1  ──► turn 2 messages & large payloads
└── ...
```

This layout solves three problems at once:

- **O(1) writes per step, no store-side compaction:** `eve` writes only the new chunk(s) and updates the small head record on each step, instead of re-serializing and uploading the full conversation history every step. Store implementers never implement compaction — when `eve` compacts history, it deletes the obsolete chunk keys directly.
- **No deployment pinning between turns (`open === undefined`):** `SessionCheckpoint` is explicitly versioned and migrated forward, so any newer deployment resumes a parked session immediately with no handoff protocol.
- **Graceful recovery mid-turn (`open !== undefined`):** `OpenTurn` (`step | pause | cancel`) is schema-versioned alongside `SessionCheckpoint`.
  - If a user deploy changes a tool, schema, or prompt mid-turn, `eve` settles any pending UI interaction card cleanly and surfaces a **model-visible error** so the model recovers on its own.
  - If an `eve` framework upgrade encounters an unmigratable old `OpenTurn`, `eve` cleanly cancels/fails just the open turn while keeping the idle `SessionCheckpoint` intact so the session never strands.

## Portable durable tools on `defineTool`

Keeping `eve`'s core lean means we should **not** hardcode `ask_question`, background `bash`, or `workflow()` as special cases inside the session core — they should sit on the same generic tool-run mechanism that users can compose with `ctx.ask()`, `ctx.agent()`, `ctx.sleep()`, and `ctx.hook()`.

To make that work on every platform without build-time `"use workflow"` transforms and without inventing a complicated new tool API, we keep the surface minimal:

### 1. One portable runner (`advanceToolRun`), hosted on `Actors` and `workflow()`

- **On non-Workflow platforms (`store`, `worldHost`, `memory`):** Each durable tool invocation runs as an actor on the same `Actors` substrate (mailbox for parent control messages, `ask` answers, child replies, and external `hook` deliveries; alarm for `sleep` / retry backoff; bounded step journal). On each wake, the actor calls `advanceToolRun(tool, input, journal, incomingEvents)`, which runs the plain JS tool with memoized `ctx.step()` results until it returns `{ kind: "done", output }` or `{ kind: "suspend", waitFor, journal }`.
- **On `workflow()` (no user-file transforms):** `eve` ships a ~20-line pre-compiled framework workflow (`portableToolRunWorkflow`) that calls the exact same `advanceToolRun()` inside a `"use step"` (in the normal app runtime, outside Workflow's VM sandbox) and hands `waitFor` to Workflow's `sleep()` / `createHook()`. User tool files stay plain TypeScript on every platform, including Vercel Workflow.

```text
portableToolRunWorkflow ("use workflow", pre-compiled inside eve):
  loop:
    res = await runToolActivationStep(toolName, input, journal, incomingEvents)
          // calls advanceToolRun() in the normal Node runtime
    if res.kind === "done":     return res.output
    if res.waitFor === "sleep": await workflow.sleep(res.ms)
    if res.waitFor === "hook":  incomingEvents.push(await workflow.createHook(res.token))
```

### 2. One tool constructor: `defineTool({ execute, background? })`

Instead of splitting tools across `defineTool` vs. `defineWorkflowTool` or introducing separate `execute` / `task` / `serve` entry points, `defineTool` keeps a single `execute(input, ctx)` handler:

- **Fast path (default):** Tools that never call a suspending primitive run inline inside the turn step with zero actor or journal overhead.
- **Durable path (promote on suspend via replay):** If `execute` calls `ctx.ask()`, `ctx.agent()`, `ctx.sleep()`, or `ctx.hook()`, it promotes to a durable tool run carrying any `ctx.step(name, fn)` results already recorded. Because the inline JS stack is discarded on suspend, each subsequent wake replays `execute` from the top with recorded `ctx.step()` results memoized; if `ctx.getToken` / `ctx.getSandbox` / `ctx.requireAuth` / `ctx.to` was called outside `ctx.step()` before suspending, `eve` throws an actionable error at runtime.
- **Background tasks (`background: true`):** Runs the same `execute(input, ctx)` signature as a background task from the start — the model gets a `taskId` receipt immediately and receives the result later as `task.result`, with `ctx.continueAsNew()` available for long polling loops (such as background `bash` jobs).

```ts
export default defineTool({
  description: "Preview a deploy plan, confirm with the user, and apply it.",
  inputSchema: z.object({ service: z.string() }),
  async execute({ service }, ctx) {
    const plan = await ctx.step("fetch-plan", (stepCtx) => fetchPlan(service, stepCtx));
    const answer = await ctx.ask({
      display: "select",
      prompt: `Apply plan ${plan.id} to ${service}?`,
      options: [
        { id: "apply", label: "Apply" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (answer.status !== "answered" || answer.optionId !== "apply") {
      return { applied: false };
    }
    return {
      applied: true,
      result: await ctx.step("apply-plan", (stepCtx) => applyPlan(service, plan.id, stepCtx)),
    };
  },
});
```

- **Persistent subagent sessions (`agent`):** Resumable multi-call subagent tasks (`serveAgentTool`) stay an internal framework runner rather than adding a public `serve` abstraction to `defineTool` — on `Actors`, it is a small internal actor holding `{ childSessionId }` across calls (O(1) state, deploy-safe); on `workflow()`, it keeps using `agentToolServeWorkflow`.
- **Backward compatibility for `defineWorkflowTool`:** Existing `defineWorkflowTool` definitions (`execute` / `task` / `serve` with `"use workflow"` / `"use step"`) continue working unchanged on `workflow()`. On non-Workflow platforms, `"use workflow"` files report a build-time error pointing to `defineTool` with portable `ctx.*` primitives.

## Architecture, invariants, and cold-start budget

- **Boot phases:** `start()` runs `platform` → `queue` → `artifacts` → `durable` → `triggers` → `telemetry`, producing one explicit `App`.
- **Cold-start budget:** `compiled-artifacts-instrumentation.mjs` only needs `deployment` and `telemetry`. The built-in Vercel declaration keeps `vercelBuild` build-time only and lazy-imports heavy SDKs (`@vercel/sandbox`, `@vercel/blob`, `@vercel/schedules`, `jose`, `@vercel/oidc`) on first use.
- **Mechanical invariants (`pnpm guard:invariants`, zero growing baselines):**
  - Rules 70–71: `process.env.VERCEL*` reads and `@vercel/*` platform imports stay inside `packages/eve/src/platform/vercel/` and core code depends only on the platform contract (numbering starts at 70 past `main`'s Rule 69 for `pnpm-lock.yaml`).
  - Rule 72: Generic code receives `App` from its caller rather than reading process globals.
  - Rules 73–75: The session core (`src/execution/session/`) imports zero Node built-ins and routes clock/timers/steps through its host.
  - Rule 76: Nothing outside the generated platform seam imports the built-in Vercel declaration.

## Rollout milestones

We ship in two user-facing milestones so we never release a platform primitive without full feature parity:

1. **Milestone 1 — Full-parity `agent/platform.ts` and portable `defineTool`:**
   - Isolate Vercel behind internal `definePlatform()` + explicit `App` + Node-free core + `Build.entry`.
   - Land the chunked, schema-versioned `SessionRecord` + `OpenTurn`, the unified fenced `Actors` substrate + conformance suite, and the `SessionStorage` KV adapter (`store`).
   - Land tool-run actors, portable `defineTool({ execute, background? })` with `ctx.step`/`sleep`/`hook`/`agent`/`ask`, and the internal subagent actor runner — then expose `agent/platform.ts` (`eve/experimental/platform`) with full parity on day one and drop per-file workflow transforms from in-process `eve dev` / `eve eval`.
2. **Milestone 2 — Opt-in `worldHost()` on Vercel:**
   - Plug Workflow Worlds (`world-actors.ts`) directly into the `Actors` / `DurableEngine` seam as an opt-in platform strategy, battle-hardening turn latency and crash recovery on Vercel before deciding whether to flip the default or extract `workflow()` into a separate platform package.

## Appendix: where Vercel code on `main` moves

| Source on `main`                                                                             | Platform target                  |
| -------------------------------------------------------------------------------------------- | -------------------------------- |
| `VERCEL_ENV`, `VERCEL_TARGET_ENV`, `VERCEL_DEPLOYMENT_ID`, `VERCEL_URL`, `VERCEL_BRANCH_URL` | `deployment`                     |
| `VERCEL_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_REF`, `VERCEL_DEPLOYMENT_CREATED_AT`             | `deployment.revision`            |
| `DurableHost`, `installDurableHost()`, `installWorkflowWorld()`, `WORKFLOW_DEPLOYMENT_ID`    | `sessions` (`workflow()`)        |
| `vercelScheduleProvider()` as default `provider`                                             | `schedules`                      |
| `@vercel/sandbox` bindings and credentials                                                   | `sandbox`                        |
| `vercelBlob()` as default backend of `fileMemory()`                                          | `documents`                      |
| `acceptCurrentVercelProject` and `VERCEL_PROJECT_ID` in OIDC route auth                      | `verifyOidc`                     |
| `VERCEL_OIDC_TOKEN` on callbacks, `VERCEL_URL` workspace agent transport                     | Internal Vercel `network`        |
| `agentRuns` span exporter, `vercel.session_id` attribute                                     | Internal Vercel `telemetry`      |
| `resolveGatewayModelCredential()`                                                            | Internal Vercel `models`         |
| Vercel Nitro preset, `.vercel/output`, `vercel-build-prewarm.ts`                             | Internal Vercel `build`          |
| `VERCEL_AUTOMATION_BYPASS_SECRET` and `VERCEL_TOKEN` in `eve dev` and CLI                    | Outside the platform (CLI tools) |

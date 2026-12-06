---
issue: https://github.com/vercel/eve/pull/6690
status: proposed
last_updated: "2026-12-04"
---

# Platforms, non-replay sessions, and portable durable tools

## Goals

1. **Production self-hosting on common infrastructure.** Running `eve` outside Vercel today means running a Workflow World, Nitro, and build-time workflow transforms. A self-hoster should instead write a small `agent/platform.ts` over infrastructure they already run, such as Postgres, Redis, SQLite, or DynamoDB, and get the full `eve` feature set.
2. **Durable sessions without build transforms.** Sessions and durable tools should be plain TypeScript. Agents can then be created at runtime (for example, from a database row in a Next.js app), embedded in a TUI with sessions on local disk, or tested in memory, all against the same engine.
3. **Durable tools without Workflow.** `ask_question`, `agent`, `sleep`, and background `bash`, and user tools built on the same primitives, run on every platform.

Replacing `workflow()` as the default on Vercel is out of scope. It stays the default and is unchanged.

## Why today's boundaries get in the way

Two structural assumptions in `eve` currently block these goals.

First, **Vercel is the only formal platform.** Many modules read `process.env.VERCEL*` or import `@vercel/*` directly, and boot registers hosts in process globals rather than wiring them through an explicit platform contract.

Second, **durability is coupled to Workflow's replay model.** Workflow does a lot for us on Vercel, and it stays the default there, but relying on it everywhere creates friction that gets harder to work around as `eve` grows:

- **Compilation clashes with on-demand agents.** Workflow's `"use workflow"` and `"use step"` transforms need all code on disk at build time. That doesn't fit agents constructed dynamically at runtime (from a database row, per customer, or in a Next.js route) or embedded in a script or TUI without `eve build`.
- **Replay is the wrong shape for `eve`'s loop.** Much of Workflow's value is transparently persisting arbitrary JavaScript call stacks via deterministic replay. But `eve`'s outer control flow is a simple loop, and `eve` _already_ models its state explicitly (`SessionCheckpoint`, `OpenTurn`, conversation history). Relying on replay forces deterministic constraints to rebuild state we already have on disk.
- **Deployment pinning complicates upgrades.** Because you can't safely replay an old event log against changed code, idle sessions stay pinned to the deployment that started them. On Vercel, `eve` compensates with a deployment handoff protocol; on self-hosted setups that run one version at a time, a deploy can strand idle sessions.
- **Opaque replay logs make forking hard.** When session state is an explicit, versioned record rather than a replay log tied to a build, exporting, importing, or forking a session from turn N (or moving a local TUI session to a deployed server) becomes straightforward.
- **A full World is a steep bar for self-hosting.** Asking a self-hoster to implement and operate a full Workflow World (runs, events, hooks, queues, streams) plus build transforms is much heavier than asking for a small key-value adapter over a database they already run.

### Why an actor model fits

Instead of durable program state, an `eve` session only needs a durable **actor**: a mailbox for incoming messages, a versioned state record, an append-only output stream, alarms for timeouts and sleeps, and **fencing**—a guarantee that only one process can write to a session at a time, so if another server takes over, the stale writer's commits are rejected.

Because the engine only depends on that small surface, the same runtime works everywhere: in memory for tests, on local disk for TUIs, and across multi-replica servers in production. Any deployment can resume a parked session directly on the latest code (safety comes from schema migrations rather than code pinning), and each turn writes only new state instead of replaying a growing log.

## Short-term goal: scripting against local agents

Before full self-hosting (`agent/platform.ts`) or portable durable tools ship, the immediate goal of this stack is letting developers script directly against an agent in plain TypeScript—either loading an existing `agent/` directory with `loadAgent()` or constructing one in code with `createAgent()`—without an HTTP server, Nitro, or a Workflow build step.

For local scripting to feel good in practice, sessions need persistence out of the box so a script, CLI, or custom TUI can pick up a conversation across runs instead of starting fresh every time. That is why `eve/experimental/agent` exposes `localWorld()` (alongside `store()` and `memory()`) in the same entry as `loadAgent()` and `createAgent()`:

```ts
import { createSession, loadAgent, localWorld } from "eve/experimental/agent";

const agent = await loadAgent("./agent", {
  platform: { sessions: localWorld({ dataDir: ".eve/sessions" }) },
});

// Pass a stable key to resume the same session on the next run.
const session = await createSession(agent, { key: "daily-standup" });
const delivery = await session.send("Summarize what we shipped yesterday.");

for await (const event of delivery.stream()) {
  if (event.type === "content.delta") {
    process.stdout.write(event.data.delta);
  }
}
```

Re-running the script with the same `key` resumes the conversation from `.eve/sessions` using the exact same actor engine that powers multi-replica deployments. `createAgent()` sits beside `loadAgent()` in the same experimental entry for defining an agent inline in code without an `agent/` directory on disk.

## The platform contract (`agent/platform.ts`)

An agent can add `agent/platform.ts` exporting `definePlatform()` from `eve/experimental/platform`. Without it, `eve` uses the built-in Vercel declaration (`vercel`) through the exact same seam.

Here is what self-hosting on Postgres looks like:

```ts
// agent/platform.ts
import { definePlatform, store } from "eve/experimental/platform";
import { postgresStorage } from "./postgres-storage"; // ~60 lines, from the docs recipe

export default definePlatform({
  context: () => ({ databaseUrl: process.env.DATABASE_URL! }),
  deployment: () => ({
    environment: () => "production",
    deploymentId: () => process.env.GIT_SHA,
    host: () => process.env.PUBLIC_HOST,
    scope: () => undefined,
  }),
  sessions: (_app, { databaseUrl }) => store(postgresStorage(databaseUrl)),
});
```

`eve build && eve start` then runs as a long-lived Node server. Multiple replicas can share the same database safely because the actor fence ensures only one replica owns a session at a time.

More generally, `definePlatform()` lets a platform override any of the host capabilities `eve` relies on. Each field is a factory called at boot with the app and an optional shared `context()`. `build` is static so `eve build` can read it without executing runtime code.

```ts
// eve/experimental/platform
export function definePlatform<Context>(fields: PlatformFields<Context>): PlatformDeclaration;

interface PlatformFields<Context> {
  context?(): Context | Promise<Context>;
  deployment(app, context): Deployment; // environment, deploymentId, host, revision
  sessions?(app, context): SessionStrategy; // new; defaults to workflow() on Vercel
  triggers?(app, context): Triggers; // schedule registration and delivery
  compute?(app, context): Compute; // sandbox provider
  storage?(app, context): Storage; // memory documents
  identity?(app, context): Identity; // caller verification
  network?(app, context): Network; // trusted callback headers, peer transport
  telemetry?(app, context): Telemetry; // span processor
  models?(app, context): ModelCredentials;
  build?: Build; // entry, conditions, outputDirectory
}
```

### Session strategies

The `sessions` field selects how sessions are stored and executed:

| Strategy               | Backed by                                         | Use it for                                                    |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------- |
| `workflow()`           | Workflow SDK engine on a World (replay)           | Today's default on Vercel; unchanged                          |
| `store(kv, options?)`  | Any key-value store implementing `SessionStorage` | Self-hosting on Postgres, Redis, SQLite, DynamoDB             |
| `vercelWorld()`        | Actors over Vercel's Workflow World               | Runtime-defined and code-only agents on Vercel, no transforms |
| `localWorld(options?)` | Actors over the local Workflow World on disk      | TUIs and embedded apps with resumable local sessions          |
| `memory()`             | In-process                                        | Tests, `eve dev`, `eve eval`                                  |

Every strategy except `workflow()` runs the same actor engine. `vercelWorld()` and `localWorld()` share one World adapter, so a local build exercises the same code path as a deployed one.

## Bringing your own store (`SessionStorage`)

Self-hosters plug in a database by implementing `SessionStorage`, a small byte-oriented key-value contract:

```ts
export interface SessionStorage {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  /** Atomic compare-and-set. Required unless `store(kv, { singleWriter: true })`. */
  compareAndSet?(key: string, expected: Uint8Array | undefined, next: Uint8Array): Promise<boolean>;
  /** Optional batch read. */
  getMany?(keys: readonly string[]): Promise<readonly (Uint8Array | undefined)[]>;
  /** Optional prefix listing, used only to find sessions whose lease or timeout is due. */
  list?(prefix: string): Promise<readonly string[]>;
  /** Optional change notification (Redis pub/sub, Postgres LISTEN). Without it, readers poll. */
  subscribe?(key: string, onChange: () => void): () => void;
}
```

The hot path never needs `list`. Inbox entries and stream chunks are addressed by sequence number (`…/inbox/<seq>`, `…/stream/<index>`) and claimed with create-if-absent writes, so a crash never leaves a gap and readers only fetch keys they know exist. `list` is optional and is only used in the background to scan for sessions whose lease or timeout is due.

For multi-replica deployments, `compareAndSet` is what enforces single-writer fencing. Single-writer stores—a local SQLite file, IndexedDB, or a Durable Object—may omit `compareAndSet` by explicitly opting in with `store(kv, { singleWriter: true })`, so a multi-replica store can never silently lose fencing. A published conformance kit verifies fencing, atomic checkpoint plus inbox consumption, stream ordering, and alarms against any implementation.

| Store          | Compare-and-set                    | Change notification |
| -------------- | ---------------------------------- | ------------------- |
| Postgres       | `UPDATE … WHERE value = $expected` | `LISTEN` / `NOTIFY` |
| Redis / Valkey | Lua check-and-set                  | pub/sub             |
| DynamoDB       | conditional write                  | polling             |
| SQLite         | transaction                        | polling             |

## How the actor engine runs a session

At runtime, both `workflow()` and the actor engine sit side by side behind the same session core (`runPreparedSession` with a host-supplied `SessionHost`). `workflow()` keeps its replay model, hook inbox, and deployment handoff; only how it is selected and how its build artifacts are declared change.

```mermaid
flowchart TB
  routes["Channel routes & runtime<br/>dispatch · deliver · stream"]
  core["Session core<br/>runPreparedSession → turns (shared)"]
  wf["workflow()<br/>Workflow SDK engine, replay"]
  engine["Actor engine<br/>fencing · inbox · leases · alarms · SessionRecord"]
  adapters["Storage adapters<br/>store(kv) · vercelWorld() · localWorld() · memory()"]

  routes --> core
  core --> wf
  core --> engine
  engine --> adapters
```

### Claiming, fencing, and leases

When a message arrives for a session, it is appended to the session's inbox and a wake runs. Whichever process wakes the session claims a short lease and bumps the session's writer `generation` in the same atomic write, then renews that lease while the turn runs.

Other servers see the live lease and leave the session alone, so no replica steals an active turn. If an earlier process is somehow still running after losing ownership, its next fenced write fails with `TakenOverError` and it stops immediately without finalizing the session. On Vercel, a turn started by an HTTP request keeps the function alive with `waitUntil` until the turn finishes and parks.

### State layout (`SessionRecord`)

Instead of replaying an event log, the actor engine resumes from explicit, schema-versioned data split into a **small mutable head** and **immutable history chunks**:

```text
SessionRecord (mutable head, a few KB, fenced)
├── version            schema version, migrated forward
├── generation         writer fence
├── throughSeq         consumed inbox watermark (committed atomically)
├── timeoutDeadline?   next timeout alarm
├── historyChunks      ordered refs to immutable turn chunks
├── open?: OpenTurn    present only mid-turn: step | pause | cancel
└── activeRuns         in-flight durable tool and subagent runs

Immutable chunks (written once; deleted by eve on compaction or session end)
```

This layout gives us four properties that replay makes difficult:

- **Constant write size per step.** `eve` writes only the new chunk and updates the small head, never rewriting the full conversation history.
- **Atomic checkpoint and inbox consumption.** The consumed inbox watermark (`throughSeq`) commits in the same fenced write as the head, so a crash never drops or double-delivers a message.
- **No deployment pinning between turns.** Because `SessionRecord` is versioned and migrated forward, any deployment can resume a parked session without a handoff protocol.
- **Graceful mid-turn recovery and portable records.** If a deploy changes a tool or schema mid-turn, `eve` settles pending interaction cards and surfaces a model-visible error; if an `OpenTurn` cannot be migrated, `eve` fails just that turn and preserves the idle checkpoint. And because the record is self-contained data, exporting, importing, or forking a session from turn N becomes a straightforward follow-up.

### Parking, alarms, and recovery

A wake drives a session until it goes idle, writes the idle head, and ends the activation. If another message arrives while it is parking, it wakes again.

Session timeouts, `ctx.sleep()`, retry backoffs, and leases all live on the session record itself. Long-lived servers fire them from in-process timers; when the backing store implements `list`, each server also scans for expired leases and due alarms at startup and every few seconds, so a crashed turn resumes and timeouts fire even after a restart. For streaming readers, stores that implement `subscribe` wake followers immediately, while stores without notifications poll from their last known cursor rather than from the beginning.

### Under the hood: `ActorStore` and encryption

Internally, the actor engine talks to a small `ActorStore` contract: read the head, commit the head together with new history chunks and stream lines in one fenced write, append to and read the inbox, and read or follow the stream. Platform authors implement `SessionStorage`, never `ActorStore`.

Each built-in adapter maps `ActorStore` onto its substrate:

- The **KV adapter** (`store(kv)`) maps it onto `get`, `put`, and `compareAndSet`.
- The **World adapter** (`vercelWorld()`, `localWorld()`) maps it onto `hook_received` events, an in-band event fenced by `expectedSeqInBand`, and World streams—so each turn costs one fenced write. It encrypts data at rest using the run's own key rather than the current deployment's key, so sessions survive deploys. A key-provider wrapper that brings the same encryption at rest to KV stores is planned as a follow-up.
- The **memory adapter** (`memory()`) keeps the same structures in process.

One conformance suite verifies single-writer fencing, atomic checkpoint and inbox consumption, push/poll stream ordering, and alarms across every adapter.

## Portable durable tools

Stable `defineTool` is unchanged. Durable tools that need to survive restarts and run on every platform use `defineDurableTool` from `eve/experimental/platform`:

```ts
export default defineDurableTool({
  description: "Preview a deploy plan, confirm with the user, and apply it.",
  inputSchema: z.object({ service: z.string() }),
  async execute({ service }, ctx) {
    const plan = await ctx.step("fetch-plan", () => fetchPlan(service));
    const answer = await ctx.ask({ prompt: `Apply plan ${plan.id} to ${service}?` });
    if (answer !== "apply") return { applied: false };
    return { applied: true, result: await ctx.step("apply-plan", () => applyPlan(plan.id)) };
  },
});
```

Both actor hosts and `workflow()` execute these tools through one shared runner, `advanceToolRun`. On actor strategies, each durable tool run is itself an actor: its mailbox receives user answers, hook deliveries, and child replies, and alarms drive `sleep` and retry backoff. Each wake runs `execute` from the top with already-recorded `ctx.step()` results memoized until the tool returns or suspends.

On `workflow()`, a pre-compiled framework workflow calls the same `advanceToolRun` inside a step and maps suspensions onto Workflow's native `sleep()` and hooks. User tool files stay plain TypeScript on every platform.

The context provides `ctx.step`, `ctx.sleep`, `ctx.hook`, `ctx.ask`, `ctx.agent`, `ctx.continueAsNew`, and `background: true` for tasks that return a receipt immediately. Built-in durable tools (`agent`, `ask_question`, `sleep`, background `bash`) run on the same runner under actor strategies while keeping their existing Workflow implementations under `workflow()`. Existing `defineWorkflowTool` definitions keep working on `workflow()`, and fail at build time on other strategies with an error pointing to `defineDurableTool`.

## Rollout and current state

The work lands in two waves so internal infrastructure and persistent local agents can ship without blocking on the public `agent/platform.ts` or durable-tool APIs.

### Wave 1: internal runtime and `eve/experimental/agent`

Wave 1 builds the foundation and unlocks embedded, persistent local agents. It isolates Vercel behind the internal platform contract with an explicit `App` and Node-free core; lands `SessionRecord`, the fenced actor engine, the sequence-addressed KV adapter, and the conformance suite; adds the internal actor session runtime (parking, leases, alarm scanning), the World adapter with per-run encryption (`localWorldSessions()`, `vercelWorldSessions()`), in-process workflow/subagent runs on actor hosts, and stream-batching / log-coalescing optimizations.

On top of that, Wave 1 exposes `eve/experimental/agent` (`loadAgent`, `createAgent`, `createSession`, `localWorld`, `store`, `memory`) so scripts and custom TUIs can run persistent local agents via `loadAgent(dir, { platform: { sessions: localWorld({ dataDir }) } })` (or `createAgent(...)` in code) with no HTTP server or Workflow build step.

### Wave 2: `definePlatform`, `agent/platform.ts`, and portable durable tools

Wave 2 turns that engine into a public self-hosting and serverless platform surface:

- **Portable durable tools:** `defineDurableTool` (or host-neutral wait primitives aligned with the kernel's `ToolContinuation`) and actor-backed tool and subagent runs that survive process crashes.
- **Public platform authoring:** `eve/experimental/platform` (`definePlatform`, `vercelWorld`, `store`, `memory`, `localWorld`), production bundling of `agent/platform.ts` before instrumentation and server startup, `agent/platform.ts` support in `eve dev` and `eve eval`, and published session-host docs.
- **Serverless wake and recovery (proposed, not yet built):** a public callback that a platform's queue or cron can call to wake a session, a `vercelWorld()` queue route with an inline time budget that hands off long turns and recovers from crashes, and remote agents on actor hosts.

Measured on one Postgres server over 100 turns, `store()` runs at 43 ms p50, the World adapter at 63 ms, and `workflow()` at 116 ms, all passing every eval gate. The Vercel comparison has not yet been rerun on this stack.

### Follow-ups, out of this plan

- **Self-hosting kit:** `eve`-owned compute and identity contracts (container sandboxes, bearer-token and JWT callers), Postgres and Redis recipes, and a container deployment guide.
- **Runtime-defined agents:** a separate research doc for resolving an agent definition by id and version when a session wakes.
- **Session export, import, and fork.**
- **Cross-channel attach:** following and messaging a session from another client (for example, a TUI on a Slack thread), with the originating channel rendering messages from other sources.

### Open questions

- Should a generic `world(instance)` strategy exist for other Worlds, such as Postgres, or does `store(kv)` cover them? `store()` on Postgres already outperforms the World adapter on Postgres.
- Should multi-process access to one `localWorld()` data directory be supported, or documented as single-process?

## Architecture invariants

A few structural rules keep the platform seam clean as the codebase evolves:

- **Explicit boot:** `start()` runs one ordered phase list and returns an explicit `App` passed to routes, turns, and steps—no process-global host registry.
- **Strategy-owned build artifacts:** `workflow()` declares its transforms, `flow` route, and queue triggers, while actor strategies declare only their wake route. Apps ship only the routes their strategy needs.
- **Cold-start hygiene:** the built-in Vercel declaration lazy-imports heavy SDKs on first use.
- **Mechanical checks (`pnpm guard:invariants`):** `process.env.VERCEL*` reads and `@vercel/*` imports stay inside `packages/eve/src/platform/vercel/`; generic code receives `App` from its caller rather than reading process globals; and the session core imports no Node built-ins, routing clocks and timers through its host.

## Appendix: where Vercel code on `main` moves

| Source on `main`                                                                             | Platform target                  |
| -------------------------------------------------------------------------------------------- | -------------------------------- |
| `VERCEL_ENV`, `VERCEL_TARGET_ENV`, `VERCEL_DEPLOYMENT_ID`, `VERCEL_URL`, `VERCEL_BRANCH_URL` | `deployment`                     |
| `VERCEL_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_REF`, `VERCEL_DEPLOYMENT_CREATED_AT`             | `deployment.revision`            |
| `DurableHost`, `installDurableHost()`, `installWorkflowWorld()`, `WORKFLOW_DEPLOYMENT_ID`    | `sessions` (`workflow()`)        |
| `vercelScheduleProvider()` as default `provider`                                             | `triggers`                       |
| `@vercel/sandbox` bindings and credentials                                                   | `compute`                        |
| `vercelBlob()` as default backend of `fileMemory()`                                          | `storage`                        |
| `acceptCurrentVercelProject` and `VERCEL_PROJECT_ID` in OIDC route auth                      | `identity`                       |
| `VERCEL_OIDC_TOKEN` on callbacks, `VERCEL_URL` workspace agent transport                     | `network`                        |
| `agentRuns` span exporter, `vercel.session_id` attribute                                     | `telemetry`                      |
| `resolveGatewayModelCredential()`                                                            | `models`                         |
| Vercel Nitro preset, `.vercel/output`, `vercel-build-prewarm.ts`                             | `build`                          |
| `VERCEL_AUTOMATION_BYPASS_SECRET` and `VERCEL_TOKEN` in `eve dev` and CLI                    | Outside the platform (CLI tools) |

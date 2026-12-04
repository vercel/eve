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

1. **Vercel is the only formal platform.** Many modules read `process.env.VERCEL*` or import `@vercel/*` directly, and boot registers hosts in process globals.
2. **Durability is coupled to Workflow's replay model.** Every deployed session is a Workflow run. Durable tools depend on `"use workflow"` / `"use step"` transforms and Workflow hooks. Replay also requires the same deterministic code on every wake, which rules out agents whose definition lives in data.

`eve` already models session state explicitly (`SessionCheckpoint` and `OpenTurn`), and its outer control flow is a loop. A session doesn't need replay of a JS call stack. It needs a fenced, durable **actor**: a mailbox, a versioned state record, an append-only output stream, alarms, and one writer at a time.

## The platform contract (`agent/platform.ts`)

An agent can add `agent/platform.ts` exporting `definePlatform()` from `eve/experimental/platform`. Without it, `eve` uses the built-in Vercel declaration (`vercel`) through the same seam. Each field is a factory called at boot with the app and an optional shared `context()`. `build` is static and read by `eve build` without running anything.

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

| Strategy               | Backed by                                         | Use it for                                                    |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------- |
| `workflow()`           | Workflow SDK engine on a World (replay)           | Today's default on Vercel; unchanged                          |
| `store(kv, options?)`  | Any key-value store implementing `SessionStorage` | Self-hosting on Postgres, Redis, SQLite, DynamoDB             |
| `vercelWorld()`        | Actors over Vercel's Workflow World               | Runtime-defined and code-only agents on Vercel, no transforms |
| `localWorld(options?)` | Actors over the local Workflow World on disk      | TUIs and embedded apps with resumable local sessions          |
| `memory()`             | In-process                                        | Tests, `eve dev`, `eve eval`                                  |

Every strategy except `workflow()` runs the same actor engine. `vercelWorld()` and `localWorld()` share one World adapter, so a local build exercises the same code path as the deployed one.

### What self-hosting looks like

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

`eve build && eve start` then runs as a long-lived Node server. Replicas can share the same database: the fence guarantees one owner per session.

## `SessionStorage`: the key-value contract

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

- **No `list` per turn.** Inbox and stream entries are addressed by sequence number (`…/inbox/<seq>`, `…/stream/<index>`) and claimed by create-if-absent writes, so a crash leaves no gap. Readers fetch keys they know exist. `list` is optional and only feeds the recovery scan.
- **Single-writer stores** (a SQLite file, IndexedDB, a durable object) may omit `compareAndSet` by opting in with `store(kv, { singleWriter: true })`, so a multi-replica store never silently loses fencing.
- **A published conformance kit** checks fencing, atomic checkpoint plus inbox consumption, stream ordering, and alarms against any implementation.

| Store          | Compare-and-set                    | Change notification |
| -------------- | ---------------------------------- | ------------------- |
| Postgres       | `UPDATE … WHERE value = $expected` | `LISTEN` / `NOTIFY` |
| Redis / Valkey | Lua check-and-set                  | pub/sub             |
| DynamoDB       | conditional write                  | polling             |
| SQLite         | transaction                        | polling             |

## One actor engine

```mermaid
flowchart TB
  routes["Channel routes"]
  runtime["Runtime: dispatch · deliver · stream"]
  core["Session core: runPreparedSession → turns<br/>(shared by every strategy)"]
  wf["workflow()<br/>Workflow SDK engine, replay"]
  engine["Actor engine<br/>activation · fencing · inbox · alarms · SessionRecord"]
  wake["Wake and recovery<br/>(lease, alarms, inline or queued)"]
  store["Internal ActorStore contract"]
  kv["KV adapter<br/>store(kv)"]
  world["World adapter<br/>vercelWorld() · localWorld()"]
  mem["Memory adapter<br/>memory()"]
  enc["Encryption at rest<br/>(wraps any adapter)"]

  routes --> runtime --> core
  core --> wf
  core --> engine
  engine --> wake
  engine --> store
  store --> enc
  enc --> kv
  enc --> world
  enc --> mem
```

- **`workflow()` sits beside the engine, not under it.** Both paths already end in `runPreparedSession` with a host-supplied `SessionHost`. `workflow()` keeps its replay model, hook inbox, and deployment handoff. Only how it is selected and how its build artifacts are declared change.
- **`ActorStore` is internal.** It is the small contract every adapter implements: read the head, commit the head together with new history chunks and stream lines in one fenced write, append to and read the inbox, and read or follow the stream. The KV adapter maps it to `get` / `put` / `compareAndSet`. The World adapter maps it to `hook_received` events, an in-band event fenced by `expectedSeqInBand`, and World streams, so each turn costs one fenced write. Platform authors implement `SessionStorage`, never `ActorStore`.
- **Encryption at rest.** The World adapter encrypts with the run's own key, not the current deployment's, so sessions survive deploys. A key-provider wrapper that gives KV stores the same protection is a follow-up.

The engine enforces four guarantees, verified by one conformance suite across adapters:

1. **Single-writer fencing.** Activating a session fences out any earlier writer. A process that loses the fence stops (`TakenOverError`) without finalizing the session.
2. **Atomic checkpoint and inbox consumption.** The consumed inbox watermark commits with the head, so crashes never drop or double-deliver messages.
3. **Push-first notification.** Hosts with notifications wake immediately. Others poll from the known cursor, never from the start.
4. **Alarms.** Session timeouts, `ctx.sleep()`, and retry backoff schedule a wake at a time.

## Wake and recovery

Every non-replay strategy needs the same answer to "who runs the next turn, and what if that process dies":

- **Parking.** A wake runs a session until it is idle, records it, and ends the activation. A message delivered while it parks wakes it again.
- **Leases.** Claiming a session sets its lease in the same fenced write, and the owner renews it while it runs. A wake skips a session whose lease is live, so no replica takes over a running turn. Once the lease expires, any process may resume the open turn.
- **Alarms.** Session timeouts and leases are kept with the session. Long-lived servers fire them from in-process timers. When the store implements `list`, each server also scans for due alarms at start and every few seconds, so a crashed turn resumes and timeouts fire after a restart.
- **Requests.** On Vercel, a turn started by a request keeps the function alive with `waitUntil` until the turn parks.
- **Proposed, not built:** a public callback that a platform's queue or cron calls to wake a session, a queue route for `vercelWorld()` crash recovery, and an inline time budget that hands long turns to that route.

## `SessionRecord`: schema-versioned state with chunked history

A non-replay host resumes a session from explicit, schema-versioned data. The state is a **small mutable head** and **immutable history chunks**:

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

- **Constant write size per step.** `eve` writes only the new chunk and the head, never the full history.
- **No deployment pinning between turns.** `SessionCheckpoint` is versioned and migrated, so any deployment resumes a parked session without a handoff protocol.
- **Mid-turn recovery.** If a deploy changes a tool or schema mid-turn, `eve` settles pending interaction cards and surfaces a model-visible error. If an `OpenTurn` cannot be migrated, `eve` fails just that turn and keeps the idle checkpoint.
- **Portable records.** Because the record is explicit, a later change can export, import, and fork sessions, for example moving a local TUI session to a deployment or retrying a conversation from turn N.

## Portable durable tools

Stable `defineTool` is unchanged. Durable tools that run on every platform use `defineDurableTool` from `eve/experimental/platform`:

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

- **One runner, `advanceToolRun`.** On actor strategies, each durable tool run is an actor: its mailbox receives answers, hook deliveries, and child replies, and alarms drive `sleep` and retry backoff. Each wake runs `execute` from the top with recorded `ctx.step()` results memoized, until it returns or suspends.
- **On `workflow()`,** a pre-compiled framework workflow calls the same `advanceToolRun` inside a step and maps suspensions to Workflow's `sleep()` and hooks. User tool files stay plain TypeScript.
- **Primitives:** `ctx.step`, `ctx.sleep`, `ctx.hook`, `ctx.ask`, `ctx.agent`, `ctx.continueAsNew`, and `background: true` for tasks that return a receipt immediately.
- **Built-ins** (`agent`, `ask_question`, `sleep`, background `bash`) run on the same runner on actor strategies and keep their Workflow implementations under `workflow()`.
- **`defineWorkflowTool`** keeps working on `workflow()`. On other strategies, `"use workflow"` files fail at build time with an error pointing to `defineDurableTool`.

## Architecture and invariants

- **Boot:** `start()` runs one ordered phase list and returns an explicit `App` passed to routes, turns, and steps. No process-global host registry.
- **Build artifacts come from the strategy.** `workflow()` declares its transforms, `flow` route, and queue triggers. Actor strategies declare only their wake route. Apps get only the routes their strategy needs.
- **Cold start:** the built-in Vercel declaration lazy-imports heavy SDKs on first use.
- **Mechanical invariants (`pnpm guard:invariants`):**
  - `process.env.VERCEL*` reads and `@vercel/*` imports stay inside `packages/eve/src/platform/vercel/`.
  - Generic code receives `App` from its caller instead of reading process globals.
  - The session core imports no Node built-ins and routes clocks and timers through its host.

## Rollout

One user-facing milestone, so no platform primitive ships without full parity. The stack lands it in this order:

1. Isolate Vercel behind the internal platform contract, an explicit `App`, and a Node-free core.
2. Land `SessionRecord`, the actor engine with its KV adapter, and the conformance suite.
3. Land the portable tool runner, `defineDurableTool`, and the `eve/experimental/platform` entry.
4. Land the actor session runtime with the `sessions` field, parking, leases, and alarms.
5. Land the World adapter with per-run encryption (`localWorld()`, `vercelWorld()`).
6. Run workflow tool runs, promoted tasks, and subagents on actor hosts through the in-process runner, with results delivered to the durable inbox.
7. Bundle `agent/platform.ts` in production builds and select it before instrumentation and the server start.
8. Batch stream writes and share World log reads, then document the session hosts.

Gates, measured on one Postgres server over 100 turns: `store()` 43 ms p50, the World adapter 63 ms, and `workflow()` 116 ms, all passing every eval gate. The Vercel comparison is not yet rerun on this stack.

Remaining before the default can change:

- Durable runs: move workflow runs and subagent calls onto portable tool actors, so a run survives its process stopping.
- The wake callback, the `vercelWorld()` queue route, and the inline time budget from [Wake and recovery](#wake-and-recovery).
- Remote agents on actor hosts, and `agent/platform.ts` in `eve dev` and `eve eval`.

### Follow-ups, out of this plan

- **Self-hosting kit:** `eve`-owned compute and identity contracts (container sandboxes, bearer-token and JWT callers), Postgres and Redis recipes, and a container deployment guide.
- **Runtime-defined agents:** a separate research doc for resolving an agent definition by id and version when a session wakes.
- **Session export, import, and fork.**
- **Cross-channel attach:** following and messaging a session from another client (for example, a TUI on a Slack thread), with the originating channel rendering messages from other sources.

### Open questions

- Should a generic `world(instance)` strategy exist for other Worlds, such as Postgres, or does `store(kv)` cover them? `store()` on Postgres already outperforms the World adapter on Postgres.
- Should multi-process access to one `localWorld()` data directory be supported, or documented as single-process?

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

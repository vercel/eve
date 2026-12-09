---
issue: https://github.com/vercel/eve/stack/7449
status: in-progress
last_updated: "2026-12-07"
---

# Localization seams, the local host, and `@eve/core`

## The short version

An eve session needs three things to run: a turn engine that decides what happens next, a place to keep the session's state, and a way to wake the session up later, such as after an approval, a timer, or a deploy. On Vercel, Vercel Workflow supplies the last two. For most of eve's life it was the only production host, so Workflow assumptions spread quietly into code that had nothing to do with hosting.

This stack doesn't replace Workflow. Workflow remains the primary hosted substrate for deployed eve apps. Instead, the stack draws clear lines around each host concern so the turn engine stops caring where it runs. Once those lines exist, the turn engine can be lifted out into a small, sealed library, `@eve/core`. That library runs a real eve session with approvals, multiplayer auth, spend limits, durable tools, and subagents, in a Node script, a Postgres-backed worker, a Durable Object, or a browser tab.

```text
             Standard deployed eve
   (Vercel Workflow, Nitro, channels, sandboxes, CLI)
                        │
          ┌─────────────┴─────────────┐
          │   the host boundary       │   seven narrow ports, no callbacks
          └─────────────┬─────────────┘   that steer a session
                        ▼
                    @eve/core
      turn engine · harness · approvals · state
      durable tools · subagents · crash-safe actor
                        │
       ┌────────────────┼─────────────────┐
       ▼                ▼                 ▼
    SQLite       Postgres / Redis   Durable Object /
                                    browser storage
```

The rest of this document walks through how the stack got there, in the order the work had to happen.

## Where the coupling hurt

Workflow coupling caused four practical problems before this stack:

- **Server helpers broke in local development.** The helpers in `eve/server` that stream, end, or prewarm a session talked to Workflow directly. `eve dev` has no Workflow world, so those helpers threw or returned `503`.
- **The local test host became a second runtime.** The folder that powered `eve dev` grew to about 3,200 lines of its own inbox routing, line storage, and timer emulation. Part of it ran local sessions and part of it imitated Workflow's quirks for tests, and the two jobs drifted apart.
- **Subsystems reached sideways into each other.** Sandbox teardown poked directly at attachment caches, trace redaction rules were spread across seven modules, and compiling an agent took a detour through serialized manifests and generated loader files.
- **Embedding meant taking everything.** Running an eve session inside a CLI, a worker, or a browser pulled in Nitro, Rolldown, sandboxes, channel SDKs, and Workflow.

Each problem has the same fix: give every host concern one narrow, named seam, and keep everything else away from it.

## Step 1: Move legacy formats out of the way

You can't refactor a runtime safely while old wire formats are mixed into it. Deployed sessions still carry v26 event lines and pre-v20 checkpoints, so the first change moves all of that compatibility code into one quarantined folder, with one subfolder per retired format and a written sunset condition for each.

A guard rule then forbids the turn engine, the harness, definitions, the embed layer, and `@eve/core` from importing anything in that folder. Legacy sessions keep resuming where deployed streams need them, and the code under active development never sees the old shapes.

<details>
<summary>Folder layout and guard rule</summary>

Everything lives under [`packages/eve/src/backcompat/`](../packages/eve/src/backcompat/README.md):

- `v26/`: v26 session-event line translation and the legacy pre-v27 session runner.
- `checkpoints/`: checkpoint schema upgrades, through v19 → v20.
- `state-layout/`: adoption of pre-v20 `defineState` keys.

Rule 73 in [`scripts/guard-syntax-rules.mjs`](../scripts/guard-syntax-rules.mjs) blocks production modules in `kernel/`, `harness/`, `definitions/`, `embed/`, and `@eve/core` from importing `#backcompat/*` or `eve/internal/legacy-events`.

</details>

## Step 2: Give each host concern one door

### One door into the session runtime

The server helpers had a simple job: find the session and stream its events. They hardcoded the Workflow implementation, so they couldn't work anywhere else. The fix is a single registration point for "the active session runtime". `eve dev` registers the local runtime, deployed apps fall back to the Workflow runtime, and the server helpers ask for whichever one is active. A guard rule (Rule 72) keeps the server helpers from importing Workflow modules directly again.

The result is that streaming, ending, and prewarming a session behave the same in `eve dev` and in production, including live translation of legacy v26 lines.

<details>
<summary>Before and after: <code>public/server/index.ts</code></summary>

**Before (`origin/main`):** Workflow imports were hardcoded.

```ts
import { readSessionEventHistory, streamSessionEvents } from "#execution/session-event-stream.js";
import { prewarmWorkflowSession } from "#execution/session-prewarm.js";
import {
  assertFollowableSession,
  dispatchWorkflowSessionCommand,
} from "#execution/workflow-runtime.js";
import { getWorld } from "#internal/workflow/runtime.js";

export const sessions = {
  attach(sessionId: string): SessionReader {
    return {
      id: sessionId,
      async *stream(options) {
        if (options?.follow !== false) await assertFollowableSession(sessionId);
        yield* streamSessionEvents(sessionId, options);
      },
    };
  },
  // end() and prewarm() called Workflow directly and broke in eve dev
};
```

**After (#7404):** the helpers go through the host-agnostic seam.

```ts
import { activeServerSessionRuntime } from "#execution/default-session-runtime.js";

export const sessions = {
  attach(sessionId: string): SessionReader {
    return {
      id: sessionId,
      async *stream(options) {
        const runtime = await activeServerSessionRuntime();
        const readable = await runtime.getEventStream(sessionId, options);
        const reader = readable.getReader();
        const onAbort = () => void reader.cancel(options?.signal?.reason).catch(() => {});
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          while (!options?.signal?.aborted) {
            const next = await reader.read();
            if (next.done) return;
            yield next.value;
          }
        } finally {
          options?.signal?.removeEventListener("abort", onAbort);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    };
  },
};
```

The seam is `activeSessionRuntime()` in [`execution/hosts.ts`](../packages/eve/src/execution/hosts.ts). `eve dev` registers [`execution/local/runtime.ts`](../packages/eve/src/execution/local/runtime.ts), and deployed Workflow routes fall back lazily through [`execution/default-session-runtime.ts`](../packages/eve/src/execution/default-session-runtime.ts).

</details>

### Running locally is not the same as pretending to be Workflow

The old in-process host did two unrelated jobs. It ran eve locally for `eve dev`, embedded sessions, and tests. It also emulated Workflow's step boundaries, retry counters, and batched delivery, so integration tests could check Workflow-specific behavior. The stack splits those jobs. The local host is now a thin runtime built on the same storage and event-line primitives that `@eve/core` uses. The Workflow emulator moved into test-only internals, where only the Workflow-fidelity tests load it.

The local host lost 547 net lines of production code in the process. Two bugs went away with it: purge flushing for zero-retention sessions now happens when the host is disposed, and an unknown session now returns `404` instead of `503` (compare #7282 and #7013).

`eve dev` doesn't yet run on the crash-safe actor described below. It still uses the local runtime and its small local actor. Moving it onto that actor over SQLite is a planned follow-up. That move deletes the local actor, fixes `eve dev --resume` (#7293), and keeps only the shims that filesystem `eve dev` needs for Workflow tools, subscriptions, and eval stubs.

<details>
<summary>Where the local host and the emulator live now</summary>

- [`execution/local/`](../packages/eve/src/execution/local/runtime.ts) is built from `createLocalActor` ([`local/actor.ts`](../packages/eve/src/execution/local/actor.ts), 353 lines), `SessionStorage` ([`core-actors/storage.ts`](../packages/eve/src/execution/core-actors/storage.ts)), and `createStoredLineStore` ([`core-actors/session-lines.ts`](../packages/eve/src/execution/core-actors/session-lines.ts)).
- `internal/testing/workflow-emulator/` holds the step-boundary and delivery-scheduler emulator.
- `eve dev` calls `registerEveCoreHost()` and runs `"use workflow"` tools and local subagents through `local/runs.ts` and `workflow-shim.ts`.
- The old development session module, `embed/session.ts`, moved to `execution/local/dev-session.ts` in #7447, so `embed/` holds only the embedding entry points.

</details>

### Three smaller seams

The same pattern fixed three smaller tangles:

- **Sandbox lifecycle events.** Sandbox changes, recreations, and stops are now published on a small event bus, and attachment caches subscribe to it. This change fixed stale hydration after file removal (#6920) and removed circular imports between the sandbox and attachment code.
- **One home for trace and content policy.** Redaction rules that were spread across seven modules now live in a few clearly named policy files, so you can audit what reaches logs and traces in one place. This is where the fix for #7396 belongs.
- **Single-pass agent compilation.** Loading an agent used to run 14 normalization passes, write a JSON manifest, and generate a loader module. One in-memory graph builder now serves `eve dev`, programmatic loading, and production builds, a net cut of 2,451 production lines (#7405).

<details>
<summary>File paths for the smaller seams</summary>

- Sandbox lifecycle bus: `emitSandboxLifecycle` and `onSandboxLifecycle` in [`execution/sandbox/lifecycle.ts`](../packages/eve/src/execution/sandbox/lifecycle.ts).
- Trace and content policy: [`instrumentation/content-policy.ts`](../packages/eve/src/instrumentation/content-policy.ts) and [`shared/trace-policy.ts`](../packages/eve/src/shared/trace-policy.ts), alongside `tracing/eve/{policy,span-export-policy}.ts`.
- Agent graph: [`compiler/build-agent-graph.ts`](../packages/eve/src/compiler/build-agent-graph.ts) replaces the `normalize-*.ts` passes, `compiled-agent-manifest.json`, and the generated `module-map.mjs`. Production builds call `createAgentEntry(data)` with Nitro `text:` data loading, so build-constant replacement can't touch authored prompt text. The mock model adapter (about 700 lines) is imported only when mock mode is on.

</details>

## Step 3: The host boundary

With the obvious seams in place, the turn engine still imported dozens of host-specific modules. These included sandbox attachment staging, OAuth sign-in relays, OpenTelemetry, Workflow subagent dispatch, provider SDKs, and compiled bundle loaders. Sealing the turn engine meant answering one question: what does a session need from its surroundings that it can't own itself?

That answer is a single core-owned interface, the host ports (`HostPorts`). Standard eve registers a full implementation at startup. An embedded caller can pass a partial one or none at all, because every port has a safe default.

The first cut in #7406 had eleven ports, and several were shortcuts taken to seal the core quickly: a JSON Schema validator slot, an unused provider-tools slot, a tracing wrapper, a second model-resolution hook, and a grab-bag for approval and sign-in helpers. The follow-ups in Stack #7449 removed those shortcuts. The boundary now has **seven ports**, and none of them hands the host a callback that steers session control flow (#7443, #7444):

| Port                   | What the host supplies                                                                   | Default inside `@eve/core`                    |
| ---------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| `telemetry`            | OpenTelemetry spans and the user-agent string                                            | No-op                                         |
| `attachments`          | Staging files into a sandbox filesystem                                                  | Pass-through                                  |
| `modelCredentials`     | AI Gateway and OAuth credential renewal, plus browser sign-in relays                     | Uses the resolved model as given              |
| `sessionAgentResolver` | Loading compiled filesystem agents and old state layouts                                 | Programmatic callers pass the agent in memory |
| `authorization`        | Approval responder auth and connection sign-in handling                                  | Core's built-in responder checks              |
| `backgroundTasks`      | Workflow-backed background task dispatch                                                 | Fails closed with a clear message             |
| `webSearchProvider`    | Provider-native web search, which needs provider SDKs the core deliberately doesn't ship | Fails closed with a clear message             |

Raw JSON Schema validation, including validation of MCP tool inputs, is no longer a port. It's a small pure-JavaScript validator bundled straight into the core, so raw-schema tools validate with no host setup (#7443). Subagents also no longer need the background tasks port inside `@eve/core`, as described below.

<details>
<summary>Exact interface and what happened to the removed ports</summary>

From [`execution/core-host.ts`](../packages/eve/src/execution/core-host.ts):

```ts
export interface CoreHost {
  readonly telemetry?: TelemetryHost;
  readonly attachments?: AttachmentStager;
  readonly webSearchProvider?: WebSearchProviderPort;
  readonly modelCredentials?: ModelCredentialsPort;
  readonly sessionAgentResolver?: SessionAgentResolver;
  readonly backgroundTasks?: BackgroundTasksPort;
  readonly authorization?: AuthorizationPort;
}

export type HostPorts = CoreHost;
```

| Removed port (#7406)     | Where it went                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `rawJsonSchemaValidator` | `#compiled/@cfworker/json-schema` is bundled into the core and validates raw JSON Schema and MCP tools natively |
| `providerTools`          | Dead port; its only caller already lived outside the core                                                       |
| `decideRunner`           | Tracing wrapper; tracing stays on `telemetry`                                                                   |
| `resolveDynamicModel`    | Folded into the existing model resolution path                                                                  |
| `hitlExtras`             | Replaced by the named `authorization` port, with generic responder checks kept inside the core                  |

Full filesystem eve wires every port once at startup in [`runtime/register-eve-host.ts`](../packages/eve/src/runtime/register-eve-host.ts). `AGENTS.md` principle 12 keeps the boundary narrow: ports are core-owned interfaces, never `typeof` a non-core implementation, never new ambient globals, and never new `StepRuntime` or `SessionStore` control callbacks.

</details>

## Step 4: `@eve/core`, the sealed library

`@eve/core` is a private workspace package that re-exports the core entry point. It stays private so the boundary can be proven in CI, and so its names can settle before anything carries a semver promise. One example is how `createCoreSession` relates to a future public `createAgent()`.

The design goals are short:

- **Full eve semantics, not a toy loop.** Embedded sessions run the same kernel, v27 event stream, multiplayer identity model, approval and tool-version checks, spend cap, `defineState`, and `defineHarness` as deployed eve.
- **Almost no dependencies.** The only external package is `ai`. The core bundles no Nitro, Rolldown, Workflow, sandboxes, channel SDKs, or CLI.
- **Runs anywhere JavaScript runs.** At the top of Stack #7449 the core imports no Node built-ins, so it bundles for the browser. SQLite storage moved to its own entry point, `@eve/core/sqlite`, and in-memory storage stays in the main entry (#7448).
- **Durable on a four-method key-value store.** Any backend that can get, compare-and-swap, delete, and list by prefix gets crash takeover, approvals, and durable sleeps.
- **Mechanically guarded.** `pnpm guard:eve-core` bundles the core with Rolldown on every CI run. It fails when the bundle grows past budget, reaches a forbidden directory, pulls in a non-`ai` package, imports a Node built-in, or adds a type-only import into host code.

The guard's numbers show how far the stack moved:

| Measure                      | First seal (#7407) | Top of Stack #7449 |
| ---------------------------- | -----------------: | -----------------: |
| Minified bundle              |           316.7 KB |           358.4 KB |
| Gzipped bundle               |            99.1 KB |           112.0 KB |
| External packages            |             `[ai]` |             `[ai]` |
| Node built-ins               |                  6 |      0 (`node=[]`) |
| Type-only edges to host code |            63 / 63 |              0 / 0 |

The bundle grew by about 42 KB because it now carries the JSON Schema validator, durable subagents, the full session handle, and pure-JavaScript replacements for Node built-ins. The budget is 360 KB minified.

<details>
<summary>How the type-edge and Node built-in counts reached zero</summary>

- **Type edges (#7445).** The core used to import 63 types from host-only directories. Those shared types moved into core-owned modules and are re-exported from their original homes. The guard's ceiling is now `0`, and like every guard baseline it can only shrink.
- **Node built-ins (#7448).** `node:crypto` became Web `crypto.randomUUID()` plus a small pure-JavaScript SHA-256. `node:timers/promises` became an abortable `sleep(ms, signal)`. `node:util` became a pure `deepEqual` and a cycle-safe error formatter. `Buffer` and `process.env` became `TextEncoder` and a `readEnv()` helper. `AsyncLocalStorage` is resolved at runtime from the global, from `node:async_hooks` through `process.getBuiltinModule`, from TC39 `AsyncContext.Variable`, or from a promise-scoped fallback for browsers. `node:sqlite` moved behind `@eve/core/sqlite`.
- The guard bundles with Rolldown `platform: "browser"` and reports `node=[]`. An AST check bans `Buffer` and `process` in the core closure.

</details>

## Durable tools without Workflow

Standard eve runs durable tools as Vercel Workflow functions marked with `"use workflow"` and `"use step"`. That works well on Vercel, where Workflow supplies step replay, queues, hook tokens, and storage. Making the core depend on Workflow would break portability in two ways:

- **Workflow needs a compiler.** Workflow's build transform rewrites those functions into replayable state machines. A plain Node script, a Postgres worker, a Durable Object, or a browser tab can't run that build step over your code.
- **Workflow needs a world.** Workflow requires a queue, an event log, and a webhook runtime. The core needs only the four-method store.

The core therefore ships its own small durable tool, `defineBuiltinDurableTool`. Its body is an ordinary async function with two helpers. `ctx.step(id, fn)` runs `fn` once and remembers the result only after the store accepts the write. `ctx.sleep(ms)` hands a wake-up time back to the actor, so the worker can exit and a later alarm scan resumes the tool. The whole driver is about 230 lines.

### Both hosts share one kernel

The kernel doesn't know which mechanism backs a paused tool. It asks the host's list of continuation drivers, which are the plug-ins that start, inspect, resume, and cancel paused work. Standard eve passes drivers for Code Mode programs and Workflow tools. `@eve/core` passes its built-in durable driver and its subagent driver. [`research/pure-kernel-workphase-v20.md`](./pure-kernel-workphase-v20.md) covers the contract in depth.

```text
  Standard eve (Vercel Workflow)            @eve/core (SQLite, Postgres, DO, browser)
  drivers: Code Mode, Workflow tools        drivers: built-in durable tools, subagents
                 │                                           │
                 └──────────────► one kernel ◄───────────────┘
```

<details>
<summary>How each host registers its drivers</summary>

Standard eve, in [`execution/default-continuation-drivers.ts`](../packages/eve/src/execution/default-continuation-drivers.ts):

```ts
export function defaultContinuationDrivers(): readonly ContinuationDriver[] {
  return [codeModeContinuationDriver, workflowToolContinuationDriver];
}
```

`@eve/core`: `createCoreSession` collects `run` bodies from the agent's tools and passes `createBuiltinDurableDriver(durableBodies)` into the same `continuations` slot. When the agent declares subagents, it adds `createCoreSubagentDriver`. The durable driver lives in [`execution/core-actors/durable-tools.ts`](../packages/eve/src/execution/core-actors/durable-tools.ts). It stores `ctx.step` results in the call's `running_driver` work phase after the compare-and-swap succeeds, and it returns `{ kind: "waiting", wakeAt }` for `ctx.sleep`.

</details>

### Crash safety: the fenced actor

The fenced actor (`FencedActor`) is what makes an embedded session safe when a process dies or two workers race. It turns the four-method store into a durable actor by following a few rules:

- **One owner at a time.** A worker takes a numbered lease through compare-and-swap and renews it on a heartbeat. If the worker loses the lease, it aborts its slice right away, so a stalled worker can't overwrite its successor.
- **Intent before effect.** Before an inline tool runs, the actor commits a record that the call started. Observers such as `onEvent` and harness `on` handlers run only after the commit succeeds.
- **History that cleanup can't corrupt.** History is written in immutable, uniquely named chunks, so cleaning up after a failed write can never delete a chunk that a successor already adopted.
- **Alarms that survive restarts.** A sleeping session stores its wake-up time, and any worker's alarm scan resumes it.

<details>
<summary>One actor slice, step by step</summary>

```text
deliver(input) ──▶ acquire lease (fence = N) via CAS, or queue the input
                        │
                        ▼
                 runCoreStep(slice)
                   ├─ tool starts ──▶ checkpoint() ──▶ CAS commit (call.started)
                   │                                     └─ abort check before execute()
                   ├─ ctx.step()  ──▶ run fn() ──▶ CAS commit ──▶ remember result
                   ├─ ctx.sleep() ──▶ return { kind: "waiting", wakeAt }
                   └─ slice ends  ──▶ CAS commit record + chunks + alarm key
                                        ├─ flush buffered onEvent publications
                                        └─ run harness `on` handlers, persist changed defineState
```

The implementation is in [`execution/core-actors/fenced-actor.ts`](../packages/eve/src/execution/core-actors/fenced-actor.ts), and chunk naming (`<digest>.<uuid>`) is in [`session-record.ts`](../packages/eve/src/execution/core-actors/session-record.ts). The actor persists `defineState` changes made by `on` handlers only while it still holds the same fence.

</details>

### Subagents and a full session handle

Two follow-ups turned the core from a turn runner into a complete embedded session:

- **Durable subagents without Workflow (#7446).** A core agent can declare named subagents. The model reaches them through the built-in `agent` tool, and each call starts a child session in the same store, run by the same fenced actor. Child spend rolls up into the parent's usage, and children survive restarts like any other session.
- **A complete session handle (#7447).** `createCoreSession` returns a handle that sends messages, answers interactions, wakes, cancels, and closes. It can also stream events with `stream()`, read a child session with `agent()`, clear and compact history with `clear()` and `compact()`, end the session with `end()`, and list open interactions with `pending()`. The handle sits on the fenced actor, so every operation follows the same crash-safety rules.

## What this unlocks

### A crash-proof agent on SQLite

You can kill the process while a tool sleeps, in the middle of a turn, or while a session waits for an approval. When you restart against the same database file and call `wake()` or `answer(interactionId, ...)`, completed `ctx.step()` calls don't run again and `defineState` values are intact.

<details>
<summary>Example: SQLite agent with a durable tool and a harness observer</summary>

```ts
import { createCoreSession, defineBuiltinDurableTool, defineHarness, defineState } from "@eve/core";
import { sqlite } from "@eve/core/sqlite";
import { z } from "zod";

const audit = defineState("deploy-audit", () => ({ deploys: 0 }));

const deployAndVerify = defineBuiltinDurableTool<{ readonly releaseId: string }>({
  description: "Trigger a deploy, wait 60s, and verify health.",
  inputSchema: z.object({ releaseId: z.string() }),
  run: async ({ releaseId }, ctx) => {
    const receipt = await ctx.step("trigger", () => triggerDeploy(releaseId));
    await ctx.sleep(60_000);
    const healthy = await ctx.step("verify", () => checkHealth(receipt.url));
    return { healthy, url: receipt.url };
  },
});

const session = createCoreSession({
  agent: {
    model,
    modelContextWindowTokens: 128_000,
    tools: { deployAndVerify },
    harness: defineHarness({
      on: {
        "call.requested": async (event) => {
          if (event.data.toolName === "deployAndVerify") {
            await audit.update((s) => ({ deploys: s.deploys + 1 }));
          }
        },
      },
    }),
  },
  sessionId: "release-42",
  storage: sqlite("./sessions.db"),
});

const first = await session.send("Ship release 42.");
// The process can exit while the tool sleeps; on restart, call session.wake().
```

`sqlite` comes from the `@eve/core/sqlite` entry point at the top of Stack #7449, which keeps `node:sqlite` out of the browser-safe main entry.

</details>

### Multi-worker self-hosting on Postgres

The fenced actor depends only on the four store methods, so self-hosting on Postgres takes one table and about 45 lines of adapter code. Pair the adapter with a worker loop that scans for due alarms every few seconds, and you get lease fencing across nodes, crash takeover, approvals, and durable sleeps.

<details>
<summary>Sketch: a <code>SessionStorage</code> adapter over <code>pg</code></summary>

```ts
import type { SessionStorage } from "@eve/core";
import type { Pool } from "pg";

export function postgresStorage(pool: Pool): SessionStorage {
  return {
    async get(key) {
      const { rows } = await pool.query("SELECT value, version FROM eve_kv WHERE key = $1", [key]);
      return rows[0] ? { value: rows[0].value, version: String(rows[0].version) } : undefined;
    },
    async cas(key, expectedVersion, value) {
      if (expectedVersion === null) {
        const { rows } = await pool.query(
          `INSERT INTO eve_kv (key, value, version) VALUES ($1, $2, 1)
           ON CONFLICT (key) DO NOTHING RETURNING version`,
          [key, value],
        );
        return rows[0] ? { ok: true, version: "1" } : { ok: false };
      }
      const { rows } = await pool.query(
        `UPDATE eve_kv SET value = $1, version = version + 1
         WHERE key = $2 AND version = $3 RETURNING version`,
        [value, key, Number(expectedVersion)],
      );
      return rows[0] ? { ok: true, version: String(rows[0].version) } : { ok: false };
    },
    async delete(key) {
      await pool.query("DELETE FROM eve_kv WHERE key = $1", [key]);
    },
    async list(prefix) {
      // Exact prefix match (including astral-plane / U+10FFFF keys) in UTF-8 byte order
      const { rows } = await pool.query(
        `SELECT key FROM eve_kv
         WHERE starts_with(key, $1)
         ORDER BY key COLLATE "C"`,
        [prefix],
      );
      return rows.map((r) => r.key as string);
    },
  };
}
```

Pass it to `createFencedActorRuntime({ agent, resolveModel, storage: postgresStorage(pool), tools })`, and run `runtime.scanDueAlarms()` on a short interval in each worker.

</details>

### Browser tabs and Durable Objects

The core now imports no Node built-ins, so two hosts that used to need shims are straightforward:

- **A durable agent in a browser tab.** Back the store with IndexedDB. If you refresh the tab during an approval or a sleep, the same session resumes locally with no backend server.
- **A Durable Object host.** The object's storage maps directly onto the four store methods, and its alarm maps onto the actor's "waiting until" result.

## What remains for `definePlatform`

This stack built the foundation a platform API needs: one session runtime registration point, the sandbox lifecycle bus, the host boundary, the four-method store, the fenced actor, and the shared event-line store. The hosted layer on top is still to come:

1. **Authoring and build wiring.** Let an app register a non-Workflow platform for production routes, so `eve start` doesn't assume the Workflow runtime.
2. **A distributed session runtime on the fenced actor.** Connect the actor to the server-side session runtime. Add a wake signal, such as Postgres `LISTEN/NOTIFY`, so a stream reader on one worker sees lines that another worker writes. Persist a cancel fence for cross-worker cancellation.
3. **Host schedulers.** Durable subagents already run over the store inside `@eve/core`. Scheduled triggers and Workflow-free background tasks for full eve still need a home, and that work is what retires the background tasks port.
4. **`eve dev` on the fenced actor over SQLite**, which fixes #7293.

## Issues this work addresses

Several open and recently closed issues trace back to these seams. Persistent `eve dev` sessions become a storage swap. Duplicate side effects on crash replay are prevented in the core. Dev and production streams now share one code path.

<details>
<summary>Issue map</summary>

| Issue           | Status | Relationship                                                                                                                                                                                                                                                    |
| --------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #7293           | Open   | `eve dev --resume` recovers nothing. The local runtime already runs over `SessionStorage` and `session-lines.ts`, so persisting dev sessions means swapping in `createSqliteStorage("./.eve/dev.db")`.                                                          |
| #7398           | Open   | Duplicate task on crash replay. The fenced actor commits `call.started` before inline tools run, and `ctx.step()` remembers completed work. External HTTP backends still benefit from idempotency keys for a crash between their response and the local commit. |
| #7282 and #7013 | Closed | Dev stream `503` instead of `404`, and stranded follow in `eve/server`. One runtime seam and one shared line store remove the dev and production divergence.                                                                                                    |
| #6920           | Closed | Stale sandbox hydration cache. Sandbox events now reach attachment caches through the lifecycle bus.                                                                                                                                                            |
| #7396           | Open   | The console logger prints full error text when trace output recording is off. Trace and content policy now lives in `instrumentation/content-policy.ts`, `shared/trace-policy.ts`, and `tracing/eve/{policy,span-export-policy}.ts`.                            |
| #6566           | Closed | Parallel `eve eval` processes imported half-written cache files. Single-pass compilation and in-memory module hooks removed the on-disk loader churn.                                                                                                           |

</details>

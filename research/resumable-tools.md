---
issue: https://github.com/vercel/eve/pull/8086
status: in-progress
last_updated: "2026-12-21"
---

# Resumable tools: one state-machine primitive for eve

## 1. Problem and two orthogonal axes

Before this architecture, eve maintained three separate execution mechanisms for tools:

- **Ordinary tools** (`defineTool`): run inline in one invocation and return a result.
- **Workflow tools** (`defineWorkflowTool`): linear functions compiled with `"use workflow"` that suspend on timers, hooks, or human questions via replay.
- **Internal durable tools** (`defineDurableTool`): an internal wrapper that faked replay on top of eve's continuation state machine.

This split created an awkward local minimum. Built-ins like `ask_question` and `sleep` had to be defined twice (once for Workflow World, once for core). `bash` background promotion relied on private symbols, return-value interceptors, and a hardcoded Workflow poller. And the internal durable-tool wrapper paid every complexity tax of replay—determinism rules, positional indices, fingerprint checks, deployment pinning—without even gaining linear `"use workflow"` syntax.

Tool discussions often conflate two independent axes:

- **Turn semantics (what the model sees):** does a call block the active turn until it settles (`execute`), or return an immediate receipt so the model can keep talking and receive the result later without steering interruption (`task`)?
- **Compute lifecycle (what the host does):** does the call complete in one invocation, or can it spin compute down to zero while waiting on a timer, a human answer, an external hook, child tools, or a child session?

Both axes vary independently. `ask_question` and `sleep` block the turn yet must spin compute down for hours or days. `bash` starts foreground and detaches into a background task only if it runs long (or is steered). Neither fits cleanly into "just background tasks" or "just replay".

---

## 2. The primitive: explicit resumable tools

Instead of replaying a function from line 1 on every wake-up, a resumable tool is an explicit state machine over JSON state. Each transition executes once and returns one of three outcomes: finish (`done`), park compute on a typed wait (`wait`), or settle the foreground call with a receipt and continue durably in the background (`detach`).

`defineResumableTool()` starts as an **internal primitive (`eve/internal`)** so the transition, checkpointing, and steering contracts can prove out across built-ins and hosts without premature public semver lock-in. Ordinary `defineTool({ execute })` stays unchanged as the public authoring API and behaves as zero-cost sugar over a 1-step `{ done }` transition.

```ts
type ToolWait =
  | { readonly wakeAt: number }
  | { readonly ask: ToolQuestion; readonly wakeHook?: string }
  | { readonly asks: readonly ToolQuestion[]; readonly wakeHook?: string }
  | {
      readonly hook: string;
      readonly hooks?: readonly string[];
      readonly interactionIds?: readonly string[];
    }
  | {
      readonly callTools: readonly DurableToolRequest[];
      readonly options?: DurableToolCallBatchOptions;
    }
  | { readonly child: readonly string[]; readonly wakeAt?: number };

type ToolTransition<TState extends JsonValue, TOutput> =
  | { readonly done: TOutput; readonly isError?: boolean; readonly usage?: TokenUsage }
  | { readonly wait: ToolWait; readonly state: TState }
  | {
      readonly detach: {
        readonly receipt: string;
        readonly state: TState;
        readonly wait?: ToolWait;
      };
    };

interface ResumableToolSpec<TInput, TState extends JsonValue, TOutput> {
  start(input: TInput, ctx: ResumableToolContext): Promise<ToolTransition<TState, TOutput>>;
  resume(
    state: TState,
    event: ToolWakeEvent,
    ctx: ResumableToolContext,
  ): Promise<ToolTransition<TState, TOutput>>;
  onCancel?(state: TState, ctx: ResumableToolContext): Promise<JsonValue | void> | JsonValue | void;
}
```

`ResumableToolContext` passes two distinct signals:

- `ctx.signal`: hard cancellation (session cancelled, turn aborted, or task cancelled).
- `ctx.steeringSignal`: soft signal fired when a steering message arrives while the tool is running, enabling cooperative yield or `{ detach }` without killing in-flight work.

All four tool lifecycles emerge from the three transition variants without a separate `mode` enum:

- **Inline tool (`defineTool({ execute })`):** returns `{ done }` immediately (zero continuation persisted).
- **Foreground checkpointed tool (`ask_question`, `sleep`):** returns `{ wait, state }`.
- **Always-background task (subagents, background workers):** `start` returns `{ detach: { receipt, state } }` immediately.
- **Dynamic promotion (`bash`, Code Mode on steer):** returns `{ done }` on the fast path, or `{ detach }` when a yield timer or steering signal fires.

### Data flow and "one fact, one home"

```text
Model tool call
  │
  ▼
batch.work[callId]  (foreground Batch: owns active foreground calls)
  ├── { done }   ──▶ CallReceipt settles immediately (zero continuation stored)
  ├── { wait }   ──▶ ToolContinuation parks in batch.work; kernel wakes on timer / ask / hook / child / callTools
  └── { detach } ──▶ Foreground batch.work settles ONCE with immutable receipt
                     │
                     ▼
                     turn.detached  (background continuations, onSteer: "keep")
                       • detachedHoldTaskIdsOf holds turn open in decideAfterModel
                       • exposed to eve__task_wait / eve__task_cancel (detached-task-control)
                       • cancelled cleanly on session.cancel() / session.clear()
```

Reconciling with `research/non-destructive-steering.md` (#8123): both designs enforce the same one-fact-one-home boundary—foreground calls settle once with a receipt, and background runs live in a single background owner integrated with turn-end holding and task controls. On `#8086`, detached resumable tools live in `turn.detached` rather than spawning a second `promoteToTask` Workflow run, eliminating the old `TaskPromotion` shim and hardcoded poller.

---

## 3. What collapses onto this

### Built-ins written once

`ask_question`, `sleep`, and `bash` each have one canonical `defineResumableTool` definition shared across `FencedActor`, `WorldActor`, browser, and Workflow World:

- `ask_question`: `start` returns `{ wait: { ask }, state: null }`; `resume` returns `{ done: formatAnswer(event.answer) }`.
- `sleep`: `start` returns `{ wait: { wakeAt }, state: { startedAt } }`; `resume` returns `{ done: { sleptMs } }`.
- `bash`: `start` runs the command in the sandbox up to its yield window; if complete it returns `{ done }`, otherwise it returns `{ detach: { receipt, state: { pid, directory, deadlineMs }, wait: { wakeAt } } }`. `resume` polls completion and re-parks; `onCancel` kills the pid.

### Code Mode's two-tier checkpointing

Code Mode (`workflow({ mode: "execute", tools: true })`) runs on `defineBatchResumableTool` (`execution/code-mode/harness.ts` + `execution/code-mode/batch.ts`) with two tiers:

1. **Inline fast-path:** `start` runs the model's JS inside `runProgramSandbox()` with `tools`, `search`, and `ctx.agent` wired to `__bridge`. Pure JS and open inline calls (within `PROGRAM_MAX_INLINE_CALLS`) execute via `ctx.runOpenTool()` without leaving the VM or writing continuation state.
2. **Durable checkpoint boundary:** When the script invokes a gated/approval tool, another resumable tool (`bash`, `ask_question`, subagent), `ctx.agent()`, or exceeds inline call budget, the sandbox pauses at `__bridge` and persists `CodeModeState`—the original `code`, a signed serialized VM `continuation` (`signingKey`), `pending` bridge calls, `counts` (preserving `maxSubagents` / call caps across pauses), `remainingTimeoutMs`, and `unfinished` call notes—returning `{ wait: { callTools, options }, state }`.

`defineBatchResumableTool` executes `wait.callTools` as real first-class child calls under deterministic IDs (`durableChildCallId`), so every inner call inherits normal approval prompts, `scheduleToolCalls`, telemetry, and abort handling. `PendingBatch.settled` and `batch.work` form a crash-safe replay ledger: on restart after partial completion, `resumeDurableBatch()` reconstructs `BatchOutcomes` from the journal without re-running already-settled calls and resumes the VM from `state.continuation`.

Because Code Mode already checkpoints into `CodeModeState`, non-destructive steering does **not** require a separate background VM runner: detaching on steer only requires running detached `wait.callTools` in an isolated detached batch slot (so background child calls do not collide with the parent turn's new foreground `Batch`) and checking `ctx.steeringSignal` between inline bridge calls.

### Subagents on `ctx.sessions`

A background subagent is a child session. Pairing resumable tools with a runtime-owned `ctx.sessions` port (`open`, `send`, `cancel`, `close`, `status`, `ready`, `approve`, `deny`) and `{ wait: { child } }` lets stock subagents (`subagentsHarness`) and custom persistent named subagents run as pure `defineHarness` layers, while the runtime floor enforces auth inheritance, parent `sessionUsage` roll-up, monotonic responder approval/sign-in relay, and cascading cancellation.

---

## 4. Non-destructive steering: mechanism vs. policy

Foreground steering currently forces a binary choice between blocking (`onSteer: "keep"`) and aborting running work (`onSteer: "cancel"`). Resumable tools separate **mechanism** from **policy**:

- **Capability (on the tool):** Tools declare whether background detachment makes sense (`detaches: true` for `bash`, Code Mode, and workflow `execute` runs; `false` for `ask_question` and `sleep`, which exist solely to pause the turn). When triggered, `ctx.steeringSignal` causes `bash` to yield into `{ detach }`, Code Mode to detach its `CodeModeState` into a detached batch slot, and workflow `execute` runs to hand off `{ runId, hookToken }` without interrupting the run.
- **Policy (in the harness, not scattered across tools):** Operational defaults stay `"keep"` / `"cancel"` in `defaultCoreHarness`. Opt-in non-destructive steering (`"keep" | "cancel" | "background"`, with fallback when unpromotable or at the working-task cap) belongs in a named harness policy helper backed by an internal stage (matching `admitLengthCalls` and `scheduleToolCalls` in `shared/harness-definition.ts`) rather than expanding the public `defineHarness` stage list prematurely.
- **Invariants on promotion and streaming:**
  - **Pre-steer authority preservation:** A foreground call dispatched by the original caller _before_ a cross-user steering message arrived retains its dispatch-time authority snapshot when detached; every new model step and tool call emitted after steering reads live `session.auth.steeredBy`.
  - **Per-step `GenerationSteering`:** Decouple `outputStarted` from turn-wide `assistantOutputStarted` so step-0 pre-tool narration does not disable mid-stream steering on steps 1..N.

Layer 3 concerns—read-only `ActiveTurnSnapshot` on `Session` / channel operations, Slack `threadContext` deduplication, and untainted cross-user triage—live at the channel and admission boundary and are detailed in [`research/non-destructive-steering.md`](./non-destructive-steering.md).

---

## 5. Host execution and `defineWorkflowTool` convergence

```text
One resumable tool definition (defineResumableTool / defineTool sugar)
  │
  ├── FencedActor / WorldActor / browser / Node  (hosts/local deleted in #8087)
  │     Runs start/resume natively via continuation table + queue timers & hooks
  │     (zero replay, zero compiler, zero deployment pinning)
  │
  └── Workflow World
        Runs via one generic "use workflow" runner:
          start -> while ("wait") { sleep | ask | hook } -> resume -> done
```

`defineWorkflowTool` remains a **public authoring API** for developers who want `"use workflow"` / `"use step"` linear async TypeScript durability. However, keeping a second kernel invocation engine (`CallOutcome.workflow`, `BlockingWorkflowToolRun` in `eve.work.calls`, separate tool-output projection, and separate `hosts/workflow/tools/` HITL plumbing) forces every cross-cutting feature—steering, `toModelOutput`, interaction expiry—to be built twice.

Convergence keeps the public authoring API intact while retiring the second engine:

1. **One `projectToolSettlement()` helper** shared across inline, resumable, and workflow tools (eliminating three-way projection drift).
2. **A narrow `workflowRuns` host port** (`start`, `cancel`, `detach`) on `StepRuntime` implemented solely by the Workflow host, keeping `@eve/core` `@workflow/*`-free.
3. **A real `workflowToolContinuationDriver`** (promoting the 14-line stub in `execution/tools/workflow/continuation-driver.ts`) storing `{ runId, hookToken }` in standard `batch.work` / `turn.detached`, retiring `CallOutcome.workflow` and `eve.work.calls`, and unifying `ctx.ask()` onto `durable-tools.ts`'s interaction transitions.

---

## 6. Boundaries, invariants, and phased rollout

### Invariants

- **Zero fast-path tax:** Tools returning `{ done }` from `start` write no continuation state and pay no extra storage round-trip.
- **No replay or deployment pinning in core:** Every transition runs once from explicit JSON state; new deploys resume cleanly as long as state stays backward-compatible.
- **One fact, one home:** Foreground calls live solely in `batch.work` and settle once; detached background continuations live solely in `turn.detached`.
- **Safety stays below tools and harnesses:** Approval policies, responder authorization, output bounds, `steeredBy` holds, and parent-child spend/auth inheritance remain enforced by the runtime floor across every transition and detachment.

### Rollout phases

| Phase                                 | Scope                                                                                                                                                                                                                                       | Status                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| **Phase 1: Resumable core**           | Internal `defineResumableTool`, `{ detach }`, `ctx.steeringSignal`, built-in `ask_question`/`sleep`/`bash`, Code Mode checkpointing, `ctx.sessions` subagents, single Workflow runner (`#8086`, net **−936 prod LoC**).                     | Implemented (`#8086`) |
| **Phase 2: Host consolidation**       | Delete parallel `hosts/local/` actor engine so `eve dev`/`eval`/`acp`/in-process HTTP run directly on `FencedActor` (`#8087`, net **−805 prod LoC**).                                                                                       | Implemented (`#8087`) |
| **Phase 3: Driver unification**       | Single `projectToolSettlement()`, real `workflowToolContinuationDriver` over narrow `workflowRuns` host port, retire `CallOutcome.workflow` / `eve.work.calls`, unify workflow `ctx.ask()` HITL.                                            | Planned               |
| **Phase 4: Non-destructive steering** | `"background"` steer transition, `bash`/Code Mode (detached batch slot)/workflow detach-on-steer, dispatch-time `steeredBy` preservation, per-step `GenerationSteering`, harness `steeringPolicy()`, and Layer 3 visibility/triage (#8123). | Planned               |

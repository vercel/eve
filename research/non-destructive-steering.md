---
issue: TBD
status: proposed
last_updated: "2026-12-20"
---

# Non-destructive steering, foreground promotion, and untainted triage

## Problem

In a shared conversation such as a Slack thread, people send follow-up messages while an agent is
mid-turn: correcting a constraint, asking for a quick status check, adding context, or chatting with
a teammate. Today, two unrelated limitations in eve make "always steer, retain the current
principal, and let the agent interim-reply or change course" brittle:

1. **Foreground work has no general way to move to the background, so steering is binary (`keep` vs `cancel`).**
   `ContinuationSteerPolicy` supports only `"keep"` and `"cancel"`. Inline tools (`web_search`,
   connection calls, and `bash` before its 120-second yield timer) block blindly until they finish,
   so the model cannot acknowledge a follow-up or pivot while they run. Foreground workflow tools
   (`execute` entry points) and Code Mode (`workflow({ mode: "execute", tools: true })`) do the
   opposite: steering aborts the running call before the model has even read the new message,
   discarding in-progress work and in-memory JS state even when the message turns out to be a quick
   check-in or unrelated side-chat.

   Meanwhile, eve's background task model (`agent`, `task` / `serve` workflow tools, and
   timeout-promoted `bash`) already delivers the right interaction: steering wakes the model
   immediately, running work stays alive under a `taskId`, and the model decides whether to keep
   waiting (`eve__task_wait`), post an interim reply, redirect, or cancel (`eve__task_cancel`).
   `bash` already has a foreground-to-background handoff (`promoteToTask`), but only its timeout
   triggers it—never steering or a harness policy.

2. **Cross-user steering couples observation with principal taint (`steeredBy`).**
   With `turnPolicy: { mode: "steer", principal: "retain" }`
   ([multiplayer steering](./principal-policy.md)), another signed-in person's message joins the
   running turn under its original caller and immediately sets `session.auth.steeredBy`. That
   taint is the right security boundary once untrusted text enters the main turn's prompt—it
   engages the caller identity hold and `steered()` approvals so another person's words cannot
   spend the caller's access.

   The problem is that channel hooks cannot cheaply tell whether an unmentioned reply is from the
   active turn's own caller, whether a turn is even running, or whether a teammate's message should
   actually enter the main turn's prompt. Forwarding every unmentioned Slack reply with
   `principal: "retain"` causes unrelated side-chat to abort foreground Code Mode programs, arm
   `steeredBy` on the caller's turn, force ephemeral approval prompts on later private tool calls,
   and risk premature turn termination if the model invokes `no_reply` when no tasks are running.
   Filtering replies rigidly before admission causes the opposite failure: real follow-ups drop on
   timeouts or stale thread reads, or fall back to `principal: "match"` and stall behind the active
   turn.

Three smaller runtime gaps compound the same loop:

- **Turn-sticky `GenerationSteering`:** `kernel-host.ts` seeds `outputStarted` from turn-wide
  `projection.outputStarted === turnId`, so once step 0 emits any text (even pre-tool narration),
  steering cannot interrupt later model steps mid-stream.
- **Opaque session state in channel hooks:** `resolveSession()` returns a command handle (`Session`)
  with no lightweight way to read whether a turn is active or who its caller is.
- **Duplicate thread context on steered Slack deliveries:** with
  `threadContext: { since: "last-agent-reply" }`, rapid follow-ups sent before the agent replies
  re-prepend earlier messages already delivered to the turn.

## Mental model: three cleanly separated layers

Separating **mechanism**, **policy**, and **trust** aligns this design directly with eve's
`WorkPhase` v20 state machine ([pure kernel and `WorkPhase` v20](./pure-kernel-workphase-v20.md))
and composable policy stack ([`defineHarness`](./define-harness.md)):

```mermaid
flowchart LR
  subgraph Trust["Layer 3: Trust & admission (Safety floor + Channel)"]
    M[Inbound message] --> T{Same caller or<br/>untainted triage?}
    T -- "ignore (side-chat)" --> U[No interruption<br/>No steeredBy taint]
    T -- "shared status note" --> R[Channel interim note<br/>No history mutation / no taint]
    T -- "same caller" --> D[Steer immediately<br/>No steeredBy taint]
    T -- "other person, relevant" --> S[Steer with retain<br/>Arm steeredBy for new calls]
  end

  subgraph Policy["Layer 2: Steering policy (defineHarness)"]
    D --> P[steerWork policy:<br/>keep / cancel / background]
    S --> P
  end

  subgraph Mechanism["Layer 1: Foreground-to-background promotion (WorkPhase + TaskTable)"]
    P -- "background (if promotable)" --> PR[Settle Work with handoff receipt<br/>Register live task in TaskTable]
    PR --> MODEL[Model wakes with message + Tasks:<br/>wait / interim-reply / cancel & pivot]
  end
```

1. **Layer 1 — Trigger-agnostic foreground-to-background promotion (mechanism).**
   A foreground tool or driver declares _whether and how_ it can hand off in-flight work to a
   background task in `TaskTable`. Promotion settles the foreground `Work` entry in the v20 `Batch`
   once via the existing one-way `settle` transition (with an immutable handoff receipt) and
   registers the live background run in `TaskTable` (`eve.work.tasks`). Because the primitive is
   independent of why it fired, timeout (`bash`'s 120-second yield), steering, or an explicit
   harness/user detach all invoke the exact same transition.
2. **Layer 2 — Steering policy on `defineHarness` (policy).**
   Instead of scattering steering flags across every tool definition, a composable `defineHarness`
   layer decides what happens to running work when steering arrives (`"keep"`, `"cancel"`, or
   `"background"`, with deterministic fallback when work is not promotable or the task table is
   full). Stock eve keeps today's exact behavior as a default harness layer; an agent like `v2`
   mounts one small policy layer to prefer backgrounding across all tools and extensions.
3. **Layer 3 — Untainted triage and active-turn visibility (trust boundary).**
   Same-caller follow-ups never taint `steeredBy` and can bypass external screening via a read-only
   `ActiveTurnSnapshot`. Other people's unmentioned messages are triaged against conversation-public
   metadata before mutating turn history, so pure side-chat never interrupts work or arms
   `steeredBy`, while genuine input joins under `principal: "retain"` with full `steeredBy`
   protection for any _new_ caller-scoped call.

## Proposed authoring API

Every surface below is additive and preserves existing defaults for agents that do not opt in.

### 1. Foreground-to-background promotion capability

Unify the foreground → background handoff already used by `bash` (`promoteToTask`) across all three
foreground execution families so any trigger (timeout, steering, or harness policy) uses one
contract:

| Execution family                                                                     | How it promotes to `TaskTable`                                                                                                                                                                                                           | What changes in `WorkPhase` v20                                                                                                                                |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Promotable inline tools** (e.g. `bash`, future `defineTool` with handoff)          | Receives a yield/promote signal (distinct from hard cancellation `abortSignal`) and returns a `TaskPromotion` handoff (`workflowId`, `handoff`, `preview`, `onCancel`).                                                                  | `Work` settles once with handoff receipt; `dispatchCalls` registers the promoted `TaskRecord` in `TaskTable`.                                                  |
| **Foreground workflow tools** (`defineWorkflowTool({ execute })`)                    | Already runs in an independent durable Workflow run (`BlockingWorkflowToolRun` in `eve.work.calls`). Promotion transfers `{ runId, hookToken }` from `eve.work.calls` to `eve.work.tasks` instead of calling `interruptWorkflowToolRun`. | `Work` settles once with handoff receipt; subsequent `WorkflowToolRunMessage` events route through the existing task-result path.                              |
| **Durable continuations / Code Mode** (`workflow({ mode: "execute", tools: true })`) | `ContinuationDriver` declares optional `promote` capability, handing off its serialized `CodeModeCursor` (replay ledger, counts, unfinished calls, VM continuation) to a background task runner.                                         | `Work` settles once (`running_driver` → `settled` receipt); `TaskTable` holds a real running task, keeping `WorkPhase` and `TaskTable` strictly one home each. |

Tools opt out of promotability when backgrounding makes no sense (for example, `sleep` and
`ask_question` exist only to pause the turn, so `canBackground` is `false` and steering cancels
them as today). Authoring APIs for `defineWorkflowTool({ execute })` can default to promotable
(since every `execute` body is already an independent durable Workflow run) with an optional
`promotable?: boolean` opt-out when a tool relies on blocking the turn.

#### Externally observable semantics of promotion

Regardless of which trigger promoted a call (timeout, steering, or harness policy), the model and
event stream see one consistent contract:

| Situation                                                            | Behavior                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No promotion trigger fires                                           | Runs in the foreground and returns its normal tool output directly. Zero extra model turn, no task receipt, no `[Tasks]` noise.                                                                                                                            |
| Promotion fires while running                                        | Foreground call settles with a concise handoff receipt (`Moved to background task <taskId>…`). A working `TaskRecord` enters `TaskTable`, and the next model step runs immediately with the triggering input (such as the steering message) and `[Tasks]`. |
| Model keeps waiting or posts an interim reply                        | Model calls `eve__task_wait` or finishes an interim step; `decideAfterModel` holds the turn automatically while `workingTaskIds` is non-empty. Work finishes with zero lost progress and delivers a `task.result` message.                                 |
| Model changes course                                                 | Model calls `eve__task_cancel({ taskId })`. eve cancels the background run and its owned descendants, reports cancellation, and the model starts the new plan.                                                                                             |
| Turn is cancelled or cleared (`session.cancel()`, `session.clear()`) | Cancels every promoted task alongside ordinary working tasks.                                                                                                                                                                                              |
| `TaskTable` is at `MAX_WORKING_TASKS` (32) or tool is not promotable | Promotion does not happen; the steering policy's deterministic fallback applies (`"keep"` or `"cancel"`), never dropping the steering message or orphaning a run.                                                                                          |

#### Code Mode promotion and `WorkPhase` v20's "one fact, one home" rule

In `WorkPhase` v20, `batch.work[callId].phase` (`running_driver`) owns live continuation state and
`TaskTable` (`eve.work.tasks` inside `RunningWork`, Rule 46) owns independent background runs.
That invariant draws a sharp line for Code Mode (`workflow({ mode: "execute", tools: true })`):

- **Clean target (true background runner promotion — same shape as `bash`):** `promote()` packages
  the durable `CodeModeCursor` and replay ledger into a serializable handoff payload for a real
  background task runner, settles `batch.work[callId]` once with the handoff receipt, and registers
  a real `TaskRun` in `TaskTable`. `driveKernel` keeps a single home for continuations (`batch.work`)
  and a single home for background tasks (`TaskTable`). Inner approvals and sign-ins flow through
  the existing relayed task-interaction path (`interaction.opened` with task attribution).
- **Why not park a paused `CodeModeCursor` inside `TaskTable`?** Storing a non-running
  continuation inside `TaskTable` so the parent turn loop can resume it later creates a second home
  for `ContinuationDriver` state outside `batch.work`, breaking Rule 46's separation between
  `RunningWork.tasks` and `Batch.work`. If a lighter suspended-continuation stepping stone is
  explored first, it should stay inside `WorkPhase` with an explicit kernel transition rather than
  masquerading as a `TaskTable` entry.

### 2. Steering policy as a composable `defineHarness` stage

Because `defineHarness` owns eve's operational defaults (recovery, compaction, continuation, tool
scheduling, length-call admission), steering policy belongs there rather than as scattered per-tool
flags. Tools declare _capability_ (`canBackground`); the harness decides _policy_:

```ts
/** Policy decision for one running foreground call when a steering delivery arrives. */
export type SteerWorkDecision =
  | "keep"
  | "cancel"
  | "background"
  | { readonly action: "background"; readonly fallback: "keep" | "cancel" };

export interface HarnessSteerWorkContext extends HarnessObserverContext {
  readonly callId: string;
  readonly toolName: string;
  readonly kind: "inline" | "workflow" | "driver";
  /** Whether this tool or driver can promote to a background task. */
  readonly canBackground: boolean;
  /** How long the call has been running, when known. */
  readonly elapsedMs?: number;
  /** Verified sender of the incoming steering delivery. */
  readonly incomingAuth: SessionAuthContext | null;
  /** True when the steering delivery is from a principal other than the active turn's caller. */
  readonly isCrossPrincipal: boolean;
}
```

```ts title="agent/harness.ts (conceptual)"
import { defineHarness } from "eve/experimental/harness";

export default defineHarness({
  steerWork(ctx, below) {
    if (ctx.canBackground) {
      return { action: "background", fallback: ctx.kind === "inline" ? "keep" : "cancel" };
    }
    return below();
  },
});
```

Key properties of placing steering policy on `defineHarness`:

- **Zero breaking changes:** `defaultSteeringHarness` in `defaultCoreHarness` returns today's exact
  defaults (`"cancel"` for `execute` workflow tools and Code Mode continuations, `"keep"` for inline
  tools). Existing agents see no change unless they wrap or replace it.
- **One policy across all tools and extensions:** an agent does not have to fork or reconfigure
  every mounted extension's tools to prefer backgrounding on steer, yet can still special-case
  individual tools (such as keeping short read calls or cancelling `sleep`).
- **Strictly above the safety floor:** the harness chooses only between valid execution transitions
  (`keep`, `cancel`, `background`). Principal admission (`isSteeringDelivery`), `steeredBy`
  tainting, caller identity hold, `steered()` approvals, and `WorkPhase` one-way settlement remain
  in the sealed safety floor and cannot be bypassed by `{ replace }` or `false`.
- **Unifies non-steering promotion triggers too:** the same foreground-to-background capability
  supports `bash`'s existing timeout yield and leaves room for future time-based promotion policies
  without inventing another mechanism.

### 3. Pre-steer authority invariant on promoted work

Promoting work to background on steer must preserve the security guarantee from
[multiplayer steering](./principal-policy.md): another person's words must never spend the caller's
access without caller consent, while work the caller's turn already chose should not break when
detached.

| Action                                                                             | Authority when `steeredBy` is set                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `execute` workflow run or promoted `bash` job started **before** steering          | Keeps its dispatch-time authority snapshot when promoted to background. The model chose the call and inputs before reading the other person's message.                                                                                                                   |
| Inner workflow/agent calls inside Code Mode already dispatched **before** steering | Keep their dispatch-time authority snapshot.                                                                                                                                                                                                                             |
| Any **new** tool call, subagent call, or program emitted **after** steering        | Runs under live `session.auth.steeredBy`: subject to Caller Identity Hold and `steered()` approvals.                                                                                                                                                                     |
| Unstarted inner calls inside a promoted pre-steer Code Mode program                | See Open Question 3 (strict option: apply current `steeredBy` to unstarted inner calls; pre-steer-code option: keep dispatch-time authority because the JS source predates the steering message, while still enforcing caller-only approval on any newly opened prompt). |

Because `steeredBy` clears only when the original caller sends a message or accepts a caller-only
approval, letting a promoted task continue or finish does **not** clear `steeredBy` on the parent
turn.

### 4. Read-only active-turn inspection for channels

Today, `BoundChannelSessionOperations.resolveSession()` (and
`SlackInboundMessageContext.isSubscribed()`) can tell a channel hook whether a session exists, but
not whether a turn is running, paused, or who its caller is. As a result, a Slack `onMessage` hook
must fetch thread history from Slack's API and run an LLM classifier even when the active turn's
own caller sends an unmentioned follow-up.

Add a narrow, read-only turn snapshot on `Session` (and a convenience helper on
`BoundChannelSessionOperations`):

```ts
export interface ActiveTurnTaskSummary {
  readonly id: string;
  readonly tool: string;
  readonly label?: string;
}

export interface ActiveTurnSnapshot {
  readonly status: "idle" | "running" | "paused";
  readonly turnId?: string;
  /** Verified principal of the running or paused turn, when one is active. */
  readonly caller?: SessionAuthContext | null;
  /** Whether another person's retained message has already joined this turn. */
  readonly steered?: boolean;
  /** Open human or task waits on the active turn, if any. */
  readonly waitingOn?: readonly ("approval" | "question" | "sign_in" | "tasks")[];
  /** Public summaries of currently working tasks (never tool inputs or private outputs). */
  readonly workingTasks?: readonly ActiveTurnTaskSummary[];
}
```

```ts title="agent/channels/slack.ts (conceptual)"
async onMessage(ctx, message) {
  const author = await admitLinkedUser(ctx, message);
  if (!author) return null;

  const active = await ctx.activeTurn();

  // The active turn's own caller steers immediately: no thread read, no classifier, no taint.
  if (active && active.status !== "idle" && samePrincipal(active.caller, author)) {
    return { auth: author, status: "deferred", turnPolicy: { mode: "steer", principal: "retain" } };
  }

  // Other people's unmentioned replies screen with accurate active-turn awareness.
  ...
}
```

Boundaries on `ActiveTurnSnapshot`:

- **Server-side only.** Never exposed to unauthenticated routes or browser clients without the
  host's own authorization checks.
- **Public metadata only.** Carries status, principal identity, wait kinds, and presentation-safe
  task labels—never tool arguments, model messages, or private tool outputs.
- **Advisory, not an authorization check.** The kernel's own admission (`isSteeringDelivery`) and
  `steeredBy` transitions remain the sole authority if the turn settles or switches caller between
  inspection and delivery.

### 5. Untainted pre-join triage before arming `steeredBy`

Even with foreground promotion and `ActiveTurnSnapshot`, channels that follow unmentioned replies in
shared threads face one remaining question: how should another person's ambiguous unmentioned
message be handled without letting pure side-chat taint `steeredBy`?

Two clean options fit this architecture:

- **Option A — Channel-owned triage (powered by `ActiveTurnSnapshot`).**
  Channel hooks screen other people's unmentioned messages in `onMessage` (for example via `eve/ai`
  `decide()`), now informed by `ctx.activeTurn()`. Admitted messages enter with
  `{ mode: "steer", principal: "retain" }`, and the `steerWork` harness policy promotes running
  foreground work instead of aborting it. Zero new kernel concepts, channels control their own
  latency budget, and ignored chatter never touches the session.
- **Option B — Isolated credential-free steering triage (`SteeringTriageDecision`).**
  An optional triage hook runs _before_ committing a non-caller's ambient steering delivery to turn
  history or arming `steeredBy`, returning one of three outcomes:

  ```ts
  export type SteeringTriageDecision =
    /** Pure side-chat: leave the active turn, history, and steeredBy untouched. */
    | { readonly action: "ignore" }
    /** Post a shared-access interim note via the channel without mutating history or arming steeredBy. */
    | { readonly action: "reply"; readonly text: string }
    /** Commit to the turn: append to history, arm steeredBy, and run steerWork policy. */
    | { readonly action: "steer" };
  ```

  **Mandatory privacy invariant for Option B:** An untainted triage callback must see **only
  conversation-public state** (the incoming message, public channel context, and presentation-safe
  `ActiveTurnSnapshot` task labels)—**never** the caller's full turn history or unshared private
  tool outputs, and never caller credentials. Otherwise a prompt-injected message from Bob could
  use `{ action: "reply", text }` to leak Alice's unshared tool output into a shared thread without
  ever arming `steeredBy` or `steered()`. Any reply that needs the turn's private state must return
  `{ action: "steer" }`.

Option A is immediately composable once Sections 1–4 land; Option B layers cleanly on top if
multiple channels need shared-access status notes without tainting active turns.

### 6. Supporting steering ergonomics

Three narrow behavioral fixes round out the steering and interim-reply loop:

1. **Per-step `GenerationSteering`.** Scope `outputStarted` to the active model run—or mark turn
   output started only once a visible `reply`-phase text part streams, not on earlier steps'
   pre-tool narration—so steering interrupts pending generation on steps 1..N just as reliably as on
   step 0.
2. **Cross-principal steered-turn guard on `no_reply`.**
   Note that `decideAfterModel` (`packages/eve/src/kernel/after-model.ts`) **already** returns
   `hold_tasks` whenever `workingTaskIds` is non-empty, even when `endsTurn` is `true`—so any
   foreground work promoted into `TaskTable` is automatically protected against premature `no_reply`
   settlement. Legitimate addressed turns also rely on `no_reply` when _"an action you already took
   is the whole answer"_ (`packages/eve/src/tools/provided/no-reply.ts`), so `no_reply` must not be
   blocked on addressed turns generally (nor keyed on Slack's channel-specific `status: "deferred"`).

   The only remaining hazard is a turn with **no working tasks** where `session.auth.steeredBy` is
   non-empty (another person's message joined since the caller last spoke) and the model calls
   `no_reply` thinking it is dismissing that side-chat rather than ending the caller's turn. Any
   opt-in or default guard should key strictly on that hazard (`steeredBy` non-empty and
   `workingTaskIds.length === 0`) and document the behavior change on `no_reply` explicitly.

3. **Avoid duplicate `<slack_thread_context>` on steered deliveries.** In `slackChannel`, when
   `threadContext: { since: "last-agent-reply" }` is active and a follow-up steers a session that
   already received earlier messages in the current burst, narrow the thread context past the
   newest `message.ts` already delivered to the session.

## Architectural seams

Every piece builds on existing eve boundaries—keeping `src/kernel/` pure and synchronous (AST Rules
70–71), preserving `@eve/core` sealing, honoring Rule 46 (`RunningWork` / one fact, one home), and
staying host-agnostic across Workflow, Local, and Fenced actors.

### 1. Pure kernel decisions (`packages/eve/src/kernel/`)

- **`work-phase.ts`:** **No new `WorkPhase` kind required.** Promoting a foreground call takes the
  existing one-way `settle` transition (`reduceWorkPhase(phase, { type: "settle", result })`) with
  an immutable handoff receipt. Once settled, a late result, retry, or click cannot double-settle
  the batch entry.
- **`continuation.ts`:** Separate capability from policy on `ContinuationSummary` (or widen
  `ContinuationSteerPolicy` to `"cancel" | "keep" | "background"` resolved by the harness layer
  before `decideNext`). Add `{ action: "promote", continuation }` (or `"background"`) to
  `ContinuationStepDecision`.
- **`decide.ts` and `wait.ts`:** Add one pure `NextEffect` (`promote_continuation`) handled in
  `driveKernel`'s straight-line loop right beside `cancel_continuation`, and allow `"background"`
  entries to wake `sessionWait()` on incoming turn input (still respecting budget holds and open
  person prompts). Keep all I/O and harness calls outside `src/kernel/`.

### 2. Unified task promotion and continuation drivers (`packages/eve/src/execution/`)

- **`tools/task-handoff.ts` and `core/background-tasks.ts`:** `promoteToTask` / `PromotedTaskCall`
  and `dispatchCalls` already commit promoted tasks into `TaskTable` (`eve.work.tasks`) with
  clearances, previews, and `onCancel` cleanup. Reusing this exact pipeline for steering-triggered
  promotion keeps one task ledger across timeout yields, steering detachments, and native tasks.
- **`sandbox/runtime/bash.ts` and `tool-port/call-executor.ts`:** Plumb a read-only promotion
  signal (fired when `steerWork` resolves `"background"` on an inline promotable call, distinct
  from hard cancellation `abortSignal`) into `ToolExecuteOptions` alongside `allowTaskPromotion`.
  `bash` races that signal against command exit and returns its existing `promoteToTask(...)`
  handoff immediately on steer.
- **`session/turn.ts` (`CallWait`) and `core/workflow-tool-runs.ts`:** `BlockingWorkflowToolRun`
  (`eve.work.calls`) already records `{ callId, toolName, origin, address: { runId, hookToken } }`.
  When `steerWork` resolves `"background"`, instead of calling `interruptWorkflowToolRun`, move
  `run.address` from `eve.work.calls` into a `TaskRecord` in `eve.work.tasks` (`TaskTable`), settle
  the foreground `callId` with the handoff receipt, and let subsequent `WorkflowToolRunMessage`
  outcomes and relayed prompts flow through the existing task path.
- **`core/continuation-driver.ts`, `code-mode/harness.ts`, and `durable/index.ts`:** Add an
  optional `promote?(runtime, store, callId)` method on `ContinuationDriver` alongside `resume` and
  `cancel`. For Code Mode, `promote` packages `CodeModeCursor` (replay ledger, counts, unfinished
  calls, VM continuation) as a serializable `TaskPromotion` handoff to a background task runner so
  `batch.work` settles cleanly and `TaskTable` owns the live run.

### 3. Harness policy seam (`packages/eve/src/shared/harness-definition.ts` and `definitions/harness/`)

- Add `steerWork` to `HARNESS_STAGE` / `HarnessDefinition` following the exact `(ctx, below)`
  composition model of existing stages (with read-only state access, like `scheduleToolCalls`), and
  register `defaultSteeringHarness` in `defaultCoreHarness` (`execution/core/default-harness.ts`).
- Because harness stacks already compose identically in `@eve/core` (Fenced/Local) and Workflow
  hosts, steering policy stays completely host-agnostic.

### 4. Generation steering (`packages/eve/src/harness/` and `execution/core/kernel-host.ts`)

- Decouple turn-wide `projection.outputStarted` from per-step `GenerationSteering` interruption (or
  record `outputStarted` only when `reply`-phase output begins, not on earlier steps' pre-tool
  narration), so steps 1..N interrupt on steering before answer text or `call.input` streams.

### 5. Principal authority snapshot (`packages/eve/src/kernel/principal.ts` and dispatch seams)

- `execution/coordination-dispatch-shared.ts` and `core/background-tasks.ts` already snapshot
  `steeredBy` at dispatch time for workflow runs and local subagents. Preserving that dispatch-time
  snapshot when promoting a running call—never overwriting it with the `steeredBy` added by the
  steering delivery that triggered promotion—keeps pre-steer work intact while every post-steer
  model step reads live `ctx.session.auth.steeredBy`.

### 6. Channel turn inspection and Slack delivery (`packages/eve/src/channel/` and `channels/slack/`)

- **`channel/session.ts`, `channel/channel-operations.ts`, and host runtimes (`hosts/workflow/`,
  `hosts/fenced/`, `hosts/local/`):** Expose `getTurnState()` / `ctx.activeTurn()` behind a narrow
  host port. On Fenced/Local actors, `SessionRecord` already holds active turn, caller, and working
  tasks in one read; on Vercel Workflow, this can project from durable session metadata or stream
  tail state without waking or mutating the running workflow.
- **`channels/slack/dispatch.ts` and `channels/slack/slackChannel.ts`:** Track the newest delivered
  `message.ts` in `SlackChannelState` so `deliverSlackMessage` narrows
  `threadContext: { since: "last-agent-reply" }` past messages already delivered in the active
  turn.

## Invariants and failure modes

| Invariant                                     | Guarantee                                                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Turn principal never changes                  | `session.auth.current` stays the original caller across steering, promotion, and task completion.                                                                                                      |
| One home per fact (`WorkPhase` v20 + Rule 46) | Foreground `Work` settles once with an immutable handoff receipt; live background runs live solely in `TaskTable` (`eve.work.tasks`).                                                                  |
| No retroactive privilege escalation           | A promoted pre-steer call runs only what was dispatched before steering; every new call emitted after another person's message runs under `steeredBy`.                                                 |
| No private-state leakage in untainted triage  | Any triage pass before `steeredBy` is armed sees only conversation-public metadata and holds no caller credentials.                                                                                    |
| Open person waits keep precedence             | While an approval, question, or sign-in is open, another person's `"retain"` message still queues (`!paused && joinsAnotherTurn` in `kernel/admission.ts`); caller steering supersedes as today.       |
| Turn-end hold works automatically             | Promoted tasks live in `TaskTable`, so `decideAfterModel` returns `hold_tasks` while they work—even if the model calls `no_reply`—and `session.cancel()` / `clear()` tears them down cleanly.          |
| Intent before effect on crash/replay          | Promoting a call commits the `TaskTable` registration and handoff settlement atomically with replayable state so a worker crash never orphans a live run or double-executes completed Code Mode steps. |
| Repeated steering is idempotent               | Additional steering deliveries arriving after promotion do not duplicate task records or cancel the task; `SessionInputQueue.takeSteering` coalesces consecutive deliveries per sender.                |

## Open questions

1. **Background runner design for promoted Code Mode:** Promoting `workflow({ mode: "execute", tools: true })`
   into a real background `TaskRun` keeps `WorkPhase` and `TaskTable` strictly one home each, but
   requires a background runner that can evaluate the step catalog and relay inner approvals/sign-ins
   (similar to child subagents). Is that runner worth building first, or should `execute` workflow
   tools and `bash` ship foreground-to-background promotion first while Code Mode follows?
2. **Default `defaultSteeringHarness` policy:** Should `defaultSteeringHarness` preserve today's
   `"cancel"` / `"keep"` defaults initially and let agents opt in via `defineHarness`, or flip
   promotable tools to `"background"` by default once e2e evals validate model wait/cancel behavior?
3. **Unstarted inner calls in a promoted pre-steer Code Mode program:** Because the JS source was
   written before another person's steering message arrived, should unstarted inner calls inside
   that promoted program keep their dispatch-time authority snapshot (still enforcing caller-only
   approval on any newly opened prompt), or inherit live `steeredBy`?
4. **Where untainted triage should live:** Should eve stop at `ActiveTurnSnapshot` + foreground
   promotion + `steerWork` so channels own screening in `onMessage` (Option A), or add a
   first-class credential-free triage stage returning `{ ignore | reply | steer }` (Option B)?
5. **Scoped `no_reply` guard when `steeredBy` is set and no tasks are working:** Is refusing
   `no_reply` (with a retryable tool error) when `steeredBy` is non-empty and `workingTaskIds` is
   empty the right default behavior, or should it live as an opt-in harness policy on `next`?
6. **`ActiveTurnSnapshot` freshness on Vercel Workflow:** What is the cheapest host-side read for
   `ctx.activeTurn()` on Workflow deployments that stays fresh enough for sub-second follow-ups
   without adding webhook latency or rate-limit pressure?

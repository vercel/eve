---
issue: TBD
status: proposed
last_updated: "2026-12-20"
---

# Non-destructive steering and untainted triage

## Problem

In a shared conversation such as a Slack thread, people send follow-up messages while an agent is
mid-turn: correcting a constraint, asking for a quick status check, adding context, or chatting with
a teammate. Today, two unrelated limitations in eve make "always steer, retain the current
principal, and let the agent interim-reply or change course" brittle:

1. **Foreground steering is binary (`keep` vs `cancel`).**
   `ContinuationSteerPolicy` supports only `"keep"` and `"cancel"`. Inline tools (`bash` before its
   yield timeout, `web_search`, connection calls) block blindly until they finish, so the model
   cannot acknowledge a follow-up or pivot while they run. Foreground workflow tools (`execute`
   entry points) and Code Mode (`workflow({ mode: "execute", tools: true })`) do the opposite:
   steering aborts the running call before the model has even read the new message, discarding
   in-progress work and in-memory JS state even when the message turns out to be a minor check-in
   or unrelated side-chat.

   Meanwhile, eve's background task model (`agent`, `task` / `serve` workflow tools, and
   timeout-promoted `bash`) already delivers the right interaction: steering wakes the model
   immediately, running work stays alive under a `taskId`, and the model decides whether to keep
   waiting (`eve__task_wait`), send an interim update, redirect, or cancel (`eve__task_cancel`).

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
   and risk premature turn termination if the model invokes `no_reply`. Filtering replies rigidly
   before admission causes the opposite failure: real follow-ups drop on timeouts or stale thread
   reads, or fall back to `principal: "match"` and stall behind the active turn.

Four smaller runtime gaps compound the same loop:

- **Turn-sticky `GenerationSteering`:** `kernel-host.ts` seeds `outputStarted` from turn-wide
  `projection.outputStarted === turnId`, so once step 0 emits any text (even pre-tool narration),
  steering cannot interrupt later model steps mid-stream.
- **Unguarded `no_reply`:** `no_reply` carries an unconditional `endsTurn: true`, so invoking it
  in response to an irrelevant steered message can end an active caller's unfinished turn.
- **Opaque session state in channel hooks:** `resolveSession()` returns a command handle (`Session`)
  with no lightweight way to read whether a turn is active or who its caller is.
- **Duplicate thread context on steered Slack deliveries:** with
  `threadContext: { since: "last-agent-reply" }`, rapid follow-ups sent before the agent replies
  re-prepend earlier messages already delivered to the turn.

## Mental model: two orthogonal axes

Making steering robust requires separating **execution lifecycle** from **trust taint**:

```mermaid
flowchart LR
  M[Inbound message during active turn] --> T{Same caller or<br/>untainted triage?}
  T -- "ignore (side-chat)" --> U[No interruption<br/>No steeredBy taint]
  T -- "shared status reply" --> R[Channel interim note<br/>No history mutation / no taint]
  T -- "same caller" --> D[Steer immediately<br/>No steeredBy taint]
  T -- "other person, relevant" --> S[Steer with retain<br/>Arm steeredBy for new calls]
  D --> BG[Foreground work detaches<br/>to background task handle]
  S --> BG
  BG --> MODEL[Model wakes with message + Tasks:<br/>wait / interim-reply / cancel & pivot]
```

- **Axis 1 — Non-destructive execution (`onSteer: "background"`).** Steering should not guess
  whether running foreground work is obsolete. Moving in-flight work to a background task handle on
  steer keeps the fast foreground path when nobody interrupts, wakes the model immediately when
  someone does, and puts the cancel-vs-continue decision where the understanding actually lives:
  with the model.
- **Axis 2 — Untainted triage before history mutation.** Same-caller follow-ups never taint
  `steeredBy` and should bypass external screening completely. Other people's unmentioned messages
  should be triaged outside the main turn's prompt (reading only conversation-public state) so
  irrelevant side-chat never interrupts work or arms `steeredBy`, while genuinely relevant input
  joins under `principal: "retain"` with full `steeredBy` protection for any _new_ caller-scoped
  action.

## Proposed authoring API

Every surface below is additive and preserves existing defaults for agents that do not opt in.

### 1. `onSteer: "background"` for foreground tools and Code Mode

Extend tool steering policies with `"background"` alongside `"cancel"` and `"keep"`:

```ts
/** What happens to a running foreground call when a steering message arrives. */
export type ToolSteerPolicy = "cancel" | "keep" | "background";
```

Authors opt in where foreground work is declared:

```ts title="agent/tools/workflow.ts"
import { workflow } from "eve/tools/workflow";

export default workflow({
  mode: "execute",
  tools: true,
  onSteer: "background",
});
```

```ts title="agent/tools/run_migration_check.ts"
import { defineWorkflowTool } from "eve/tools";

export default defineWorkflowTool({
  description: "Run dry-run migration checks across staging databases.",
  inputSchema,
  onSteer: "background",
  async execute(input, ctx) {
    "use workflow";
    return await runChecks(input, ctx.abortSignal);
  },
});
```

Built-in promotable inline tools—starting with `bash`, which already promotes to a durable
background job via `promoteToTask` after `BASH_YIELD_SECONDS`—can honor `onSteer: "background"`
(or an opt-in option on sandbox/bash configuration) by triggering the exact same promotion handoff
early when a steering message arrives instead of waiting out the yield timer.

#### Externally observable semantics

All three tool families share one contract from the model's and stream's perspective:

| Situation                                                            | Behavior                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No steering message arrives                                          | Runs in the foreground and returns its normal tool output directly. Zero extra model turn, no task receipt, no `[Tasks]` noise.                                                                                                                                                                           |
| Steering message arrives while running                               | Work is detached into a working task in the session's task table with a `taskId`. The foreground tool call settles with a concise handoff receipt (`Moved to background task <taskId> because a new message arrived.`), and the next model step runs immediately with the steering message and `[Tasks]`. |
| Model ignores side-chat or posts an interim update and waits         | Model calls `eve__task_wait` (or finishes its interim step, which holds on working tasks). The backgrounded work completes with zero lost progress and delivers a normal `task.result` message.                                                                                                           |
| Model decides to change course                                       | Model calls `eve__task_cancel({ taskId })`. eve aborts the detached run (or cancels the suspended continuation and its owned descendants), reports cancellation, and the model starts the new plan.                                                                                                       |
| Turn is cancelled or cleared (`session.cancel()`, `session.clear()`) | Cancels every detached task and continuation, identical to ordinary working tasks.                                                                                                                                                                                                                        |
| Session is already at `MAX_WORKING_TASKS` (32)                       | Does not drop the steering message or orphan the run; falls back deterministically (`"keep"` for inline promotable tools, `"cancel"` for workflow/code-mode calls) and notes why in the tool output.                                                                                                      |

#### Code Mode detachment semantics (`workflow({ mode: "execute", tools: true })`)

Unlike an authored `defineWorkflowTool({ execute })` call—which already executes in its own
independent Workflow run—a Code Mode program executes as a durable continuation inside the
session's step loop, sharing the session's step catalog, replay ledger, and approvals
([native code mode](./native-code-mode.md)).

Two internal execution models satisfy the exact same external `taskId` + `eve__task_wait` +
`eve__task_cancel` contract:

- **Model A — Suspended resumable continuation (preferred starting point):** When steered, eve
  checkpoints the program's `CodeModeCursor` and replay ledger without cancelling it, keeps any
  already-dispatched inner workflow/agent calls alive, and surfaces the paused continuation in the
  task table under a `taskId`. If the model calls `eve__task_cancel`, eve cancels the continuation
  and its owned child batches. If the model posts an interim reply and calls `eve__task_wait` (or
  lets the turn hold on tasks), eve resumes the continuation from the exact checkpoint with
  in-memory JS state intact and zero repeated calls.
- **Model B — True concurrent background program:** Promotes the Code Mode program into an
  independent background runner that keeps advancing new JS rounds and inner tool calls while the
  main model runs its steering step. This minimizes wall-clock latency when the model takes
  multiple steps to answer a side-question, at the cost of concurrent step-catalog evaluation and
  relayed inner approvals/sign-ins.

Exposing `onSteer: "background"` behind the uniform task contract lets eve ship Model A first and
evolve toward Model B without changing authored agent code or model-facing tool semantics.

### 2. Pre-steer authority invariant on detached work

Detaching work on steer must preserve the security guarantee from
[multiplayer steering](./principal-policy.md): another person's words must never spend the caller's
access without caller consent, while work the caller's turn already chose should not break when
moved to the background.

| Action                                                                             | Authority when `steeredBy` is set                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execute` workflow run or promoted `bash` job started **before** steering          | Keeps its pre-steer authority snapshot when moved to background. The model chose the call and inputs before reading the other person's message.                                                                                                                         |
| Inner workflow/agent calls inside Code Mode already dispatched **before** steering | Keep their pre-steer authority snapshot.                                                                                                                                                                                                                                |
| Any **new** tool call, subagent call, or program emitted **after** steering        | Runs under `session.auth.steeredBy`: subject to Caller Identity Hold and `steered()` approvals.                                                                                                                                                                         |
| Unstarted inner calls inside a resumed pre-steer Code Mode program                 | See Open Question 4 (strict option: apply current `steeredBy` to unstarted inner calls; deterministic-code option: preserve pre-steer authority because the JS source predates the steering message, while still gating any newly opened human approval on the caller). |

Because `steeredBy` is cleared only when the original caller sends a message or accepts a
caller-only approval, resuming a detached task does **not** clear `steeredBy` on the parent turn.

### 3. Read-only active-turn inspection for channels

Today, `BoundChannelSessionOperations.resolveSession()` (and `SlackInboundMessageContext.isSubscribed()`)
can tell a channel hook whether a session exists, but not whether a turn is running, paused, or
who its caller is. As a result, a Slack `onMessage` hook has to read thread history from Slack's
API and run an LLM classifier even when the active turn's own caller sends a follow-up.

Add a narrow, read-only turn snapshot on `Session` (and convenience helper on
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

  // The active turn's own caller always steers immediately: no thread read, no classifier, no taint.
  if (active && active.status !== "idle" && samePrincipal(active.caller, author)) {
    return { auth: author, status: "deferred", turnPolicy: { mode: "steer", principal: "retain" } };
  }

  // Other people's unmentioned replies use accurate active-turn awareness for screening.
  ...
}
```

Key boundaries on `ActiveTurnSnapshot`:

- **Server-side only.** Never exposed to unauthenticated routes or browser clients without the
  host's own authorization checks.
- **Public metadata only.** Carries status, principal identity, wait kinds, and presentation-safe
  task labels—never tool arguments, model messages, or private tool outputs.
- **Advisory, not an authorization check.** The kernel's own admission (`isSteeringDelivery`) and
  `steeredBy` transitions remain the sole source of truth if the turn settles or switches caller
  between inspection and delivery.

### 4. Untainted pre-join triage (`peek`) before arming `steeredBy`

Even with `onSteer: "background"` and `ActiveTurnSnapshot`, channels that listen to unmentioned
messages in multiplayer threads face one remaining question: how should eve handle another person's
ambiguous unmentioned message without letting pure side-chat taint `steeredBy`?

There are two clean designs to consider:

#### Option A — Keep triage in channel hooks (powered by `ActiveTurnSnapshot`)

Channel authors screen other people's unmentioned messages in `onMessage` (for example with
`eve/ai` `decide()`), now informed by `ctx.activeTurn()`. Messages that pass enter the session with
`{ mode: "steer", principal: "retain" }` and trigger `onSteer: "background"` instead of destroying
in-flight work.

- **Pros:** Zero new kernel or harness concepts; channels control their own latency deadlines,
  caching, and fallback policy; zero untrusted text reaches the session on ignored chatter.
- **Cons:** The screener cannot send an agent-aware interim note without either hand-rolling a
  second model call or joining the main turn (which arms `steeredBy`).

#### Option B — First-class isolated steering triage (`defineHarness` `triage` / channel `steer` hook)

Allow an agent or channel to attach an isolated, credential-free triage decision for retained
steering deliveries from non-callers (especially `status: "deferred"` deliveries) that runs
_before_ the delivery is committed to turn history or `steeredBy` is set:

```ts
export type SteeringTriageDecision =
  /** Pure side-chat: leave the active turn, its history, and steeredBy untouched. */
  | { readonly action: "ignore" }
  /** Post a shared-access interim note via the channel without mutating history or arming steeredBy. */
  | { readonly action: "reply"; readonly text: string }
  /** Join the active turn: append to history, arm steeredBy, and trigger onSteer policies. */
  | { readonly action: "steer" };
```

**Mandatory privacy invariant for Option B:** An untainted triage callback must receive **only
conversation-public state** (the incoming message, public channel context, and presentation-safe
`ActiveTurnSnapshot` task labels)—**never** the caller's full turn history or unshared private tool
results, and never the caller's credentials. If triage could read private tool output from Alice's
turn and return `{ action: "reply", text }`, a prompt-injected message from Bob could exfiltrate
Alice's unshared data into a shared Slack thread without ever triggering `steeredBy` or
`steered()`. Any reply that depends on the turn's private state must return `{ action: "steer" }`
so the main turn's `steeredBy` + `steered()` controls govern it.

Option A is immediately composable once Sections 1–3 land; Option B layers cleanly on top if
multiple channels need shared-access status replies without tainting active turns.

### 5. Supporting steering ergonomics

Three narrow behavioral fixes complete the "always steer, interim-reply, and pivot" workflow:

1. **Per-step `GenerationSteering`.** Scope `outputStarted` to the current model attempt—or mark a
   turn's output started only once a visible `reply`-phase text part streams, not on earlier steps'
   pre-tool narration—so steering interrupts pending generation on steps 1..N just as reliably as on
   step 0.
2. **Active-turn guard on `no_reply`.** `no_reply` is meant to stay silent on an ambient turn where
   nothing needs to be said—not to discard an active caller's unfinished request when unrelated
   side-chat steers mid-turn. When a turn opened from a non-deferred (addressed) message or still
   holds working tasks, `no_reply` should refuse to settle the turn (returning an actionable tool
   result telling the model to ignore the side-chat and continue the active request) rather than
   silently terminating the turn.
3. **Avoid duplicate `<slack_thread_context>` on steered deliveries.** In `slackChannel`, when
   `threadContext: { since: "last-agent-reply" }` is active and a follow-up steers a session that
   already received earlier messages in the current burst, only include messages newer than the
   last message delivered to the session (or omit thread context on steered deliveries whose
   predecessors were already delivered).

## Architectural seams

The design maps onto existing eve boundaries with no shadow state, no I/O in `src/kernel/`, and no
new host-specific coupling in `@eve/core`.

### 1. Pure kernel decisions (`packages/eve/src/kernel/`)

- **`continuation.ts`:** Widen `ContinuationSteerPolicy` from `"cancel" | "keep"` to
  `"cancel" | "keep" | "background"`. Extend `ContinuationStepDecision` with
  `{ action: "background", continuation }` so `nextContinuationForStep()` prioritizes `"cancel"`
  and `"background"` continuations when `steered` is true.
- **`decide.ts`:** Add a pure `NextEffect` variant (`background_continuation`) alongside
  `cancel_continuation` and `resume_continuation`. `driveKernel` handles it in the same
  straight-line loop as `cancel_continuation`, keeping `src/kernel/` synchronous and I/O-free.
- **`wait.ts`:** Update `sessionWait()`'s `steers` predicate from
  `due.every((entry) => entry.onSteer === "cancel")` to allow `"background"` entries to wake a
  parked wait on incoming turn input (still respecting budget holds and open person prompts).
- **`after-model.ts`:** If `no_reply` is guarded at kernel level rather than solely via its
  `endsTurn` predicate, `AfterModelDecisionInput` already owns `workingTaskIds` and `endsTurn`—one
  place to keep turn-ending rules consistent ("one fact, one home").

### 2. Unified task promotion and continuation drivers (`packages/eve/src/execution/`)

- **`core/continuation-driver.ts`:** Add an optional
  `background?(runtime, store, callId): Promise<void>` (or `detach`) hook to `ContinuationDriver`
  alongside `resume` and `cancel`.
- **`core/background-tasks.ts` and `tasks/table-core.ts`:** Reuse the single `TaskTable` and
  `PromotedTaskCall` path rather than creating a parallel registry for backgrounded continuations.
  Detached calls appear in `snapshotTasks()`, `eve__task_wait`, `eve__task_cancel`, Slack task
  cards, and stream events (`call.settled` + `task.started` / `task.ended`) identically to native
  tasks.
- **`session/turn.ts` (`CallWait`) and `core/workflow-tool-runs.ts`:** `BlockingWorkflowToolRun`
  already stores `{ callId, toolName, origin, address: { runId, hookToken } }`. When steering
  arrives during `CallWait` for a workflow tool declared with `onSteer: "background"`, instead of
  calling `interruptWorkflowToolRun(run.address)`, transfer `run.address` into a `TaskRecord` in
  `TaskTable`, settle the blocking `callId` with the handoff receipt, and let subsequent
  `WorkflowToolRunMessage` events route through the existing task-result handler.
- **`sandbox/runtime/bash.ts` and `execution/tool-port/call-executor.ts`:** `bash` already checks
  `options.allowTaskPromotion` and returns `promoteToTask(...)` when `waitSeconds` elapses. Passing
  a steering-triggered yield signal (distinct from hard cancellation `abortSignal`) into
  promotable inline tools lets `bash` race `steeringSignal` against command completion and return
  the exact same `TaskPromotion` handoff immediately on steer.
- **`execution/code-mode/harness.ts` and `execution/durable/index.ts`:** Both already serialize
  `CodeModeCursor` (replay ledger, counts, unfinished calls, VM continuation) into
  `ToolContinuation.state`. Implementing `background()` on the durable driver parks that cursor
  under a `TaskRecord` (Model A) or dispatches a background continuation runner (Model B) without
  changing the kernel or task-tool protocol.

### 3. Generation steering (`packages/eve/src/harness/` and `execution/core/kernel-host.ts`)

- **`harness/generation-steering.ts` and `execution/core/kernel-host.ts`:** Separate "this model
  step has emitted user-visible text or tool input" from "some earlier step in this turn emitted
  narration". Resetting `outputStarted` per model run (while still guarding once `reply`-phase
  output or `call.input` begins on the active run) lets steering interrupt slow reasoning or
  pre-tool steps throughout multi-step turns without discarding already-published replies.

### 4. Principal authority snapshot (`packages/eve/src/kernel/principal.ts` and dispatch seams)

- **`execution/coordination-dispatch-shared.ts` and `execution/core/background-tasks.ts`:**
  Workflow runs and local subagents already capture `steeredBy` at dispatch time. Ensuring
  detached tasks and promoted runs retain their dispatch-time authority snapshot—never inheriting
  the `steeredBy` added by the steering message that detached them—keeps pre-steer work running
  cleanly while every post-steer model call sees live `steeredBy`.

### 5. Channel turn inspection and Slack delivery (`packages/eve/src/channel/` and `channels/slack/`)

- **`channel/session.ts`, `channel/channel-operations.ts`, and host runtimes (`hosts/workflow/`,
  `hosts/fenced/`, `hosts/local/`):** Expose `getTurnState()` / `ctx.activeTurn()` through a
  narrow host port. On Fenced/Local actors, `SessionRecord` already holds active turn, caller, and
  working tasks in one storage read; on Vercel Workflow, this can project from durable session
  state / attributes or stream tail metadata without waking or mutating the running workflow.
- **`channels/slack/dispatch.ts` and `channels/slack/slackChannel.ts`:** Record the newest
  delivered `message.ts` in `SlackChannelState` so `deliverSlackMessage` narrows
  `threadContext: { since: "last-agent-reply" }` past already-delivered messages in the same turn.

## Invariants and failure modes

| Invariant                                    | Guarantee                                                                                                                                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn principal never changes                 | `session.auth.current` remains the original caller across steering, detachment, and task completion.                                                                                                            |
| No retroactive privilege escalation          | A detached pre-steer call executes only what was dispatched before steering; every call the model chooses after reading another person's message runs with `steeredBy` set.                                     |
| No private-state leakage in untainted triage | Any triage pass that runs before `steeredBy` is armed sees only conversation-public metadata and holds no caller credentials.                                                                                   |
| Open person waits keep precedence            | While an approval, question, or sign-in is open, another person's `"retain"` message still queues (`!paused && joinsAnotherTurn` in `kernel/admission.ts`); caller steering still supersedes as today.          |
| Single task ledger ("one fact, one home")    | Detached foreground calls live in `TaskTable` and honor `MAX_WORKING_TASKS`, turn-end hold (`hold_tasks`), `eve__task_wait`, `eve__task_cancel`, and `session.cancel()` / `clear()`.                            |
| Intent before effect on crash/replay         | Promoting or parking a call persists the task/continuation transition before acknowledging settlement so a worker crash never leaves an orphaned running workflow or double-executes completed Code Mode calls. |
| Repeated steering is idempotent              | Additional steering messages arriving while work is already detached do not duplicate task records or cancel the task; `SessionInputQueue.takeSteering` coalesces consecutive deliveries per sender.            |

## Open questions

1. **Opt-in vs. default for `onSteer: "background"`:** Should `workflow({ mode: "execute", tools: true })`
   and `bash` adopt `"background"` behind an explicit opt-in first, or flip the default once e2e
   evals confirm models reliably wait vs. cancel?
2. **Code Mode detachment model (A vs. B):** Is suspended resumable continuation (Model A—zero
   concurrent step-catalog contention, preserves JS state, resumes on `eve__task_wait`) sufficient
   for v1, or do Slack interim-reply workloads need true concurrent background execution (Model B)
   while the model composes an interim reply?
3. **Where untainted triage should live:** Should eve stop at `ActiveTurnSnapshot` + `onSteer: "background"`
   so channels own triage in `onMessage` (Option A), or add a first-class credential-free triage
   stage with `{ action: "ignore" | "reply" | "steer" }` (Option B)?
4. **Resumed pre-steer Code Mode inner calls:** If a suspended pre-steer Code Mode program resumes
   unchanged after another person's steering message joined the turn, should unstarted inner tool
   calls inside that pre-steer JS source keep pre-steer authority or inherit the turn's new
   `steeredBy`?
5. **`ActiveTurnSnapshot` freshness on Vercel Workflow:** What is the cheapest host-side read for
   `ctx.activeTurn()` in Workflow deployments that stays fresh enough for sub-second follow-up
   messages without risking webhook latency or rate limits?

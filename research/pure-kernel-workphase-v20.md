---
issue: https://github.com/vercel/eve/stack/7449
status: in-progress
last_updated: "2026-12-07"
---

# Pure kernel decisions, `WorkPhase` v20, and one home for each fact

## The short version

An eve turn can pause in the middle of a batch of tool calls and wait three days for a human approval. It can then resume on a new deployment, pause again for an OAuth sign-in, start a background subagent, take a steering message from another Slack user, and recover from a worker crash. In a turn engine like that, the hardest bugs are rarely in the model call. They come from two copies of the same fact that disagree.

This stack gives every such fact one home:

- **Each tool call has one record with one current phase.** Once the call settles, its result can't be overwritten. This is the new `WorkPhase` model, and it's why the checkpoint format moves from v19 to v20.
- **One function decides whether a session is waiting.** It also decides when the session should wake.
- **The kernel decides; the host acts.** The kernel's choices are small, pure functions, and the host calls them from one straight-line loop you can read top to bottom.
- **Every kind of paused work plugs in the same way**, whether it's a Code Mode program, a Workflow tool, or one of `@eve/core`'s built-in durable tools.

A sweep of recent PRs and bug reports found ten issues tied to these invariants. This stack structurally prevents seven recently fixed bugs or reduces them to one pure check: #7377, #7382, #7155, #7165, #6940, #6869, and #6589. Three open issues, #7415, #7356, and #7398, are either prevented in `@eve/core` or become much simpler to fix.

## Where the disagreements came from

Before #7406, the turn internals (checkpoint v19) had four structural sources of drift:

1. **One tool call, five ledgers.** A paused call's state was spread across five separate lists: the step's messages, which showed whether a result had been spliced in, plus pending approvals, cleared approvals and sign-ins, running tasks, and Code Mode programs. Nothing stopped a call from appearing in two lists at once, or from being settled twice when a late callback arrived after a denial.
2. **The wait question had five answers.** Whether a session was waiting, runnable, or idle, and when it should wake, was recomputed separately in five modules.
3. **The kernel and host played ping-pong.** Earlier work (#7346) rightly isolated a pure kernel directory, but it modeled each step as a nine-phase state machine that passed effect and event objects back and forth with the host on every move.
4. **Only one kind of paused work was supported.** The host threw on any continuation that wasn't Code Mode, so every other pauseable tool needed its own wiring.

<details>
<summary>Where each source of drift lived</summary>

1. v19 `SuspendedStep` fields: `step.messages`, `step.requests`, `step.approved`, `step.tasks`, plus `turn.continuations`.
2. Wait predicates: `kernel/park.ts`, `harness/hitl/requests.ts`, `execution/model-call-batching.ts`, `execution/session/handoff-state.ts`, and `execution/step-session.ts`.
3. `kernel/advance.ts`: the `KernelPhase` machine (`awaiting_runtime` → `awaiting_intake` → `awaiting_settle` → `awaiting_turn_input` → `awaiting_open_turn` → `awaiting_hook_check` → `awaiting_decisions`) exchanging `KernelEffect` and `KernelEvent` objects.
4. `execution/kernel-host.ts` threw `Unsupported kernel continuation kind` for anything other than `"code-mode"`.

</details>

## 1. One home per tool call

### The mental model

When a model step asks for tool calls that can't all finish right away, the turn parks them together as a batch. Any one call might need an approval, a sign-in, a long-running continuation, or a background task. The batch keeps the assistant's message once and holds one entry per call. Each entry has exactly one phase:

```text
                                 ┌──► awaiting_approval ──(approve)──┐
                                 │                                   ▼
   pending ──────────────────────┼────────────────────────────────► ready ──► awaiting_sign_in
      │                          │                                   │              │
      │                          ├──► running_driver ◄───────────────┴──────────────┤
      │                          │       (end_driver ─▶ pending)                    │
      │                          └──► running_task                                  │
      │                                                                             ▼
      └──────────────────────────────(settle: one way)──────────────────────────► settled
                                                                           (immutable receipt)
```

The lifecycle reads naturally:

- **Parking.** When the batch is created, calls that already finished inline start out settled. Calls that need a person wait for approval. Calls that start a continuation or a background task enter those phases.
- **Human input.** An approval moves a call to ready and records who cleared it. If running the call then triggers a connection sign-in, the call waits for the sign-in and keeps its approval.
- **Settlement.** Whenever a tool, continuation, or task finishes, or is denied, cancelled, or interrupted, the result is recorded once as a call receipt (`CallReceipt`).
- **Completion.** When every call in the batch has settled, the batch is written back into the conversation in order and the turn can call the model again.

Two properties rule out whole classes of races:

1. **A call is in exactly one phase.** It can't be awaiting approval and ready at once, or running and settled at once.
2. **Settled is final.** Once a receipt is recorded, no retry, late webhook, second click, or timeout can overwrite it or settle the call again. In code, the reducer's first rule is that a settled phase stays settled:

```ts
if (current.kind === "settled") {
  return current;
}
```

<details>
<summary>Before and after: v19 <code>SuspendedStep</code> versus v20 <code>Batch</code> and <code>WorkPhase</code></summary>

The lifecycle functions are `parkBatch` in [`execution/hitl/intake.ts`](../packages/eve/src/execution/hitl/intake.ts), `settleHumanInput` and `applyHumanDecisions`, `settle` in [`harness/session-machine/transitions.ts`](../packages/eve/src/harness/session-machine/transitions.ts), and `isBatchComplete`, which `commitBatches()` checks after every settlement. Phase changes go through `reduceWorkPhase` in [`kernel/work-phase.ts`](../packages/eve/src/kernel/work-phase.ts).

```text
v19 SuspendedStep (5 parallel structures, kept in sync by hand)
  messages[]      ── scan assistant/tool parts to guess which calls have results
  requests[]      ── pending approvals (must manually remove on approve/deny)
  approved[]      ── cleared approvals & signIns (must strip when continuations start or settle)
  tasks[]         ── running workflow/subagent tasks
  continuations[] ── separate array on TurnState (must strip from step.approved too!)
```

**Before (v19 types in `harness/session-machine/state.ts`):**

```ts
export interface SuspendedStep {
  readonly event: StepCoordinates;
  readonly messages: readonly ModelMessage[];
  readonly requests: readonly ApprovalAsk[];
  readonly approved?: readonly ApprovedCall[];
  readonly tasks: readonly RuntimeWorkflowTaskRequest[];
  readonly endsTurn?: true;
  readonly responseAuthRequiredRequestIds?: readonly string[];
  readonly requester?: SessionAuthContext | null;
  readonly program?: { readonly callId: string };
}

export interface TurnState {
  readonly queued?: HarnessStepInput;
  readonly suspended: readonly SuspendedStep[];
  readonly remembered: Readonly<Record<string, RememberedApproval>>;
  readonly continuations?: readonly ToolContinuation[];
  readonly missingFinalOutputRetries?: { readonly count: number; readonly turnId: string };
}
```

**Before (v19 callers in `harness/session-machine/transitions.ts`):** message parts were scanned and parallel arrays stripped by hand.

```ts
export function settle(view: SessionView, input: { readonly results: readonly SettledCall[] }) {
  const steps = [...view.turn.suspended];
  for (const { part, result, usage } of input.results) {
    // Had to scan assistant message content to find which step owned the call,
    // splice a tool-result part into step.messages, AND remember to strip step.approved:
    const index = steps.findIndex((step) => stepCallIds(step).has(part.toolCallId));
    const step = steps[index];
    if (step === undefined) continue;
    steps[index] = withoutApproved(
      { ...step, messages: withResult(step.messages, part) },
      new Set([part.toolCallId]),
    );
    ...
  }
  const complete = steps.filter(isComplete); // re-scanned all messages again!
  return transition({ ...commitSteps({ ...view.turn, suspended: steps }, complete), events });
}

export function saveContinuations(view: SessionView, continuations: readonly ToolContinuation[]) {
  const ids = new Set(continuations.map((c) => c.callId));
  return transition({
    events: [],
    turn: {
      ...view.turn,
      continuations: [...others, ...continuations],
      // Easy to forget: had to manually strip approved calls from suspended[] too!
      suspended: view.turn.suspended.map((step) => stripApprovedCalls(step, ids)),
    },
  });
}
```

**After (v20 types in [`harness/session-machine/state.ts`](../packages/eve/src/harness/session-machine/state.ts) and [`kernel/work-phase.ts`](../packages/eve/src/kernel/work-phase.ts)):**

```ts
export type GenericWorkPhase<TApproval, TSignIn, TResponder, TTask, TResult, TSkillLoad> =
  | { readonly kind: "pending" }
  | { readonly kind: "awaiting_approval"; readonly approval: TApproval }
  | ({
      readonly kind: "awaiting_sign_in";
      readonly signIns: readonly TSignIn[];
    } & WorkClearing<TResponder>)
  | ({ readonly kind: "ready" } & WorkClearing<TResponder>)
  | { readonly kind: "running_driver"; readonly driver: DriverPhasePayload }
  | { readonly kind: "running_task"; readonly task: TTask }
  | { readonly kind: "settled"; readonly result: TResult; readonly skillLoad?: TSkillLoad };

export interface Work {
  readonly call: {
    readonly toolName: string;
    readonly input: JsonObject;
    readonly version?: string;
  };
  readonly phase: WorkPhase;
}

export interface Batch {
  readonly key: StepCoordinates;
  readonly owner?: string;
  readonly assistant: readonly ModelMessage[];
  readonly excludedTools?: readonly string[];
  readonly endsTurn?: true;
  readonly requester?: SessionAuthContext | null;
  readonly work: Readonly<Record<string, Work>>;
}

export interface TurnState {
  readonly queued?: HarnessStepInput;
  readonly batches: readonly Batch[];
  readonly remembered: Readonly<Record<string, RememberedApproval>>;
  readonly next?: HarnessNextState;
}
```

At the top of Stack #7449, `TurnState` no longer carries `missingFinalOutputRetries` (#7444). The structured-output retry layer counts its own continuations, as described in [`research/define-harness-and-policy-layers.md`](./define-harness-and-policy-layers.md).

**After (v20 caller in [`harness/session-machine/transitions.ts`](../packages/eve/src/harness/session-machine/transitions.ts)):** a direct lookup and the one-way reducer, with no parallel arrays to sync.

```ts
export function settle(
  view: SessionView,
  input: { readonly results: readonly CallReceipt[] },
  continuations?: readonly ContinuationTransitionHooks[],
) {
  const events: SessionEvent[] = [];
  const batches = [...view.turn.batches];
  for (const { part, result = receiptOf(part), usage } of input.results) {
    const index = batches.findIndex((batch) => Object.hasOwn(batch.work, part.toolCallId));
    const batch = batches[index];
    if (batch === undefined) continue;
    batches[index] = setWorkPhase(batch, part.toolCallId, (work) =>
      reduceWorkPhase(work.phase, { result: part.output, skillLoad, type: "settle" }),
    );
    ...
  }
  const complete = batches.filter(isBatchComplete); // Object.values(batch.work).every(isWorkSettled)
  return transition({
    ...commitBatches({ ...view.turn, batches }, complete, undefined, undefined, continuations),
    events,
  });
}
```

An unmigrated pre-v20 checkpoint fails fast in `readTurnState` with `"holds a pre-v20 turn shape without batches"`, so a half-migrated state can't corrupt a turn.

</details>

### Upgrading paused sessions

Deployed sessions paused on v19 checkpoints still have to resume without losing an open approval, an OAuth challenge, or a running Code Mode program. A quarantined migration converts each old suspended step into a v20 batch when the checkpoint is read. It carries over tool-call metadata, settled results, approval and sign-in clearings, running tasks, and continuations. The migration lives behind the same guard rule as all other legacy code, so the turn engine never sees v19 shapes.

<details>
<summary>Migration details</summary>

[`backcompat/checkpoints/checkpoint-migrations.ts`](../packages/eve/src/backcompat/checkpoints/checkpoint-migrations.ts) rebuilds settled `tool-result` outputs with a `Map` accumulator, so keys such as `__proto__` and `constructor` are safe. AST Rule 73 keeps `kernel/`, `harness/`, `definitions/`, `embed/`, and `@eve/core` from importing it.

</details>

## 2. One answer to "is this session waiting?"

Every host needs to know whether a session can run now, is waiting on something, or is idle, and if it's waiting, when to wake it. In v19 that answer was pieced together from booleans in several modules. There was also no first-class way for paused work to say "wake me at this time", which `ctx.sleep()` needs.

One pure function, `sessionWait()`, now answers the question. It takes a snapshot of facts, the current time, and a summary of each active continuation, and it works through them in order:

1. Any timer whose wake-up time has passed counts as runnable.
2. If any continuation can run, the session is runnable.
3. Otherwise, it collects what the session is waiting on: a continuation, a person, or background tasks. It checks whether queued input can steer past those waits. If the session is still waiting, it reports the reasons and the earliest wake-up time.
4. Otherwise, the session is idle when no turn is active and no input is queued, and runnable when there is work to do.

Paused work describes its own wait with a deliberately small type: either a wake-up time or a list of hook tokens to wait on, never both. The step session, the model-call batching code, and, since #7444, the handoff idle check all delegate to this one function. There are no shadow wait checks and no hidden clock reads.

<details>
<summary>Types: <code>SessionWait</code> and <code>ContinuationWait</code></summary>

From [`kernel/wait.ts`](../packages/eve/src/kernel/wait.ts):

```ts
export type WaitReason = "continuation" | "person" | "tasks";

export type SessionWait =
  | { readonly kind: "runnable"; readonly continuation?: ContinuationSummary }
  | { readonly kind: "waiting"; readonly reasons: readonly WaitReason[]; readonly wakeAt?: number }
  | { readonly kind: "idle" };
```

From [`kernel/continuation.ts`](../packages/eve/src/kernel/continuation.ts), an untagged union of `{ readonly wakeAt: number }` or `{ readonly hookTokens: readonly [string, ...string[]] }`, where each side forbids the other's field:

```ts
export type ContinuationWait =
  | { readonly wakeAt: number; readonly hookTokens?: never }
  | { readonly hookTokens: readonly [string, ...string[]]; readonly wakeAt?: never };
```

Callers: `waitOf` in [`execution/step-session.ts`](../packages/eve/src/execution/step-session.ts), [`execution/model-call-batching.ts`](../packages/eve/src/execution/model-call-batching.ts), and `isSessionStateIdleForHandoff` in [`execution/session/handoff-state.ts`](../packages/eve/src/execution/session/handoff-state.ts). Expired timers are promoted by `dueContinuations`.

</details>

## 3. The kernel decides, the host acts

Work in #7346 established that the kernel directory must stay pure and synchronous: no `async`, no I/O, no vendor imports, and no context reads. Guard rules 70 and 71 still enforce that. The problem was control flow. An ordinary sequence of host steps had been encoded as a nine-phase state machine, so following one step meant tracing effect and event objects back and forth between kernel and host.

#7406 deletes that machine. The kernel now offers three small, pure decisions:

- **Should incoming turn text wait** behind approvals that are still settling?
- **Should the session park** before it opens or continues a turn?
- **What is the single next thing to do?** Cancel or resume a continuation, park, yield queued input, hold, settle the turn, or call the model.

The host runs one straight-line async function, `driveKernel()`, of about 90 lines. It does the I/O, asks those questions at the right moments, and acts on the answers.

<details>
<summary>Before and after: the nine-phase machine versus <code>driveKernel()</code> and <code>decideNext()</code></summary>

#7406 deletes `kernel/advance.ts`, `kernel/park.ts`, `kernel/types.ts`, and `execution/session/step-decision-check.ts`. [`kernel/decide.ts`](../packages/eve/src/kernel/decide.ts) exports `queueTurnInputFirst(snapshot, decided)`, `parksBeforeTurn(snapshot, approvedCount)`, and `decideNext(snapshot, step)`. `decideNext` returns one `NextEffect`: `cancel_continuation`, `resume_continuation`, `park`, `yield_queued`, `hold`, `settle_turn`, or `call_model`.

**Before (`origin/main` `kernel/advance.ts`):** the host and kernel passed control back and forth through nine phases.

```ts
case "awaiting_runtime": {
  const settled = expectEvent(current, event, "runtime_settled");
  return settled.ended
    ? finish(next)
    : stepTo(next, "awaiting_intake", { kind: "admit_human_input", takeQueued: !settled.waited });
}
case "awaiting_intake": {
  const admitted = expectEvent(current, event, "human_input_admitted");
  return admitted.stopped
    ? finish(next)
    : stepTo(next, "awaiting_settle", { kind: "settle_human_input" });
}
case "awaiting_settle": {
  const settled = expectEvent(current, event, "human_input_settled");
  // ...4 more phases before reaching call_model / settle_turn / park...
}
```

**After (#7406 [`execution/kernel-host.ts`](../packages/eve/src/execution/kernel-host.ts)):** straight-line orchestration that calls the pure decisions.

```ts
const runtimeWork = await settleRuntimeWork(runtime, store, input);
if (runtimeWork === undefined) return idle();
await store.apply(openDeferredApprovals(store.view()));

const intake = await admitHumanInput(runtime, store, runtimeWork.input, {
  takeQueued: !runtimeWork.waited,
});
if (intake.kind === "stop") return intake.result;

const decided = await settleHumanInput(runtime, store, intake);
const settled = snapshot();
if (
  queueTurnInputFirst(settled, {
    approvedCount: decided.approved.length,
    settledApprovals: decided.settledApprovals,
  })
) {
  await store.apply(queueInput(store.view(), turnInputOnly(received)));
  received = withoutTurnInput(received);
  message = undefined;
}
if (parksBeforeTurn(settled, decided.approved.length)) {
  await store.apply(queueInput(store.view(), compactInput(received)));
  return parkSession(runtime, store, earliestWakeAt(settled.continuations));
}

// ...open or join turn, apply human decisions, then ask pure decideNext() once:
let next = decideNext(snapshot(), step);
while (next.kind === "cancel_continuation") {
  await driverFor(next.continuationKind, next.callId).cancel(runtime, store, next.callId);
  next = decideNext(snapshot(), step);
}
```

</details>

## 4. Paused work plugs in through one contract

Not every tool call finishes inside one promise. Several mechanisms can pause a call across process boundaries and resume it later:

- **Code Mode programs**: multi-step programs that hand tool calls back to the session and cancel when a user steers.
- **Blocking Vercel Workflow tools**: `"use workflow"` runs that wait on hook tokens until Workflow delivers a result.
- **`@eve/core` built-in durable tools**: plain async functions that use `ctx.step()` and `ctx.sleep()` over the four-method store, with no Workflow dependency.
- **`@eve/core` subagents (#7446)**: child sessions in the same store that the parent waits on.

Before #7406, the host imported Code Mode directly and threw on anything else, and Workflow tools went around continuations through a separate check. Each new mechanism would have added another branch to the host.

Now each mechanism is a continuation driver (`ContinuationDriver`). A driver can start paused work and report its state. It reports runnable, sleeping until a time, or waiting on hook tokens. It also resumes or cancels the work when the kernel asks. The driver keeps its private state inside the call's single work entry. Each resume returns one common step outcome (`StepOutcome`): continue, waiting with an optional wake-up time, settled, failed, or idle. Every host runs the same kernel loop and supplies only the drivers it supports: the Workflow runtime, the local host, and the fenced actor in `@eve/core`.

<details>
<summary>Before and after: hardcoded Code Mode branches versus pluggable drivers</summary>

The contract, from [`execution/continuation-driver.ts`](../packages/eve/src/execution/continuation-driver.ts):

```ts
export interface ContinuationDriver extends ContinuationTransitionHooks {
  readonly kind: string;
  start?(input: ContinuationStartInput): ToolContinuation | undefined;
  inspect(
    runtime: StepRuntime,
    store: SessionStore,
    activeTurnId: string | undefined,
  ): readonly ContinuationSummary[];
  resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult>;
  cancel(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
}
```

A driver stores its state in `batch.work[callId].phase` as `{ kind: "running_driver", driver }`. `inspect()` returns `undefined` when the work is runnable, `{ wakeAt }` when it's sleeping, and `{ hookTokens }` when it's waiting on external hooks. `StepOutcome` lives in [`harness/types.ts`](../packages/eve/src/harness/types.ts).

**Before (`origin/main` `execution/kernel-host.ts`):** Code Mode knowledge was built into the host.

```ts
import { runProgramStep, stopProgram } from "#execution/code-mode/program-step.js";
import { programOf, runnableProgram } from "#execution/code-mode/programs.js";

const requireCodeModeProgram = (callId: string, continuationKind: string) => {
  if (continuationKind !== "code-mode") {
    throw new Error(`Unsupported kernel continuation kind "${continuationKind}" for ${callId}.`);
  }
  const program = programOf(store.view().turn, callId);
  if (program === undefined) throw new Error(`Missing code-mode continuation for ${callId}.`);
  return program;
};

// snapshot() hand-merged runnableProgram() with view.turn.continuations:
const program = runnableProgram(view.turn, activeTurnId);
const continuations = [
  ...(program === undefined
    ? []
    : [{ callId: program.callId, kind: "code-mode", onSteer: "cancel" as const, version: 1 }]),
  ...(view.turn.continuations ?? []).filter((entry) => entry.kind !== "code-mode"),
];
```

**After (#7406):** `kernel-host.ts` has no driver-specific imports, and each host passes its own drivers.

```ts
// Standard filesystem eve (packages/eve/src/execution/default-continuation-drivers.ts):
export function defaultContinuationDrivers(): readonly ContinuationDriver[] {
  return [codeModeContinuationDriver, workflowToolContinuationDriver];
}

// Embedded @eve/core (packages/eve/src/embed/core-session.ts):
const continuations =
  Object.keys(durableBodies).length > 0 ? [createBuiltinDurableDriver(durableBodies)] : undefined;

// kernel-host.ts simply looks up the matching driver by kind:
const driverFor = (kind: string, callId: string) => {
  const driver = runtime.config.continuations?.find((entry) => entry.kind === kind);
  if (driver === undefined) throw new MissingContinuationDriverError(kind, callId);
  return driver;
};
```

`@eve/core` adds `createCoreSubagentDriver` when the agent declares subagents (#7446).

</details>

### Test nets behind the invariants

#7408 added two checks that run on every change. First, every unit test file validates its folded v27 event lines against the stream contract. Second, a trajectory test drives real embedded sessions through seeded multi-step runs that cover approvals, restarts, tool-version refusals, durable steps and sleeps, and chunked history. It asserts zero stream violations, zero tool runs after a version change, and at most one execution of each remembered step.

<details>
<summary>Where the test nets live</summary>

- `vitest.unit.config.ts` registers `registerStreamContractChecker()` for every unit file.
- [`kernel/trajectory.test.ts`](../packages/eve/src/kernel/trajectory.test.ts) runs against `createCoreSession`, `createScriptedModel`, and `memory()`.

</details>

## 5. Case study: #7415

Issue [#7415](https://github.com/vercel/eve/issues/7415) reports that an unanswered request relayed from a subagent keeps the parent session from ever settling, handing off, or expiring. Stack #7449 keeps today's behavior from #4818. Steering still doesn't withdraw relayed subagent asks, and relayed asks have no default maximum age, so the issue stays open. Its three proposed fixes make a useful comparison, because each one touches exactly the state this stack consolidated.

**A maximum age for relayed requests.** On v19, the kernel had no timer wait, and expiring a relayed call meant updating three lists in step while guarding against a click that lands as the timer fires. On v20, the relay continuation reports a wake-up time next to its hook token, the wait check wakes the turn when the time passes, and one receipt settles the call. A late click is then a no-op, because settled is final. The only type change is to let a continuation wait report a wake-up time and hook tokens together.

**An opt-in steering policy that withdraws relayed requests.** On v19, a flag had to be threaded through the active turn, approval handling, and the handoff check. On v20, answer admission and steering decisions already live together in the default intake rules, away from authorization and the kernel.

**A host API to withdraw one relayed request and cancel its task** (#4035). On v19, questions, approvals, tasks, and messages each needed their own teardown. On v20, cancelling the task and recording one receipt settles the call's single work entry, and the batch closes normally.

<details>
<summary>Sketch: the maximum-age proposal on v19 versus v20</summary>

**On `main` (v19):** the change touches three subsystems, with manual guards against double settlement.

```ts
// 1. kernel/park.ts had no wakeAt deadline concept — had to add custom timer plumbing in turn.ts.
// 2. On timeout, had to mutate three separate structures on SuspendedStep in sync:
step = {
  ...step,
  messages: withResult(step.messages, withdrawnToolResult),
  requests: step.requests.filter((r) => r.interactionId !== interactionId),
  tasks: step.tasks.filter((t) => t.callId !== callId),
};
// 3. And separately guard approvals.ts + subagents/hitl-proxy.ts so a late click couldn't re-settle.
```

**On this stack (v20):** one wake-up time on the continuation wait and one final receipt.

```ts
// 1. Extend ContinuationWait in kernel/continuation.ts to allow optional wakeAt with hookTokens:
export type ContinuationWait =
  | { readonly wakeAt: number; readonly hookTokens?: readonly [string, ...string[]] }
  | { readonly hookTokens: readonly [string, ...string[]]; readonly wakeAt?: number };

// 2. Relay continuation reports { hookTokens: [token], wakeAt: askedAt + maxAgeMs }.
//    sessionWait() automatically promotes it to runnable when now >= wakeAt.

// 3. When the deadline fires, settle once via CallReceipt — reduceWorkPhase() is sticky,
//    so a concurrent or late human click can never double-settle the call:
await store.apply(settle(store.view(), { results: [{ part: withdrawnResultPart }] }));
```

The shipped `ContinuationWait` makes `wakeAt` and `hookTokens` mutually exclusive. The first step above is the one type change the proposal needs.

</details>

## 6. Bugs and issues

Seven of the ten tracked issues are recently fixed bugs whose root causes are now ruled out by structure or reduced to one pure check. The other three are open, and each gets a clear home: two are prevented in `@eve/core`, and one becomes a small change on top of the wait check and final receipts.

<details>
<summary>Issue map</summary>

| Issue                                                                                            | Status | How v20 and the pure kernel relate                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #7377 (a repeat answer to a settled interaction steered the turn and withdrew the next approval) | Merged | Prevented by structure. Final `settled` receipts, `eve/stale-answers`, and `sessionWait()` keep a settled call from reopening or taking steering from the next open interaction.                                                                      |
| #7382 (a parallel subagent budget prompt fired `turn.paused` early and stranded `respond()`)     | Merged | One wait authority. Open, submitted, and settled are one projection over `batch.work` instead of a cross-check between arrays.                                                                                                                        |
| #7155 (an extra step was scheduled for queued `clientContext` on approval answers)               | Merged | A pure rule. `queueTurnInputFirst` and the `takeQueuedClientContext` field on `decideNext`'s `call_model` effect replace implicit branch ordering.                                                                                                    |
| #7165 (stale proxied answers stayed open when a child subagent ended)                            | Merged | Ending a `running_task` settles its single `Work` entry, so no orphan request is left behind.                                                                                                                                                         |
| #6940 (`turnStep` rejected a steering message from the turn's own caller after a rerun)          | Closed | Turn admission and steering state are explicit in persisted `TurnState`, decided by `driveKernel` and `decideNext()`.                                                                                                                                 |
| #6869 (steering didn't stop a retried model call that was streaming tool input)                  | Closed | One shared runner for turns and compaction, with `generation.signal`, carries steering aborts across every retry.                                                                                                                                     |
| #6589 (two parallel tool calls hung when the second never settled)                               | Closed | Batch completion is `Object.values(batch.work).every(isWorkSettled)`, with no message-part scanning that can lose a sibling call.                                                                                                                     |
| #7415 (an unanswered subagent-relayed request blocks settle, handoff, and expiry)                | Open   | All three proposals become small; see the case study.                                                                                                                                                                                                 |
| #7356 (a failed session stream reposted its error to the channel once per step attempt)          | Open   | Prevented in `@eve/core`: the fenced actor commits before `onEvent` and `on` handlers run, and `session-lines.ts` passes `storage.cas()` errors to waiting readers. Workflow's terminal-error path can key off a single `{ kind: "failed" }` outcome. |
| #7398 (Python template `create_task` duplicated a task on crash replay)                          | Open   | Prevented in `@eve/core`: `call.started` is committed before inline tools run, and `ctx.step()` remembers completed work.                                                                                                                             |

</details>

## Invariants the guards enforce

| Invariant                                                                                                                                        | Enforced by                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| The kernel stays pure and synchronous: no `async`, I/O, vendor imports, or context reads                                                         | `pnpm guard:invariants`, AST Rules 70–71               |
| The server helpers never import the Workflow runtime directly                                                                                    | `pnpm guard:invariants`, AST Rule 72                   |
| The kernel, harness, definitions, embed layer, and `@eve/core` never import legacy code                                                          | `pnpm guard:invariants`, AST Rule 73                   |
| `@eve/core` stays behind the host ports, within its 360 KB minified budget, with `pkgs=[ai]`, `node=[]`, and zero type-only edges into host code | `pnpm guard:eve-core`, Rolldown in CI                  |
| Every unit test validates folded v27 event streams                                                                                               | `vitest.unit.config.ts` (`register-stream-checker.ts`) |

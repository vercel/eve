---
issue: https://github.com/vercel/eve/pull/8123
status: proposed
last_updated: "2026-12-21"
---

# Resumable tools, continuation drivers, and non-destructive steering

## 1. Why eve needs one resumable tool primitive

Historically, eve accumulated three different ways for a tool to run:

- **Ordinary tools** (`defineTool`): run inline in a single invocation and return a result.
- **Workflow tools** (`defineWorkflowTool`): linear functions compiled with `"use workflow"` that suspend on timers, hooks, or human questions via replay.
- **Internal durable tools** (`defineDurableTool`): an internal wrapper that simulated replay on top of eve's continuation state machine.

Alongside those three tool runtimes, eve also carried three session hosts (Vercel Workflow, `FencedActor`, and a simulated local workflow host for `eve dev`) and separate ledgers for foreground workflow calls, background tasks, and Code Mode runs. Built-ins like `ask_question` and `sleep` had to be defined twice, `bash` background promotion depended on custom interceptors and a hardcoded Workflow poller, and steering a running turn was stuck in a binary choice: either block blindly until foreground work finished (`"keep"`) or abort it immediately before the model even read the follow-up (`"cancel"`).

### Two orthogonal axes

Tool designs often collapse two independent questions into one:

- **Turn semantics (what the model sees):** does a call block the turn until it settles, or return an immediate receipt so the model can keep responding and receive the result later?
- **Compute lifecycle (what the host does):** does the call complete in one invocation, or can it spin down compute to zero while waiting on a timer, a human answer, an external hook, child tools, background tasks, or a child session?

Both axes matter independently. `ask_question` and `sleep` block the turn yet must spin down compute for hours or days. `bash` starts foreground and detaches into a background task only when it runs long or steering asks it to step aside. Neither fits cleanly into "just background tasks" or "just replay".

Replay exists mainly so human authors do not have to model state explicitly, at the cost of determinism rules and deployment pinning. Explicit JSON state machines avoid replay completely—and once every long-running tool runs on the same continuation primitive and detached task ledger, built-ins, task control, subagents, Code Mode, host consolidation, and **non-destructive steering** all fall out of the same small engine.

---

## 2. The primitive: explicit resumable tools and narrow ports

A resumable tool is an explicit state machine over JSON state. Each transition runs once and returns one of three outcomes:

- **`{ done }`** — finish immediately and settle the tool call.
- **`{ wait, state }`** — park foreground compute on a typed wait (`wakeAt`, `ask`, `hook`, `callTools`, `child`, or `tasks`) and resume when that wake arrives.
- **`{ detach: { receipt, state, wait? } }`** — settle the foreground call once with a handoff receipt and move the live state machine into the session's detached task ledger (`turn.detached`), holding the turn open until it finishes.

All four tool shapes come from those three outcomes with no separate `mode` flag:

| Tool shape                                                 | Transitions                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Inline tool** (`defineTool({ execute })`)                | Returns `{ done }` on the first step—zero continuation state persisted.         |
| **Foreground checkpointed tool** (`ask_question`, `sleep`) | Returns `{ wait, state }`, parking compute without leaving the foreground call. |
| **Always-background task**                                 | `start` immediately returns `{ detach: { receipt, state } }`.                   |
| **Dynamic promotion** (`bash`)                             | Returns `{ done }` on the fast path, or `{ detach }` on timeout or steering.    |

Ordinary `defineTool({ execute })` is simply sugar for a one-step resumable tool whose `start` returns `{ done }`. Whenever `start` returns `{ done }`, no continuation record is written; checkpointing and wake scheduling engage only when a transition actually parks or detaches.

### Capabilities as narrow runtime ports

Resumable tools receive narrow runtime-owned capabilities on their context rather than relying on bespoke runtime drivers:

- **`ctx.getSandbox()`** — sandbox command launch, polling, and cancellation (`bash`).
- **`ctx.sessions`** — child session lifecycle (`open`, `send`, `cancel`, `close`, `status`, `ready`, `approve`, `deny`) with auth inheritance, spend roll-up, cascading cleanup, and monotonic approval relay enforced by the runtime floor. `ready(names)` returns already-available `ChildSessionEvent[]` (`settled`, `failed`, `cancelled`, or `approval_needed`) without parking.
- **`ctx.tasks`** — read active detached tasks, cancel a task through its owning driver, and schedule `<task_result>` delivery (`eve__task_wait` and `eve__task_cancel`), paired with `{ wait: { tasks: true, wakeAt } }`.

Because task control and subagents are built on normal resumable tools and narrow ports, custom harnesses can author their own coordination tools without reaching into session storage.

<details>
<summary><strong>Core primitive shapes (<code>ToolWait</code>, <code>ToolTransition</code>, <code>ResumableTool</code>)</strong></summary>

```ts
type ToolWait =
  | { readonly wakeAt: number }
  | { readonly ask: ToolQuestion }
  | { readonly hook: string }
  | { readonly callTools: readonly ToolCallRequest[] }
  | { readonly child: readonly string[]; readonly wakeAt?: number }
  | { readonly tasks: true; readonly wakeAt?: number };

type ToolTransition<TState extends JsonValue, TOutput> =
  | { readonly done: TOutput; readonly isError?: boolean }
  | { readonly wait: ToolWait; readonly state: TState }
  | {
      readonly detach: {
        readonly receipt: string;
        readonly state: TState;
        readonly wait?: ToolWait;
      };
    };

interface ResumableTool<TInput, TState extends JsonValue, TOutput> {
  readonly canBackground?: boolean;
  readonly onSteer?: "cancel" | "keep";
  start(input: TInput, ctx: ResumableToolContext): Promise<ToolTransition<TState, TOutput>>;
  resume(
    state: TState,
    event: ToolWakeEvent,
    ctx: ResumableToolContext,
  ): Promise<ToolTransition<TState, TOutput>>;
  onDetach?(
    state: TState,
    ctx: ResumableToolContext,
  ): Promise<ToolDetach<TState>> | ToolDetach<TState>;
  onCancel?(state: TState, ctx: ResumableToolContext): Promise<TOutput | void> | TOutput | void;
}
```

</details>

---

## 3. Runtime architecture: one kernel, two drivers, one ledger, two hosts

```text
Session hosts (2 total)
  ├── FencedActor     (createAgent, @eve/core, WorldActor, eve dev / eval / acp)
  └── Vercel Workflow (deployed durable sessions)
         │
         ▼
Pure kernel
  • 1 foreground call batch model
  • 1 detached task ledger (turn.detached)
         │
         ├── Driver 1: "builtin-durable" (resumable tool driver)
         │     ask_question, sleep, bash, eve__task_wait, eve__task_cancel,
         │     subagents (ctx.sessions), and Code Mode (wait: { callTools })
         │
         └── Driver 2: "workflow-tool" (Workflow tool driver)
               defineWorkflowTool({ execute | task | serve }) via narrow WorkflowRunsPort
                 • FencedActor (eve dev): in-process WorkflowRunsPort
                 • Vercel Workflow (prod): durable child "use workflow" runs
```

Everything in the runtime collapses onto four pieces:

1. **One pure kernel** that decides the next synchronous effect (model call, resume, cancel, detach, or park) with zero I/O.
2. **One detached task ledger (`turn.detached`)** that holds every running or idle background continuation—whether owned by `"builtin-durable"` or `"workflow-tool"`—and drives turn holds, `eve__task_wait`, `eve__task_cancel`, and session teardown identically.
3. **Two active continuation drivers:** `"builtin-durable"` for all in-session resumable tools (including Code Mode batching), and `"workflow-tool"` adapting `defineWorkflowTool({ execute | task | serve })` behind a narrow **`WorkflowRunsPort`** (`start`, `send`, `interrupt`, `stop`).
4. **Two session hosts:** `FencedActor` (powering embedded `createAgent()`, `@eve/core`, `WorldActor`, and local `eve dev` / `eve eval` / `eve acp`) and Vercel Workflow (production durable runs).

### Explicit host wiring and failure boundaries

Each host constructor explicitly wires the drivers it supports:

| Host tier                                                | Mounted drivers                             | Behavior on `defineWorkflowTool`                                                                                |
| -------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Bare embedded core** (`createBareCoreAgent`)           | `[]`                                        | Actionable error at dispatch if a resumable or workflow tool is invoked without its driver.                     |
| **Standard embedded** (`createCoreAgent`, `createAgent`) | `[resumableToolDriver]`                     | Rejected eagerly at setup (`createAgent` tells callers to use `defineTool` outside `eve dev` / `eve start`).    |
| **Compiled `eve` hosts** (`eve dev`, `eve start`)        | `[resumableToolDriver, workflowToolDriver]` | Runs via in-process `WorkflowRunsPort` in `eve dev`, or real durable child `"use workflow"` runs in production. |

If a raw host mounts `"workflow-tool"` without providing `WorkflowRunsPort`, the driver settles the call cleanly with an actionable error rather than crashing.

Looking further ahead, because `WorkflowRunsPort` decouples `defineWorkflowTool` from the session loop, wiring `WorldActor` directly to durable `WorkflowRunsPort` (and `@workflow/world-local` in `eve dev`) opens a clean path to running a single session engine across local dev and production.

---

## 4. How every tool family fits the primitive

### Built-ins written once (`ask_question`, `sleep`)

`ask_question` and `sleep` have one definition that runs identically across `FencedActor` and Vercel Workflow: `start` parks on `{ ask }` or `{ wakeAt }`, and `resume` settles with the answer or elapsed duration.

<details>
<summary><strong>Example: <code>ask_question</code> and <code>sleep</code></strong></summary>

```ts
export const askQuestion = defineResumableTool({
  description: "Ask the user a structured question and wait for their answer.",
  inputSchema: ASK_QUESTION_SCHEMA,
  start: async (input) => ({ state: null, wait: { ask: buildQuestion(input) } }),
  resume: async (_state, event) => ({ done: formatAnswer(event.answer) }),
});

export const sleep = defineResumableTool({
  description: "Pause the turn until a timer elapses.",
  inputSchema: SLEEP_SCHEMA,
  start: async (input, ctx) => ({
    state: { startedAt: ctx.now() },
    wait: { wakeAt: ctx.now() + input.seconds * 1_000 },
  }),
  resume: async (state, _event, ctx) => ({
    done: { sleptMs: ctx.now() - state.startedAt },
  }),
});
```

</details>

### Unified task control (`eve__task_wait`, `eve__task_cancel`)

Both task controls are plain resumable tools over `ctx.tasks`. `eve__task_cancel` finishes inline in one step by delegating cancellation to the target task's owning driver (`"builtin-durable"` or `"workflow-tool"`). `eve__task_wait` parks on `{ wait: { tasks: true, wakeAt } }`; whenever any detached task settles, the runtime buffers its result and unparks any foreground continuation waiting on `tasks`, delivering `<task_result>` right after the `tool-result` commits.

<details>
<summary><strong>Example: <code>eve__task_cancel</code> and <code>eve__task_wait</code> over <code>ctx.tasks</code></strong></summary>

```ts
const taskCancel = defineResumableTool({
  description: "Cancel a running background task.",
  inputSchema: TASK_CANCEL_SCHEMA,
  start: async ({ taskId }, ctx) => {
    const result = await ctx.tasks!.cancel(taskId);
    if (result === undefined) {
      return { done: { code: "UNKNOWN_TASK", message: `Unknown task ${taskId}` }, isError: true };
    }
    return { done: renderTaskCancelResult(taskId, result) };
  },
  resume: () => ({ done: "" }),
});

const taskWait = defineResumableTool({
  description: "Wait for background tasks to finish.",
  inputSchema: TASK_WAIT_SCHEMA,
  onSteer: "cancel",
  start: ({ timeoutSeconds }, ctx) => {
    const startedAtMs = ctx.now();
    const { awaiting, earliestWakeAt, working } = ctx.tasks!.snapshot();
    if (awaiting.length === 0 && working.length === 0) {
      return {
        done: renderTaskWaitResult({ awaiting, settled: [], status: "settled", working }, 0),
      };
    }
    const deadline = startedAtMs + (timeoutSeconds ?? 30) * 1_000;
    const wakeAt = earliestWakeAt !== undefined ? Math.min(earliestWakeAt, deadline) : deadline;
    return { state: { deadline, startedAtMs }, wait: { tasks: true, wakeAt } };
  },
  resume: (state, event, ctx) => {
    const { awaiting, earliestWakeAt, working } = ctx.tasks!.snapshot();
    const waitedMs = Math.max(0, ctx.now() - state.startedAtMs);
    if (event.kind === "tasks" && event.settled.length > 0) {
      ctx.tasks!.deliverResultsAfterSettle(event.settled.map((s) => s.block));
      return {
        done: renderTaskWaitResult(
          { awaiting, settled: event.settled, status: "settled", working },
          waitedMs,
        ),
      };
    }
    if (awaiting.length === 0 && working.length === 0) {
      return {
        done: renderTaskWaitResult({ awaiting, settled: [], status: "settled", working }, waitedMs),
      };
    }
    if (ctx.now() >= state.deadline) {
      return { done: renderTaskWaitResult({ awaiting, status: "timeout", working }, waitedMs) };
    }
    const wakeAt =
      earliestWakeAt !== undefined ? Math.min(earliestWakeAt, state.deadline) : state.deadline;
    return { state, wait: { tasks: true, wakeAt } };
  },
  onCancel: (state, ctx) => {
    const { awaiting, working } = ctx.tasks!.snapshot();
    return renderTaskWaitResult(
      { awaiting, status: "interrupt", working },
      Math.max(0, ctx.now() - state.startedAtMs),
    );
  },
});
```

</details>

### Dynamic `bash`

`bash` launches each command in its own sandbox process group and waits up to its yield window. Fast commands return `{ done }`. Slow commands claim the live PID and return `{ detach }` with `{ pid, directory, deadlineMs }` in state; `resume` polls completion until done, `onCancel` kills the process group, and `onDetach` produces the exact same handoff when steering detaches a foreground command.

<details>
<summary><strong>Example: dynamic <code>bash</code> with timeout yield and steering detach</strong></summary>

```ts
export const bash = defineResumableTool({
  canBackground: true,
  onSteer: "keep",
  description: "Run a shell command in the workspace.",
  inputSchema: BASH_INPUT_SCHEMA,
  start: async (input, ctx) => {
    const onTimeout =
      input.timeout !== undefined && input.timeout <= MAX_YIELD_SECONDS ? "kill" : "background";
    const result = await runInSandbox(await ctx.getSandbox!(), input, {
      abortSignal: ctx.signal,
      onTimeout,
      ...(onTimeout === "background" && { yieldSignal: ctx.yieldSignal }),
    });
    if (result.status === "completed") return { done: result };

    const state = {
      deadlineMs: ctx.now() + MAX_BASH_TASK_MS,
      directory: result.outputDirectory,
      pid: result.pid,
      preview: formatPreview(result),
    };
    if (result.yieldedBySignal) {
      return { state, wait: { wakeAt: Math.min(ctx.now() + 2_000, state.deadlineMs) } };
    }
    return {
      detach: {
        receipt: renderTaskReceipt(ctx.callId, state.preview),
        state,
        wait: { wakeAt: Math.min(ctx.now() + 2_000, state.deadlineMs) },
      },
    };
  },
  onDetach: (state, ctx) => ({
    receipt: renderTaskReceipt(ctx.callId, state.preview),
    state,
    wait: { wakeAt: Math.min(ctx.now() + 2_000, state.deadlineMs) },
  }),
  resume: async (state, _event, ctx) => pollSandboxJob(await ctx.getSandbox!(), state, ctx),
  onCancel: async (state, ctx) => killSandboxJob(await ctx.getSandbox!(), state),
});
```

</details>

### Subagents

A subagent is a child session managed through `ctx.sessions` and waited on via `{ wait: { child, wakeAt? } }`. Stock delegation tools and persistent named subagent harnesses (like `fx`) both layer cleanly on top of this port while the runtime floor enforces auth inheritance, spend roll-up, cascading cleanup, and approval relay (`"human" | "parent"`). Steering a running subagent is just `ctx.sessions.send(name, message)` using normal session steering.

<details>
<summary><strong>Example: persistent named subagents over <code>ctx.sessions</code></strong></summary>

```ts
const namedSubagentsHarness = defineHarness({
  tools: {
    subagent_message: defineTool({
      description: "Start a named subagent or steer one that is already running.",
      inputSchema: MESSAGE_SCHEMA,
      async execute({ name, message }, ctx) {
        await ctx.sessions.open(name, {
          agent: workerAgent,
          relayApprovals: "parent",
          onSettle: "deliver",
        });
        await ctx.sessions.send(name, message);
        return { sent: true, name };
      },
    }),

    subagent_wait: defineResumableTool({
      description: "Wait for any running subagent to finish or request approval.",
      inputSchema: WAIT_SCHEMA,
      async start({ names, timeoutSeconds }, ctx) {
        const ready = await ctx.sessions.ready(names);
        if (ready.length > 0) return { done: ready };
        return {
          state: { names },
          wait: {
            child: names,
            wakeAt: timeoutSeconds ? ctx.now() + timeoutSeconds * 1_000 : undefined,
          },
        };
      },
      async resume(_state, event) {
        return { done: event.childEvents };
      },
    }),
  },
});
```

</details>

### Code Mode

Code Mode (`workflow({ mode: "execute", tools: true })`) runs as a resumable tool on `"builtin-durable"`. When a script awaits `tools.<name>(...)` or `ctx.agent(...)`, QuickJS-WASM interrupts and serializes its live JS call stack, closures, and promises into an HMAC-signed `continuation` blob, returning `{ state, wait: { callTools } }`.

The driver records a crash-safe batch journal and executes the inner calls through eve's real tool pipeline (full approvals, OAuth sign-in, scheduling, and output validation). If every inner call finishes inline, QuickJS resumes immediately in the same step. If any inner call parks—whether on human approval, `bash`, a subagent, or a `defineWorkflowTool`—Code Mode parks on an owned child batch and resumes from its signed `continuation` once that child batch settles, without re-executing already-settled calls.

---

## 5. Emergent payoff: non-destructive steering

With every long-running tool sharing one continuation contract and one `turn.detached` ledger, solving non-destructive steering in shared conversations becomes remarkably small.

### From binary steering to three-way steering

In a shared Slack thread, people send follow-ups mid-turn: clarifying a constraint, asking for a status check, or replying to a teammate. Without foreground detachment, steering is binary:

- **`"keep"`** (`bash` before its yield timer, inline tools): blocks blindly until the work finishes, leaving follow-ups unanswered.
- **`"cancel"`** (`defineWorkflowTool({ execute })`, Code Mode): destroys in-progress work before the model has even read the new message.

Detached tasks in `turn.detached` already provide the right interaction: steering wakes the model immediately, running work stays alive under a `taskId` and holds the turn open, and the model decides whether to keep waiting (`eve__task_wait`), send an interim reply, pivot, or cancel (`eve__task_cancel`).

Adding one pure kernel decision—`detach_continuation`—extends foreground steering to `"keep" | "cancel" | "background"`. Detaching settles the foreground call once with an immutable handoff receipt and moves the live continuation into `turn.detached` (`holdsTurn: true`).

```mermaid
flowchart LR
  M[Inbound message] --> A{Channel onMessage<br/>+ ctx.activeTurn}
  A -- "ignore (side-chat)" --> I[No interruption<br/>No steeredBy taint]
  A -- "same caller" --> S1[Steer immediately<br/>No steeredBy taint]
  A -- "other person, relevant" --> S2[Steer with retain<br/>Arm steeredBy for new calls]

  S1 --> P[steerWork policy:<br/>keep / cancel / background]
  S2 --> P

  P -- "background (if canBackground<br/>& below task cap)" --> D[detach_continuation:<br/>Settle foreground receipt<br/>Move live work to turn.detached]
  D --> MODEL[Model wakes with message + Tasks:<br/>interim-reply / wait / redirect / cancel]
```

### Tools vs. harness ownership

Steering splits cleanly between **capability/default** and **product policy**:

- **Tools declare intrinsic capability and their own default:** `canBackground` (only the tool knows if it can safely detach: `bash`, workflow `execute`, and Code Mode are `true`; `sleep` and `ask_question` are `false`) and `onSteer: "keep" | "cancel"`. Stock eve preserves today's exact defaults—zero surprise behavior change unless a harness opts in.
- **Harness policy (`steerWork`) owns cross-cutting and contextual overrides:** an internal composable `(ctx, below)` stage evaluates policy across all mounted tools and extensions using live context individual tools do not own—product surface (multiplayer Slack bot vs. single-user CLI), `incomingAuth` and `isCrossPrincipal`, elapsed duration, and active task count vs. the working-task cap (`32`), falling back deterministically to `"keep"` or `"cancel"` when a call cannot background or the cap is reached.

Keeping `steerWork` internal while `defineHarness` stabilizes lets channels and evals validate real steering policies without locking in premature public API.

### How each foreground family detaches

- **Foreground workflow tools (`defineWorkflowTool({ execute })`):** The child `"use workflow"` run is already independent. Detaching does not interrupt the run; it moves the live run handle into `turn.detached`, emits `task.started`, and settles the foreground call with a handoff receipt. Subsequent `usage` and `outcome` messages flow automatically through the `<task_result>` and `eve__task_wait` pipeline.
- **`bash` (two-step `yieldSignal`):** On Vercel Workflow, mid-step steering crosses the `"use step"` boundary as a payload-less abort stream, so an inline `bash` invocation cannot inspect who steered mid-command. When a `steerWork` policy is active and the caller did not specify a short kill timeout, `bash` arms a non-killing `yieldSignal`. If steering arrives mid-command, `bash` claims the live PID (without killing the process group) and returns a foreground polling continuation; on the very next kernel tick, the runtime evaluates `steerWork` with full incoming principal context—producing identical `"background"`, `"keep"`, and `"cancel"` semantics on `FencedActor` and Vercel Workflow.
- **Code Mode (in-session detached batches):** When steered to `"background"`, the Code Mode continuation moves into `turn.detached` while any already-parked inner child batch (`bash`, child workflow, or open human approval already bound to this session) remains intact and routes its completion straight back to the detached owner:
  1. Settling the foreground receipt preserves child batches whose owner is alive in `turn.detached`.
  2. Completing a child batch resumes its detached owner to run the next QuickJS round.
  3. Interactions opened by a detached Code Mode owner carry its `taskId`, so open inner approvals never freeze the parent turn from replying to steering messages.
  4. When a fresh steering message arrives, the kernel schedules foreground model generation ahead of the next detached script round so the user receives an immediate response.

**Concurrency bound for detached Code Mode:** Async inner tools (`bash`, `defineWorkflowTool`, subagents) park their child batch and release the session lease immediately—later messages never wait on them. Only a synchronous inline HTTP/MCP `defineTool` shares the parent step slice while in flight, bounding blocking to at most _one_ currently running inline round before the model replies to the user.

<details>
<summary><strong>Concrete timeline: detached Code Mode with slow inline HTTP calls vs. async inner tools</strong></summary>

Suppose Alice's Code Mode script loops over 20 repositories:

- **With slow synchronous inline `defineTool` calls (~8s each):**
  - `t = 10s` (first steer, 2s into repo #2): repo #2 finishes at `t = 16s`; Code Mode detaches and the model replies immediately.
  - `t = 19s`: interim reply finishes; detached Code Mode starts repo #3 (`t = 19s → 27s`).
  - `t = 21s` (second steer): waits at most for repo #3 to return at `t = 27s` (6s), then foreground-first scheduling runs the model _before_ repo #4 starts—never blocking for the remaining 17 repos.
- **With async inner tools (`bash`, `defineWorkflowTool`, subagents):**
  - `t = 19s`: Code Mode dispatches the inner call, parks its child batch, and releases the session lease in milliseconds.
  - `t = 21s` (second steer): session is already parked, so the model runs immediately with **0s wait**.

</details>

### Multiplayer semantics and security

When another signed-in person steers an active turn with `turnPolicy: { mode: "steer", principal: "retain" }`, the turn's caller stays the original principal and `steeredBy` records the steering participant so new sensitive tool calls trigger Caller Identity Hold and `steered()` caller-only approvals.

To avoid breaking legitimate work that started _before_ steering, foreground continuations snapshot their dispatch-time authority (`current`, `initiator`, `steeredBy`) and carry that `authSnapshot` onto `turn.detached` upon detach:

- **Pre-steer work finishes under its dispatch-time `authSnapshot`**—including remaining rounds of a detached pre-steer Code Mode script, whose immutable JS source was generated before the steering message arrived and never sees it.
- **Every post-steer model step and newly emitted tool call runs under live `steeredBy`**, and detached task completion never clears `steeredBy`.

Three concrete Slack scenarios illustrate how this behaves in practice:

1. **Teammate adds context during Alice's test suite:** Alice starts `bash("pnpm test:integration")`. At `t = 15s`, Bob replies _"also check if PR #412 touches the auth test"_. Alice's test suite detaches under Alice's `authSnapshot` (`holdsTurn: true`); `steeredBy` becomes `[Bob]`; the agent replies immediately to Bob and checks PR #412 under live `steeredBy` (so any sensitive new call requires Alice's confirmation). When the tests finish, `<task_result>` delivers into the same held turn.
2. **Teammate asks a side question during Alice's 2-minute workflow:** Alice starts a migration dry-run `defineWorkflowTool({ execute })`. At `t = 40s`, Bob asks _"which region is staging in?"_. Instead of destroying Alice's dry-run, the workflow detaches, the agent answers Bob immediately, and the dry-run completes 80s later. (This also highlights why channel-level screening in Section 6 is valuable: filtering pure side-chat before it enters the turn avoids arming `steeredBy` unnecessarily.)
3. **Teammate asks to stop Alice's deploy:** Alice starts a staging deploy. At `t = 10s`, Bob says _"stop that deploy and deploy my branch instead"_. Detaching avoids silently destroying Alice's deploy before the model reads the thread, while `steeredBy = [Bob]` prevents Bob from launching a deploy of his branch under Alice's credentials. Notably, `eve__task_cancel` intentionally remains ungated under `steeredBy`: cancelling a running job in an emergency is useful, and stopping work does not spend credentials or disclose private data.

---

## 6. Active-turn visibility and channel-owned triage (`ActiveTurnSnapshot`)

### The channel gap today

In a Slack `onMessage` hook today, `ctx.isSubscribed()` only reports whether a session exists for the thread—not whether it has been idle for hours or is 4 seconds into Alice's active turn—and `ctx.resolveSession()` returns a command/stream handle with no lightweight way to inspect turn state. As a result, hooks either forward teammate chatter blindly into Alice's session or fetch Slack thread history and run an LLM classifier (`decide()`) on every unmentioned reply, including Alice's own immediate follow-ups.

### `ActiveTurnSnapshot` (server-side only)

`ActiveTurnSnapshot` adds a lightweight, read-only, strictly **server-side** inspection handle:

- **`session.getTurnState(): Promise<ActiveTurnSnapshot>`** on server `Session` handles.
- **`ctx.activeTurn(): Promise<ActiveTurnSnapshot | undefined>`** on bound channel session operations (inherited by Slack, Telegram, and other channels). It never creates a session: it returns `undefined` when no session owns the conversation, and `{ status: "idle" }` when a session exists with no active turn.
- Explicitly excluded from browser/client `SessionReader` and unauthenticated HTTP routes.

Every field is token-free and presentation-safe:

- `status`: `"idle" | "running" | "paused"`
- `turnId?`: active turn identifier
- `caller?: Principal | null`: verified `{ id, type, issuer? }` principal of the active turn's caller—reusing eve's existing token-free `Principal` type (never raw credentials or PII, while preserving `type` and `issuer` for multi-issuer safety; `Principal` intentionally omits `authenticator`, which remains enforced internally by kernel admission and `sameResponder`)
- `steeredBy?: readonly Principal[]`: verified principals who have already joined the active turn (distinguishing participants already in the turn from new arrivals, and giving classifiers accurate multi-user context)
- `waitingOn?`: open `"approval" | "question" | "sign_in" | "tasks"` waits
- `workingTasks?`: presentation-safe `{ id, tool, label? }` summaries (never tool arguments or outputs)
- `truncated?: true`: set if a bounded Workflow tail read could not reach `turn.started`

<details>
<summary><strong>Example: <code>ActiveTurnSnapshot</code> types and Slack <code>onMessage</code> fast-path</strong></summary>

```ts
export type ActiveTurnWaitKind = "approval" | "question" | "sign_in" | "tasks";

export interface ActiveTurnTaskSummary {
  readonly id: string;
  readonly tool: string;
  readonly label?: string;
}

export interface ActiveTurnSnapshot {
  readonly status: "idle" | "running" | "paused";
  readonly turnId?: string;
  readonly caller?: Principal | null;
  readonly steeredBy?: readonly Principal[];
  readonly waitingOn?: readonly ActiveTurnWaitKind[];
  readonly workingTasks?: readonly ActiveTurnTaskSummary[];
  readonly truncated?: true;
}
```

```ts
function sameCaller(
  caller: Principal | null | undefined,
  author: SessionAuthContext,
): boolean {
  return (
    caller != null &&
    caller.id === author.principalId &&
    caller.type === author.principalType &&
    (caller.issuer ?? "") === (author.issuer ?? "")
  );
}

async onMessage(ctx, message) {
  const author = await admitLinkedUser(ctx, message);
  if (!author) return null;

  const active = await ctx.activeTurn();

  // Active turn's own caller steers immediately:
  // zero Slack thread fetch, zero classifier call, zero steeredBy taint.
  if (active && active.status !== "idle" && sameCaller(active.caller, author)) {
    return {
      auth: author,
      status: "deferred",
      turnPolicy: { mode: "steer", principal: "retain" },
    };
  }

  // Everyone else (or idle sessions) screens in onMessage with accurate turn metadata;
  // pure side-chat returns null without touching the session or tainting steeredBy.
  const verdict = await screenUnmentionedReply(ctx, message, active);
  if (verdict === "ignore") return null;

  return {
    auth: author,
    status: "deferred",
    turnPolicy: { mode: "steer", principal: "retain" },
  };
}
```

</details>

### How hosts serve it without waking sessions

The session's durable state already records every fact `ActiveTurnSnapshot` needs—no new event types or sidecar storage tables are required:

- **`FencedActor` and `WorldActor`:** O(1) direct projection from `SessionRecord`—100% fresh and strictly non-waking.
- **Vercel Workflow:** Strictly non-waking bounded tail read over the session's durable event stream: read the last **64** durable lines, stepping back once to **512** lines if an active turn started earlier. Because live streaming tokens (`content.delta`, `call.input`) are ephemeral transport records rather than durable lines, each model+tool step emits only ~3–5 durable commit lines—so 64 lines covers ~12–15 steps and 512 lines covers ~100+ steps.

**Edge-case and race semantics:**

- **Tail overflow (>512 durable lines in one active turn on Workflow):** Returns `{ status: "running" | "paused", turnId, truncated: true }` with `caller: undefined`—never guessing a caller or claiming `"idle"`. In `onMessage`, the same-caller check evaluates `false` and falls through safely to normal screening.
- **TOCTOU races:** `activeTurn()` is strictly advisory. If a turn settles or switches caller between `ctx.activeTurn()` and `session.send()`, kernel admission remains the sole security authority for steering, Caller Identity Hold, and `steeredBy`.

### Channel-owned triage and `no_reply`

Because channel `onMessage` hooks receive `ctx.activeTurn()`, channels own pre-join screening of unmentioned teammate messages directly. Pure side-chat returns `null` without mutating turn history or arming `steeredBy`. If a channel posts a lightweight status note before joining the turn, it only has access to public `ActiveTurnSnapshot` metadata—never private turn history, unshared tool outputs, or caller credentials—so the privacy boundary holds by construction.

For turns that _do_ accept a steering message:

- When detached tasks are working, the kernel already holds the turn open even if the model calls `no_reply`, protecting backgrounded work automatically.
- When no tasks are working and another person steered (`steeredBy` non-empty), `no_reply`'s tool description explicitly instructs the model not to call `no_reply` just to dismiss another participant's side remark while the original caller's request still needs an answer—avoiding runtime refusals that could trap legitimate silent turns.

---

## 7. Boundaries and invariants

| Invariant                                   | Guarantee                                                                                                                                                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Zero fast-path tax**                      | Tools returning `{ done }` from `start` persist no continuation state and pay no extra storage round-trip.                                                                                                                                   |
| **No replay or deployment pinning in core** | Every transition executes once from explicit JSON state; new deploys resume cleanly without replay determinism rules.                                                                                                                        |
| **One fact, one home**                      | Foreground calls settle once with an immutable handoff receipt; live background runs live solely in `turn.detached`.                                                                                                                         |
| **Intent before effect**                    | Detachments, Code Mode batch journals, and held `serve` follow-up calls persist replay-safe state (including immutable per-call authorization context) before side effects.                                                                  |
| **Turn principal never changes**            | The turn's caller stays the original principal across steering, detachment, and task completion; detached pre-steer work keeps its dispatch-time `authSnapshot`, while every post-steer model step and new call runs under live `steeredBy`. |
| **Open person waits keep precedence**       | While an approval, question, or sign-in is open, another person's `"retain"` message queues rather than superseding the prompt; detached inner approvals carry `taskId` so they never freeze the parent turn.                                |
| **Server-only, advisory turn snapshots**    | `ActiveTurnSnapshot` carries only token-free `Principal` identity and safe task labels, stays off browser/client surfaces, never wakes a parked host, and never substitutes for kernel admission checks.                                     |
| **Safety below tools and harnesses**        | Tool approvals, responder authorization, output redaction/caps, and parent-child spend/auth inheritance remain enforced by the runtime floor across every transition.                                                                        |

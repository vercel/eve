---
issue: https://github.com/vercel/eve/pull/8081
status: draft
last_updated: "2026-12-19"
---

# Resumable tools: one state-machine primitive for eve

## 1. Why we need a better tool primitive

Today eve has three different ways a tool can run:

- **Ordinary tools** (`defineTool`): run inline in one invocation and return a result.
- **Workflow tools** (`defineWorkflowTool`): linear functions compiled with `"use workflow"` that suspend on timers, hooks, or human questions via replay.
- **Internal durable tools** (`defineDurableTool`): an internal wrapper that fakes replay on top of eve's continuation state machine.

This puts us in an awkward local minimum. Built-ins like `ask_question` and `sleep` have to be defined twice (once for Workflow World, once for core). `bash` background promotion relies on hidden symbols, return-value interceptors, and a hardcoded Workflow poller. And the internal durable-tool helper pays every complexity tax of replay—determinism rules, positional indices, fingerprint checks, deployment pinning—without even getting linear `"use workflow"` syntax.

Replay exists mainly so human authors don't have to model state explicitly. In practice, LLMs write explicit state machines effortlessly, and avoiding replay eliminates deployment pinning, nondeterminism bugs, and a lot of infra complexity.

### Two orthogonal axes

Discussions about tools often collapse two separate concepts into one:

- **Turn semantics (what the model sees):** does a call block the turn until it settles (execute), or return an immediate receipt so the model can keep talking and receive the result later without steering interruption (task)?
- **Compute lifecycle (what the host does):** does the call run in a single invocation, or can it spin down compute to zero while waiting on a timer, a human answer, an external hook, child tools, or a child session?

Both axes matter independently. `ask_question` and `sleep` block the turn, yet they still need to spin down compute for hours or days. `bash` starts foreground and detaches into a background task only if it runs long. Neither fits cleanly into "just background tasks" or "just replay".

---

## 2. The primitive: explicit resumable tools

Instead of replaying a function from line 1 on every wake-up, a resumable tool is an explicit state machine over JSON state. Each transition runs once and either finishes, parks compute on a typed wait, or detaches into a background task.

```ts
type ToolWait =
  | { readonly wakeAt: number }
  | { readonly ask: ToolQuestion }
  | { readonly hook: string }
  | { readonly callTools: readonly ToolCallRequest[] }
  | { readonly child: readonly string[]; readonly wakeAt?: number };

type ToolTransition<TState extends JsonValue, TOutput> =
  | { readonly done: TOutput }
  | { readonly wait: ToolWait; readonly state: TState }
  | {
      readonly detach: {
        readonly receipt: string;
        readonly wait?: ToolWait;
        readonly state: TState;
      };
    };

interface ResumableTool<TInput, TState extends JsonValue, TOutput> {
  readonly onSteer?: "cancel" | "keep";
  start(input: TInput, ctx: ToolContext): Promise<ToolTransition<TState, TOutput>>;
  resume(
    state: TState,
    event: ToolWakeEvent,
    ctx: ToolContext,
  ): Promise<ToolTransition<TState, TOutput>>;
  onCancel?(state: TState, ctx: ToolContext): Promise<TOutput | void> | TOutput | void;
}
```

There is no separate `mode: "execute" | "task"` option—all four tool shapes come from those three return variants:

- **Inline tool (`defineTool({ execute })`):** returns `{ done }` on the first step (zero continuation persisted).
- **Foreground checkpointed tool (`ask_question`, `sleep`):** returns `{ wait, state }`.
- **Always-background task:** `start` immediately returns `{ detach: { receipt, state } }` (omitting `wait` so the first background `resume` runs right away without blocking the turn).
- **Dynamic promotion (`bash`):** returns `{ done }` on the fast path, or `{ detach }` on the slow path.

Because detachment is decided at runtime, static `startsTasks` / `promotesToTask` metadata disappears too: `eve__task_wait` and `eve__task_cancel` simply activate as soon as a tool detaches (and stay sticky for cache stability).

### Ordinary `defineTool` is just sugar

An ordinary `defineTool({ execute })` is a 1-step resumable tool whose `start` always returns `{ done: await execute(input, ctx) }`.

The fast path stays zero-cost: whenever `start` returns `{ done }` directly, no continuation record is written to storage. Checkpointing and wake scheduling only engage the moment a transition returns `{ wait }` or `{ detach }`.

---

## 3. What collapses onto this

### Built-ins written once

`ask_question` and `sleep` stop having separate core and Workflow definitions. Each becomes ~10 lines that run identically everywhere:

```ts
export const askQuestion = defineTool({
  description: "...",
  inputSchema: ASK_QUESTION_SCHEMA,
  async start(input) {
    return { wait: { ask: buildQuestion(input) }, state: null };
  },
  async resume(_state, event) {
    return { done: formatAnswer(event.answer) };
  },
});

export const sleep = defineTool({
  description: "...",
  inputSchema: SLEEP_SCHEMA,
  async start(input, ctx) {
    const wakeAt = ctx.now() + input.seconds * 1000;
    return { wait: { wakeAt }, state: { startedAt: ctx.now() } };
  },
  async resume(state, _event, ctx) {
    return { done: { sleptMs: ctx.now() - state.startedAt } };
  },
});
```

### Dynamic `bash` promotion (and any user tool)

`bash` runs the command for up to its yield window. If it finishes in time, `start` returns `{ done }`. If it is still running, `start` returns `{ detach }` with `{ pid, outputDirectory }` as state; `resume` checks completion and re-parks until done; `onCancel` kills the pid.

```ts
export const bash = defineTool({
  description: "Run a shell command in the workspace.",
  inputSchema: BASH_INPUT_SCHEMA,
  async start(input, ctx) {
    const res = await runInSandbox(await ctx.getSandbox(), input);
    if (res.status === "completed") return { done: res };
    return {
      detach: {
        receipt: `Still running (pid ${res.pid}); continuing in background.`,
        wait: { wakeAt: ctx.now() + 2_000 },
        state: { pid: res.pid, outputDirectory: res.outputDirectory },
      },
    };
  },
  async resume(state, _event, ctx) {
    const res = await pollSandboxCommand(await ctx.getSandbox(), state);
    if (res.status === "completed") return { done: res };
    return { wait: { wakeAt: ctx.now() + 5_000 }, state };
  },
  async onCancel(state, ctx) {
    await killSandboxCommand(await ctx.getSandbox(), state.pid);
  },
});
```

That deletes the private promotion symbol, return-value interceptors, projection-skip WeakSet, and hardcoded Workflow poller—and lets any user tool (`deploy_preview`, `run_sql`, `ci_build`) dynamically promote to a background task on every runtime.

### Code mode

QuickJS is the only thing in eve that actually needs replay (because JS call frames are not serializable). Instead of forcing a replay engine onto every tool in core, code mode becomes a single resumable tool that stores its own batch log in state and replays QuickJS internally.

### Subagents and background steering

A background subagent is just a child session. Pairing resumable tools with a narrow runtime-owned `ctx.sessions` port (`open`, `send`, `cancel`, `close`, `status`) removes host-layer subagent forks: stock eve's `<subagent>` tools and `fx`'s persistent named subagents both become plain `defineHarness` layers while auth inheritance, spend roll-up, cascading cleanup, and monotonic approval relay (`relayApprovals: "human" | "parent"`) stay enforced by the runtime floor.

<details>
<summary><strong>Example: persistent named subagents in pure <code>defineHarness</code></strong></summary>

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

    subagent_wait: defineTool({
      description: "Wait for any running subagent to finish or request approval.",
      inputSchema: WAIT_SCHEMA,
      async start({ names, timeoutSeconds }, ctx) {
        const ready = await ctx.sessions.ready(names);
        if (ready.length > 0) return { done: ready };
        return {
          wait: {
            child: names,
            wakeAt: timeoutSeconds ? ctx.now() + timeoutSeconds * 1_000 : undefined,
          },
          state: { names },
        };
      },
      async resume(_state, event) {
        return { done: event.childEvents };
      },
    }),

    subagent_stop: defineTool({
      description: "Cancel a subagent's active turn without closing it.",
      inputSchema: STOP_SCHEMA,
      async execute({ name }, ctx) {
        await ctx.sessions.cancel(name);
        return { stopped: true, name };
      },
    }),
  },
});
```

</details>

<details>
<summary><strong>How steering interacts with resumable tools</strong></summary>

There is only one session-steering mechanism in eve—the normal `session.send()` path:

- **Foreground resumable tools (`{ wait }`):** declare `onSteer: "cancel" | "keep"` (default `"cancel"`). On `"cancel"`, a steering message withdraws the active wait, runs `onCancel(state)` if defined, settles the call as interrupted, and feeds the message into the next model step. On `"keep"`, the current wait finishes first.
- **Detached background tasks (`{ detach }`):** immune to session steering. The user can keep steering the main session while detached jobs keep running; only explicit cancellation (`eve__task_cancel` → `onCancel`) or closing the session stops them.
- **Steering a background subagent:** `ctx.sessions.send(name, message)` is just normal `session.send()` on that child session, applying the exact same rules above to the child (starting a turn if idle, or steering its active turn without disturbing its detached tasks). `ctx.sessions` is a normal runtime port—no more privileged than `ctx.getSandbox()` or `ctx.getToken()`.
- **Stateful non-LLM background tools (replacing `serve`):** passive jobs like detached `bash` are only waited on or cancelled. Stateful workers (a REPL or persistent browser) can accept follow-up calls addressed to their `taskId`, waking `resume(state, { kind: "call", input })` to update state or reply.

</details>

---

## 4. How hosts run it (and what happens to `defineWorkflowTool`)

```text
One tool definition (defineTool / resumable state machine)
  │
  ├── FencedActor / WorldActor / browser / Node
  │     Runs start/resume natively via eve's continuation table + queue timers & hooks
  │     (zero replay, zero compiler, zero deployment pinning)
  │
  └── Legacy Workflow World (until Phase 2 convergence)
        Runs via one tiny pre-built generic workflow:
          start -> while ("wait") { sleep | ask | hook } -> resume -> done
```

`defineWorkflowTool` becomes a narrow opt-in adapter rather than a core pillar. Existing `"use workflow"` tools keep working for backward compatibility and for authors who specifically want linear workflow syntax. From core's side, a Workflow tool is itself just a 1-transition resumable driver: `start` launches the Workflow run and returns `{ wait: { hook: runId }, state: { runId } }`, and `resume` settles when the run finishes or relays an ask.

---

## 5. Boundaries and invariants

- **Zero fast-path tax:** tools that return `{ done }` from `start` persist no continuation state and pay no extra storage round-trip.
- **No replay or deployment pinning in core:** each transition executes once from explicit JSON state; new deploys resume cleanly as long as state stays backward-compatible.
- **Single-transition compute still obeys host limits:** checkpointing solves waiting and multi-step orchestration across cold starts; long CPU work still runs in a sandbox or external worker.
- **Safety stays below tools and harnesses:** tool approvals, responder authorization, output caps, and parent-child spend/auth inheritance remain enforced by the runtime floor across every transition.

---

## 6. Estimated code reduction

Based on current production line counts in `packages/eve/src/`:

| Area                                                                                                   |          Today |          After |    Net deleted |
| ------------------------------------------------------------------------------------------------------ | -------------: | -------------: | -------------: |
| Fake-replay durable layer (`durable-tools.ts`, `execution/durable/*`)                                  |     ~1,940 LoC |       ~400 LoC | **~1,540 LoC** |
| `bash` promotion plumbing & Workflow task poller (`task-handoff.ts`, `workflow/tasks/*`, interceptors) |       ~750 LoC |       ~100 LoC |   **~650 LoC** |
| Duplicate built-in definitions (`ask_question`, `sleep`, workflow wrappers)                            |       ~350 LoC |       ~100 LoC |   **~250 LoC** |
| Parallel core + Workflow subagent stacks (`core-subagents.ts` + `workflow/subagents/*`)                |     ~2,370 LoC |       ~850 LoC | **~1,520 LoC** |
| **Immediate total (keeping `defineWorkflowTool` intact)**                                              | **~5,410 LoC** | **~1,450 LoC** | **~3,960 LoC** |

Longer term, once Workflow World converges onto the same actor runtime and `defineWorkflowTool` shrinks to a thin opt-in adapter over the 3,100-line `execution/tools/workflow/` + `hosts/workflow/tools/` subsystem, another **~2,000–2,800 LoC** comes off on top of that (roughly **~6,000+ net production LoC** deleted in total).

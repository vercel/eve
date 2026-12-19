---
issue: https://github.com/vercel/eve/stack/8058
status: proposed
last_updated: "2026-12-19"
---

# Unified tool, subagent, and background-task surface across core, embedded, and cloud eve

Stack [#8058](https://github.com/vercel/eve/stack/8058) converged eve's behavioral policies onto `defineHarness` and unified compiled and inline server setup onto `AgentPlan`. Before [#7734](https://github.com/vercel/eve/pull/7734) publishes `eve/experimental/agent` (and `/browser`), one public contract remains fragmented: **which tools an agent receives by default, how subagents and background tasks are invoked and awaited, and how durable tools work across hosts.**

Moving an agent between `@eve/core`, `eve/experimental/agent` (server or browser), and full compiled `eve` must never silently add, strip, rename, or change the semantics of its tools.

## Current divergences at the tip of `#7734`

| Surface                                         | Full / compiled `eve`                                                                                                                                    | Core & embedded (`#7734`)                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`defaultTools` (default `true`)**             | `bash`, `read_file`, `write_file`, `edit_file`, `web_fetch`, `web_search` (+ root self-delegation `agent`). Explicitly **no** `ask_question` or `sleep`. | Core injects `ask_question` + `sleep` (`defaultToolsHarness`). Server inline also injects `bash`, `edit_file`, `glob`, `grep`, `read_file`, `write_file` when `sandbox` is set. `loadAgent()` inherits core's `defaultTools`, silently adding `ask_question` and `sleep` to compiled agents that did not author them. |
| **Named subagents**                             | One first-class tool per subagent (`researcher`, `reviewer`), supporting `tool: true \| false \| "deferred"` and native per-tool approval.               | Multiplexed behind a single `agent({ target, prompt, background? })` tool; `tool: "deferred"` throws; `loadAgent()` strips compiled subagent tools and wraps approval with a `toolName`-rewriting shim.                                                                                                               |
| **Self-delegation (`agent`)**                   | Root default `tools/agent.ts` spawns a fresh copy of self.                                                                                               | Stripped during `loadAgent()` lowering because `agent` is taken by the named-subagent multiplexer.                                                                                                                                                                                                                    |
| **Background task control**                     | `eve__task_wait({ timeoutSeconds? })` (multi-task fan-in) and `eve__task_cancel({ taskId })` via `backgroundTasksHarness` reading `ctx.tasks`.           | Unprefixed `task_wait({ taskId })` (single-task wait) and `task_cancel({ taskId })` via `subagentToolsHarness` reading private `tasks:<sessionId>` storage — mounted beside `backgroundTasksHarness` in `AgentPlan`.                                                                                                  |
| **Durable built-ins (`ask_question`, `sleep`)** | `eve/tools/ask_question` and `eve/tools/sleep` authored with `defineWorkflowTool` (requires Workflow compiler).                                          | Cloned in `embed/default-tools.ts` with `defineBuiltinDurableTool` and slightly different input schemas.                                                                                                                                                                                                              |
| **Browser runtime**                             | N/A                                                                                                                                                      | `eve/experimental/agent/browser` lowers via `blueprint.ts` directly to `CoreAgentInput`, bypassing `AgentPlan` (so deferred tools never get `eve__search` / `eve__tool`).                                                                                                                                             |

## Naming and ownership boundary

Every tool in eve belongs to exactly one of two categories, with one naming rule across every runtime:

1. **Harness tools (`eve__*` prefix)** — framework-owned orchestration mechanics injected lazily by harness layers only when the agent's active capabilities require them. Prefixed so they never collide with authored tools:
   - **Directory:** `eve__search`, `eve__tool` (`directoryHarness`)
   - **Skills:** `eve__skill` (`skillsHarness`)
   - **Subscriptions:** `eve__subscribe`, `eve__subscription_stop` (`subscriptionsHarness`)
   - **Background tasks:** `eve__task_wait`, `eve__task_cancel` (`backgroundTasksHarness`)
2. **Capability tools (unprefixed)** — domain, workspace, interaction, and delegation tools that an author explicitly defines, imports, or opts into via one consistent `defaultTools` preset:
   - **Durable interaction & timing:** `ask_question`, `sleep`, `no_reply`
   - **Workspace & web:** `bash`, `read_file`, `write_file`, `edit_file`, `glob`, `grep`, `web_fetch`, `web_search`
   - **Delegation:** one tool per named subagent (`researcher`, `reviewer`), plus `agent` for self-delegation

Unprefixed `task_wait` and `task_cancel` are retired.

## Data flow and substrate boundary

```text
Authoring APIs (identical across hosts)
  ├── Ordinary tools          defineTool(...)
  ├── Portable durable tools  defineDurableTool(...)      ← built-ins (ask_question, sleep, code_mode, subagents)
  │                             (inline continuations + background task mode, zero compiler transform)
  └── Cloud workflow tools    defineWorkflowTool(...)     ← arbitrary JS durable workflows (execute / task / serve)
                                        │
                                        ▼
Unified Kernel & Session Projection (host-independent)
  ├── Inline durable waits    CallReceipt + ContinuationWait (alarm / ask / child / steer / cancel)
  └── Background tasks        view.tasks → ctx.tasks (working / idle / settled, fan-in wake)
                                        │
                                        ▼
Harness Policy Layers (AgentPlan, composable via defineHarness)
  ├── directoryHarness        → eve__search, eve__tool        (when deferred tools / connections / searchable skills exist)
  ├── skillsHarness           → eve__skill                    (when skills exist)
  ├── subscriptionsHarness    → eve__subscribe, eve__subscription_stop (when subscription sources exist)
  └── backgroundTasksHarness  → eve__task_wait, eve__task_cancel + status notes (when any tool starts tasks or tasks exist)
                                        │
                                        ▼
Hosts (SessionStorage / FencedActor · WorldActor · Workflow World)
```

## Proposed authoring API and semantics

### 1. Zero default capability tools in `@eve/core`; portable `eve/tools/*`

`createCoreAgent()` mounts `defaultCoreHarness` (recovery, compaction, continuation, structured output, prompt caching) and **no default capability tools**. `defaultToolsHarness` and `embed/default-tools.ts` are removed.

Provided durable tools (`eve/tools/ask_question`, `eve/tools/sleep`, `eve/tools/no_reply`) are implemented once on the host-agnostic durable-tool primitive (`defineDurableTool`) with one schema and one description. Authors opt into them identically in every runtime:

```ts
// Works identically in agent/tools/, eve/experimental/agent, eve/experimental/agent/browser, and @eve/core
import { createAgent } from "eve/experimental/agent";
import { askQuestion } from "eve/tools/ask_question";
import { sleep } from "eve/tools/sleep";

const agent = createAgent({
  model: "anthropic/claude-sonnet-4.6",
  tools: { ask_question: askQuestion, sleep },
});
```

### 2. One subagent and background-task model

- **Named subagents are first-class tools.** Declaring `subagents: { researcher, reviewer }` exposes tools named `researcher` and `reviewer` with the same input contract, `tool: true | false | "deferred"` visibility (served by `directoryHarness`), and native per-tool approval — eliminating the `agent({ target })` multiplexer and `wrapCompiledSubagentApproval`.
- **Self-delegation keeps `agent`.** Importing `eve/tools/agent` (or using compiled eve's root default) works in embedded and compiled runtimes without colliding with named subagents.
- **One task table, one wait/cancel surface.** Background subagent launches and background durable tools write into the session's task projection (`view.tasks` / `ctx.tasks`) instead of an isolated KV blob. `backgroundTasksHarness` then handles task status notes, guidance, and tools identically across hosts:
  - `eve__task_wait({ timeoutSeconds? })` performs **multi-task fan-in**, waking as soon as any active background task completes or delivers, enabling true parallel orchestration.
  - `eve__task_cancel({ taskId })` cancels any active background task (subagent or durable task).
- **Custom multi-agent UX stays a harness choice.** Bare core (`createBareCoreAgent`) exposes no subagent or task tools; harnesses like `fx` continue to build custom delegation surfaces (e.g., persistent named subagents) on `defineHarness` + child actor runtimes.

### 3. Shared execution contract between `defineWorkflowTool` and `defineDurableTool`

`defineWorkflowTool` (`execute`, `task`, `serve`) remains the high-ergonomics cloud authoring API for apps running with the Workflow compiler (arbitrary JS control flow, `Promise.all`, long-lived `serve` loops).

`defineDurableTool` is the compiler-free durable substrate underneath (`ctx.step`, `ctx.sleep`, `ctx.ask`, `ctx.callTools`, `ctx.cursor`, `onCancel`), extended with a **background `task` mode** (`startsTasks: true` / `promotesToTask: true`) so embedded agents can also author non-subagent parallel background tools without requiring `"use workflow"`.

Both authoring forms lower to the same kernel continuation and session task contracts, so:

- `backgroundTasksHarness` automatically activates `eve__task_wait` / `eve__task_cancel` for either form.
- Approval, responder attribution, steer/cancel policies, usage attribution, and event stream projections are identical.
- All framework-provided durable tools (`ask_question`, `sleep`, subagents, `code_mode`) sit on the portable substrate so they run in browsers, Node, `vercel()`, and full Workflow deployments without forks.

### 4. Consistent `defaultTools` across tiers

| Tier                   | Entry point                                                | Default capability tools (`defaultTools !== false`)                                                          | Harness (`eve__*`) tools                                                                                                                 |
| ---------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Bare core**          | `createBareCoreAgent` (`eve/internal/core/bare`)           | None                                                                                                         | None                                                                                                                                     |
| **Core**               | `createCoreAgent` (`@eve/core`)                            | None (`defaultCoreHarness` policies only)                                                                    | Only harnesses explicitly mounted                                                                                                        |
| **Embedded (browser)** | `createAgent` (`eve/experimental/agent/browser`)           | None                                                                                                         | Lazy `AgentPlan` harnesses: `eve__search` / `eve__tool` (deferred tools), `eve__task_wait` / `eve__task_cancel` (subagents / task tools) |
| **Embedded (server)**  | `createAgent` (`eve/experimental/agent`)                   | None without `sandbox`; with `sandbox`, the **same** reconciled default sandbox tool set as filesystem `eve` | Lazy `AgentPlan` harnesses (`directory`, `skills`, `subscriptions`, `backgroundTasks`)                                                   |
| **Full / cloud `eve`** | `agent/` directory (`eve dev` / `eve start` / `loadAgent`) | Same default sandbox/web tools (+ root `agent` self-delegation), opt-out via `defaultTools: false`           | Exact same `AgentPlan` harnesses                                                                                                         |

Specifically:

- Reconcile `DEFAULT_TOOLS` (`framework/sources/default-tools.ts`) and `DEFAULT_SANDBOX_TOOLS` (`hosts/runtime/inline-sandbox.ts`) into one shared sandbox tool list (resolving the `glob`/`grep` vs `web_fetch`/`web_search` split cleanly by separating sandbox tools from web tools).
- Route `eve/experimental/agent/browser` through the same browser-safe `AgentPlan` policy assembly (`directory` + `backgroundTasks`) instead of bypassing it in `blueprint.ts`.
- `createAgent(await loadAgent("./agent"))` preserves the compiled agent's exact tool table — no silent additions (`ask_question`, `sleep`) and no silent removals (`agent`, named subagent tools).

## Invariants

1. **No tool renames across hosts.** Any tool name seen by the model in compiled `eve` has the exact same name, input schema, and semantics in `eve/experimental/agent` and `@eve/core`.
2. **One prefix rule.** Every framework-injected harness tool uses `eve__*`; capability tools never use `eve__*`, and harness tools are never exposed unprefixed.
3. **Core injects zero capability tools.** `createCoreAgent()` never adds `ask_question`, `sleep`, or any other unprefixed capability tool unless the caller passes it in `tools` or mounts a harness that provides it.
4. **One definition per provided durable tool.** `eve/tools/ask_question` and `eve/tools/sleep` each have a single schema and portable implementation that executes on fenced storage, `WorldActor`, and Workflow World.
5. **Single task authority.** All background work (subagents, durable task tools, workflow task tools) settles through `view.tasks` / `ctx.tasks` and is controlled through `eve__task_wait` (multi-task fan-in) and `eve__task_cancel`.
6. **Compiled parity in `loadAgent()`.** Loading a filesystem agent into `eve/experimental/agent` neither adds nor drops tools relative to running that same `agent/` directory in `eve dev` / `eve start`.

## Rollout boundary relative to `#7734`

- **Must land before `#7734` publishes `eve/experimental/agent`:** removing `defaultToolsHarness` (`ask_question`, `sleep`) from `createCoreAgent()`, making `eve/tools/ask_question` and `eve/tools/sleep` portable, and replacing core's `agent({ target })` / `task_wait` / `task_cancel` with named subagent tools + `ctx.tasks` / `eve__task_wait` / `eve__task_cancel`. Changing those after publishing `eve/experimental/agent` would break the public embedded contract.
- **Can follow immediately after:** general background `task` mode on `defineDurableTool`, browser `AgentPlan` convergence for `directoryHarness`/`backgroundTasksHarness`, and reconciling the sandbox vs. web default tool presets.

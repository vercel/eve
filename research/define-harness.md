---
issue: https://github.com/vercel/eve/pull/7074
status: in-progress
last_updated: "2026-12-06"
---

# `defineHarness`: composable turn harnesses over eve's sealed kernel

## Goals

1. **One escape hatch for customizing how eve runs a turn.** Today, adding custom compaction, a new system prompt layout, per-participant tool filtering, per-step model routing, or per-turn context requires either a new top-level `defineX` API or internal framework changes. `defineHarness()` gives authors one stackable `(ctx, below)` abstraction over eve's defaults — or a way to opt out of eve's built-in defaults with `extends: false`.
2. **Keep eve's safety, durability, and protocol guarantees sealed.** Even when a harness heavily customizes or replaces eve's defaults, it cannot bypass tool approvals, alter who is acting in the session, skip approval version checks, break history invariants, or emit invalid session stream events. Any client or channel that works with stock eve keeps working unchanged.

## Why today's boundaries get in the way

At its simplest, an agent harness is a loop:

```ts
while (true) {
  const response = await callModel({ model, system, tools, history });
  history.push(...response.messages);
  if (response.toolCalls.length === 0) return response.text;
  for (const call of response.toolCalls) history.push(await runTool(call));
}
```

Everything an author might want to customize in that loop comes down to two questions: **what goes into each model call** (model, system prompt, tools, per-turn context, history), and **what happens next** (call the model again, run a tool, compact history, settle, or fail).

Without a unified harness layer, each customization turns into a bespoke surface:

- `defineMemory` had to be wired into internal prompt assembly so it could pin recalled messages right before a turn's input for prompt caching — something no other user feature could do.
- Custom compaction risked pulling provider-specific wire quirks, model-tagging generics, and custom fallback configs up onto `defineAgent`.
- Extensions have to scatter turn-time behavior across separate dynamic instruction files and hooks.

At the same time, handing the raw loop to user code or delegating the whole session to an external CLI wrapper (such as AI SDK's `HarnessAgent`, which runs a Claude Code or Codex binary inside a sandbox) gives up the properties eve exists for: durable pause and resume across deploys and multi-day human approvals, multiplayer channels, per-user OAuth/MCP connections, and kernel-enforced approval gates.

## How the layers fit together

eve separates four independent concerns above a sealed kernel:

```text
Agent (defineAgent)  — identity, capabilities, policies/limits, harness, platform
  ├── Capabilities   — instructions, tools, skills, connections, memory, channels, subagents
  ├── Harness        — turn policy & model-call shaping (defineHarness, stackable)
  ├── Extensions     — reusable packages of capabilities (+ future harness layers)
  └── Platform       — compute & durability substrate (Vercel Workflow, KV store, in-memory)
        ▼
Sealed Kernel        — durable event log, auth & principals, approvals, tool versions, history checks
```

- **Agent (`defineAgent`)** is what you build and deploy: what the agent has (tools, instructions, skills, connections, channels) and its security and cost policies (approvals, auth, limits).
- **Harness (`defineHarness`)** defines how turns run. Every agent runs on eve's built-in harness by default; `defineHarness()` layers `(ctx, below)` overrides on top, or replaces eve's built-in defaults with `extends: false`.
- **Platform** defines where the agent runs and persists state (Vercel Workflow, a KV store, in-process memory, sandboxes, schedules). Swapping the platform does not change how a harness behaves.
- **Sealed kernel** enforces the invariants underneath every harness: durable event commits, user identity and OAuth, tool approvals, tool-version checks, and compaction history checks.

Tools, instructions, and models appear on both `defineAgent` and `defineHarness` because they play different roles: `defineAgent` (and `agent/` files) declares the agent's base capabilities, while `defineHarness` shapes them at turn time — filtering or deferring tools per user, reordering prompt sections, routing models, or bundling a harness-specific tool alongside the turn logic that uses it. At runtime, the agent's own declarations are what `below()` returns at the bottom of the stack.

## The `defineHarness` contract (v0 — #7074)

v0 ships under `eve/experimental/harness` and attaches via `defineAgent({ experimental: { harness } })` so we can validate the API before reserving a filesystem convention (`agent/harness.ts`).

```ts
import { defineAgent } from "eve";
import { defineHarness } from "eve/experimental/harness";
import { defineTool } from "eve/tools";

export default defineAgent({
  model: "anthropic/claude-sonnet-4.6",
  experimental: {
    harness: defineHarness({
      instructions: async (_ctx, below) => [...(await below()), "Stay brief."],
      tools: async (_ctx, below) => {
        const all = await below();
        return {
          ...all,
          ping: defineTool({
            description: "Health check.",
            inputSchema: {},
            execute: async () => ({ ok: true }),
          }),
        };
      },
      context: async (_ctx, below) => [
        ...(await below()),
        { role: "user", content: "Per-turn anchored context." },
      ],
      model: async (_ctx, below) => below(),
      request: async (_ctx, below) => below(),
      compact: async (_ctx, below) => below(),
      on: {
        "turn.settled": async (_event, _ctx) => {},
      },
    }),
  },
});
```

`defineHarness()` accepts a single layer, another `Harness`, or an array of them (outermost first; nested harnesses flatten in place). Every stage is optional — an omitted stage delegates to the layer below. Every function stage takes `(ctx, below)` where `below()` is lazy and memoized: if an outer layer returns a result without calling `below()`, lower layers do not run.

A layer can set `name` to replace a lower layer of the same name in place, `disable` to drop named lower layers, and `use` to compose child harnesses directly beneath it. eve's built-in policies ship as named layers in `defaultEveHarness` (`eve/retry`, `eve/compaction`, `eve/text-answers`, and others), composed beneath every user harness. Setting `extends: false` on the last layer drops `defaultEveHarness`, eve's background-task tools and instructions, the workspace prompt section, and framework tools, while keeping the agent's own authored tools, instructions, connections, skills, hooks, and approvals flowing into `below()`.

### v0 stages

| Stage          | When it runs                                                                 | Context                           | Bottom of `below()`                                            | Persisted                            |
| -------------- | ---------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------- | ------------------------------------ |
| `instructions` | Each model step                                                              | `HarnessContext`                  | Agent + eve system prompt sections                             | No                                   |
| `tools`        | Each model step                                                              | `HarnessContext`                  | Agent + eve tools and connections                              | No                                   |
| `context`      | Once when a turn starts                                                      | `HarnessContext`                  | Lower anchored context (e.g. memory)                           | Yes (per turn, pruned on compaction) |
| `model`        | When resolving the step's model                                              | `Omit<HarnessContext, "harness">` | Agent's configured `model`                                     | Yes (for the step)                   |
| `request`      | Every model call attempt (including retries)                                 | `HarnessContext`                  | Assembled `{ instructions, messages, tools, providerOptions }` | No (ephemeral)                       |
| `compact`      | Before each model call and on `session.compact()`                            | `CompactionContext`               | eve's built-in compaction                                      | Yes (rewrites history)               |
| `next`         | On turn input, after each model step and harness call, and when tasks finish | `HarnessNextContext`              | eve's default turn decision                                    | Yes (continuation counts and tags)   |
| `on`           | After session events commit                                                  | `Omit<HarnessContext, "harness">` | None (all matching handlers run)                               | No                                   |

Key semantics per stage:

- **`instructions`**: accepts either a string to append or a function over the ordered prompt sections. Reordering or editing sections preserves which sections stay in the cached system prefix vs. uncached trailing sections.
- **`tools`**: accepts either a map of `defineTool()` entries to add, or a function that can filter, reorder, toggle `deferred`, edit `description`, and add new `defineTool()` entries in one pass. Name collisions with tools from `below()` throw so an outer layer cannot silently replace a gated tool. Configured connections appear in `below()` with `deferred: true`, so returning `{}` or an allowlist filters connections alongside named tools.
- **`context`**: returns messages anchored right before that turn's user input on every call, preserving prompt caching across steps. Binary attachments (`Uint8Array` / `ArrayBuffer`) stay intact across persistence, and retained entries are dropped once their turn is compacted away.
- **`model`**: returns a gateway model ID, a `defineModel()` handle, or a selection object (`{ model, reasoning, modelContextWindowTokens, modelOptions }`). Option-only updates preserve the underlying provider model, and `ctx.harness` is omitted because model selection runs before tools and instructions are evaluated.
- **`request`**: shapes `{ instructions, messages, tools, providerOptions }` for a single attempt without mutating recorded history. It sees only tools offered directly to the model (not deferred tools, unless `eve__tool` itself is removed), always keeps the reply tool, and rejects adding new tools. Provider cache breakpoints and `maxOutputTokens` budgeting are computed after `request` runs.
- **`compact`**: shares the `CompactionStrategy` / `CompactionContext` contract from `eve/experimental/compaction` (calibrated `tokens`, `fixedTokens`, `estimate()`, `requested`, `overflow`, `model`, `call()`). Composes outermost-first over eve's built-in compaction.
- **`next`**: decides what the turn does next (`model | call | settle | fail | wait`), with per-layer continuation counts and tagged tool calls; a turn fails with `HARNESS_LOOP_LIMIT` after 25 loop steps.
- **`on`**: post-commit event listeners keyed by event type. Matching handlers across every layer run independently without wrapping each other.

### What stays sealed in the kernel

- **Tool approvals and version checks:** Tools added in the `tools` stage carry a declaration version digest, and editing an existing tool's `description` in `tools` updates its version, so a pending human approval cannot execute a tool whose `tools`-stage definition changed while waiting.
- **Connection allowlists:** Filtering out a connection in `tools` removes it from both tool search (`eve__search`, including unknown-namespace errors) and indirect invocation (`eve__tool`).
- **Per-call `request` exclusions:** A tool removed in `request` cannot be called during that attempt — not directly, not indirectly through `eve__tool` (while remaining deferred and connection tools stay callable with arguments), and not from a foreground workflow program (including runs resumed after approval).
- **History invariants:** Whatever `compact` returns is validated by kernel history checks (valid message kinds, paired tool calls/results, context-window fit) before committing.

## What this enables in practice

A reusable harness that restricts non-admin participants to read-only tools and lowers the compaction threshold:

```ts
import { defineHarness } from "eve/experimental/harness";

export const readOnlyHarness = defineHarness({
  tools: async (ctx, below) => {
    const all = await below();
    if (ctx.session.auth.current?.attributes?.role === "admin") return all;
    return Object.fromEntries(
      Object.entries(all).filter(([name]) => name.startsWith("read_") || name === "search"),
    );
  },
  compact: async (ctx, below) => {
    const window = ctx.model.contextWindowTokens;
    if (!ctx.requested && !ctx.overflow && (window === undefined || ctx.tokens < 0.7 * window)) {
      return undefined;
    }
    return await below();
  },
});
```

With `extends: false`, someone can also package a standalone coding harness (for example, bringing the system prompt, tool schemas, truncated-output handles, and compaction style of a terminal coding agent like `fx` or `pi`) as a `defineHarness()` module while keeping eve's durability, channels, OAuth, and approvals.

## Durability model

Harness callbacks do not need a separate state or memo API on `HarnessContext`. Durability is already covered by three existing eve primitives:

1. **Automatic stage persistence (`context`, `model`):** eve stores per-turn context and model decisions with the session automatically.
2. **Mutable harness state (`defineState`):** `defineState(name, initial)` from `eve/context` provides typed, durable session state shared across every harness stage and companion tool — surviving step boundaries, deploys, and compaction, with automatic per-mount isolation for extensions.
3. **Durable work inside tools:** Expensive, side-effectful, or waiting operations belong in durable tools (`defineWorkflowTool` today, and plain `defineTool` once portable `ctx.step` / `ctx.ask` / `ctx.sleep` / `ctx.hook` / `ctx.agent` primitives land).

## Rollout plan

1. **v0 (#7074 — shipped, experimental):** `eve/experimental/harness` and `defineAgent({ experimental: { harness } })` with `instructions`, `tools`, `context`, `model`, `request`, `compact`, `on`, `extends: false`, `name`/`use`/`disable` composition, and eve's defaults as named layers in `defaultEveHarness`.
2. **Loop control (`next` — #7187 — shipped, experimental):** `next` (`model | call | settle | fail | wait`) with per-layer continuation counts and tagged tool calls so slash commands, runbooks, and critic loops compose safely.
3. **Compaction convergence (shipped):** Use `experimental.harness: defineHarness({ compact })` in `defineAgent`. The `experimental.compaction` option is retired.
4. **Admission (`admit`) and graduation:** Add `admit` for filtering multiplayer messages before they enter a turn, promote to `agent/harness.ts` and `defineExtension({ harness })` (moving `eve/extensions/code` onto it), and fold hook turn-continuation into `next`.

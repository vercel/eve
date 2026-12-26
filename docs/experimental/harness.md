---
title: "Harness"
description: "Compose experimental harness layers around an eve agent's turn loop to customize compaction, step limits, prompt caching, structured output, recovery, and event observation."
related:
  - /docs/agent-config
  - /docs/concepts/default-harness
  - /docs/concepts/execution-model-and-durability
  - /docs/concepts/state
---

`eve/experimental/harness` exposes the composable layer primitives that run eve's turn loop. Mount a harness in `agent.ts` with `experimental.harness` to wrap, selectively replace, or disable eve's operational defaults—such as compaction, step limits, retries, structured output enforcement, and prompt-cache shaping—without rewriting your agent's tools or safety controls.

This API is experimental and may change or be removed in any release. Setting `experimental.harness` keeps `agent.ts` loaded at runtime; see [Authored module lifecycle](/docs/reference/typescript-api#authored-module-lifecycle).

## Mount a harness

Pass a `HarnessMount` to `defineAgent({ experimental: { harness } })`:

| Mount form             | Behavior                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `harness` (`Harness`)  | Wraps eve's default operational harness stack outermost, so your stages run first and can delegate to defaults with `below()`.        |
| `{ replace: harness }` | Replaces eve's default operational harness stack with `harness`. Include `defaultCoreHarness` or built-in layers via `use` if needed. |
| `false`                | Disables eve's default operational harness stack (no automatic compaction, retries, continuation, or cache shaping).                  |

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import {
  createMaxStepsHarness,
  defineHarness,
  referenceCompaction,
} from "eve/experimental/harness";

const customHarness = defineHarness({
  use: [
    referenceCompaction({ ensureSandbox: true }),
    createMaxStepsHarness(25, { onExceed: "wrapUp" }),
  ],
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    harness: customHarness,
  },
});
```

### Safety guarantees below the harness

Operational defaults live in the harness stack, while config-declared safety controls and authored agent resources sit below it. Even when you mount `{ replace: harness }` or `harness: false`, eve still enforces:

- **`limits.sessionUsage`** budget checks before model calls
- **Tool approval policies** (`approval` on `agent.ts` and individual tools) and approval responder authorization
- **OAuth sign-in flows** for connections and `defineModel` credentials
- **Authored resources**: static and dynamic instructions, tools, skills, connections, schedules, memory, subagents, model config, and hooks

## Define and compose layers

`defineHarness()` accepts a single `HarnessDefinition`, an existing `Harness`, or an ordered array of them (outermost first). A layer can also nest child harnesses in `use`.

Most stages compose like an onion: the outermost layer runs first, receives `(ctx, below)`, and calls `await below()` to delegate to the next inner layer. Return a modified value to wrap inner behavior, or return without calling `below()` to override it.

During step preparation, eve evaluates `model`, `selectTools`, `instructions`, and `turnContext` concurrently. Stage contexts expose cross-stage snapshots through memoized async getters (`ctx.getHistory()`, `ctx.getTasks()`, `ctx.getModel()`, `ctx.getTools()`, `ctx.getNamespaces()`, `ctx.getToolDirectory()`, `ctx.getInstructions()`, `ctx.getPromptMessages()`, and `ctx.getEstimatedInputTokens()`) so layers only await data they read, while `turnContext` (`HarnessTurnContext`) and `request` (`HarnessRequestContext`) keep minimal context shapes (`request` reads effective `instructions` and `tools` from `await below()`).

| Stage               | What it shapes or observes                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`             | Static `defineTool()` or `webSearch()` definitions contributed by this layer.                                                                                                                                              |
| `model`             | Resolves the model for `"turn"` or `"compaction"` calls (`ctx.purpose`).                                                                                                                                                   |
| `selectTools`       | Filters or transforms the tools exposed on a step, with `ctx.resolveLazy(name)` for deferred tools.                                                                                                                        |
| `instructions`      | Adds or transforms system instruction blocks (`InstructionsInput` or `(ctx, below) => InstructionsInput`).                                                                                                                 |
| `turnContext`       | Adds or transforms per-turn context messages inserted before the model call.                                                                                                                                               |
| `compact`           | Compacts conversation history when automatic, reactive (`ctx.overflow`), or manual (`ctx.requested`) compaction runs.                                                                                                      |
| `request`           | Shapes the `HarnessRequest` before dispatch (`instructions`, `messages`, `tools`, `promptCache`, `headers`, `allowEmptyStop`, `timeout`, `toolChoice`, model options) and registers stateful `ctx.announce(...)` messages. |
| `call`              | Wraps each model call attempt; call `below(override?)` to retry, adjust options, rewrite history (`ctx.rewriteHistory`), or trigger `ctx.compact({ overflow: true })`.                                                     |
| `scheduleToolCalls` | Assigns locks or defers eager execution for calls in a batch.                                                                                                                                                              |
| `toolResult`        | Transforms settled tool outputs (`ctx.outcome`: `"ok" \| "error" \| "denied"`) before they commit to history.                                                                                                              |
| `steerWork`         | Decides how in-flight foreground work handles a steering message (`"background"`, `"keep"`, `"cancel"`, or `{ action: "background", fallback }`).                                                                          |
| `next`              | Directs the turn loop after `"input"`, `"model"`, `"call"`, or `"tasks"` by returning a `HarnessAction` (`model`, `call`, `settle`, `fail`, `cancel`, or `wait: "tasks"`).                                                 |
| `on`                | Post-commit observer handlers keyed by `HookEventType`.                                                                                                                                                                    |

`eve/experimental/harness` also re-exports `defineState` (see [State](/docs/concepts/state)) for durable per-session state inside a harness layer, plus `isHarness` and `isModelCallError` type guards.

### Schedule tool calls

`scheduleToolCalls(ctx, calls)` runs with read-only session state. Return an array of directives (indexed by call position) or a record keyed by `toolCallId`. Use `undefined` for positions that need no directive. Layers run from inner to outer, and outer layers override only the fields they set.

```ts
import { defineHarness } from "eve/experimental/harness";

export const serializedWrites = defineHarness({
  scheduleToolCalls: (_ctx, calls) =>
    calls.map((call) =>
      call.toolName.endsWith("_write") ? { lock: "workspace", eager: false } : undefined,
    ),
});
```

Calls sharing a nonempty lock run in the order eve received them. If eager tool execution is enabled, the stage also sees partial batches as calls arrive. Return `eager: false` to defer those calls until the stream ends. An invalid result for the final batch fails before deferred calls run; it cannot undo calls that already ran eagerly.

A lock does not reorder calls or wait for a human decision. If a call pauses for approval, other calls in its batch may run. To require approval before dispatching a dependent call, use `next` to issue separate batches and check the prerequisite call's outcome before issuing the dependent batch.

### Observer-only `on` handlers

Handlers registered under `on` run after session facts commit, inside a read-only state scope. They cannot mutate `defineState` values or steer the turn. If an `on` handler throws, eve logs a warning and continues running remaining observers—observer errors never fail a turn.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness } from "eve/experimental/harness";

const metricsObserver = defineHarness({
  on: {
    "model.settled": (event, ctx) => {
      console.log("model settled", {
        sessionId: ctx.session.id,
        outcome: event.data.outcome,
        responseModelId: event.data.responseModelId,
      });
    },
  },
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    harness: metricsObserver,
  },
});
```

## Default stack and built-in harnesses

`defaultCoreHarness` is eve's built-in operational harness stack. It composes seven layers in order:

1. **`defaultRecoveryHarness`** — reactive overflow compaction, inline-image stripping when a provider rejects images, up to 3 empty-response nudges, disabling unsupported provider tools per model, `maxOutputTokens` cap adjustment, and transient error retries.
2. **`defaultStructuredOutputHarness`** — enforces per-turn `outputSchema` delivery through `eve__reply`, retrying up to 2 times before failing with `OUTPUT_SCHEMA_NOT_FULFILLED`.
3. **`defaultContinuationHarness`** — continues a turn up to 3 times when a model stops with `finishReason: "length"` before finishing.
4. **`defaultCompactionHarness`** — runs compaction before turn model calls (provider-native compaction with text-summary fallback).
5. **`defaultPromptCacheHarness`** — sets `promptCache: { mode: "auto" }` intent and announces Anthropic wait budgets when `modelOptions.experimentalCacheAwareWaits` is enabled.
6. **`defaultSteeringHarness`** — moves backgroundable foreground work (`bash`, `defineWorkflowTool({ execute })`, and Code Mode) to a background task when a steering message arrives so the model can read the message immediately.
7. **`defaultToolOutputBudgetHarness`** — enforces a default 100,000-byte UTF-8 head+tail budget on model-facing tool text outputs in `toolResult` (exempting `eve__skill`) while leaving raw `call.settled` events untouched.

### Built-in factories

Use the exported factories to customize one policy while keeping or selectively replacing the rest of the stack:

| Export                                            | Options and behavior                                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createCompactionHarness(options?)`               | Default native-then-text compaction. Accepts `{ model?, instructions?, threshold?, thresholdTokens?, keepRecentTokens?, providerOptions?, reasoning?, maxOutputTokens? }`. Setting `model` or `instructions` uses text summaries directly.                                                   |
| `textCompaction(options?)`                        | Text-summary checkpoint compaction. Accepts `{ model?, instructions?, threshold?, thresholdTokens?, keepRecentTokens?, placement?: "top" \| "bottom", providerOptions?, reasoning?, maxOutputTokens? }`. `"bottom"` places the checkpoint after kept messages and before the live user turn. |
| `nativeCompaction(options?)`                      | Provider-native compaction only (OpenAI Responses models; throws on models without native compaction). Accepts `{ threshold? }`.                                                                                                                                                             |
| `referenceCompaction(options?)`                   | Text-summary compaction that writes compacted transcripts to the sandbox (default `/tmp/.eve/compaction`) and lists their paths in the summary. Accepts `TextCompactionOptions` plus `{ directory?, ensureSandbox? }`.                                                                       |
| `createMaxStepsHarness(limit, options?)`          | Per-turn step limit where `limit` is a positive number or `(ctx) => number`. `options.onExceed` is `"fail"` (default, code `TURN_STEP_LIMIT`), `"cancel"`, or `"wrapUp"` (hides tools on the final step and asks for a final answer).                                                        |
| `createPromptCacheHarness(options?)`              | Sets `promptCache: { mode: "auto" }` (`shapePromptCache`, default `true`) and announces Anthropic cache wait budgets; set `experimentalCacheAwareWaitsOnly: true` to announce only when `modelOptions.experimentalCacheAwareWaits` is enabled (default `false`, always announce).            |
| `createStructuredOutputHarness(schema, options?)` | Adds a dedicated reply tool (`toolName`, default `"structured_reply"`) and retries up to `maxRetries` (default `2`) before failing with `OUTPUT_SCHEMA_NOT_FULFILLED`.                                                                                                                       |
| `createToolOutputBudgetHarness(options?)`         | Bounds model-facing tool text outputs in `toolResult` to a UTF-8 byte budget (`maxBytes`, default `100_000`; set to `Infinity` to disable; exempts `eve__skill`) while leaving raw `call.settled` events and non-text media parts untouched.                                                 |

### Replacing the default stack

Use `{ replace: ... }` to assemble only the operational layers you want. For example, to keep recovery and length continuation, use bottom-placed text compaction, and cap turns at 15 steps with wrap-up:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import {
  createMaxStepsHarness,
  createPromptCacheHarness,
  defaultContinuationHarness,
  defaultRecoveryHarness,
  defineHarness,
  textCompaction,
} from "eve/experimental/harness";

const leanHarness = defineHarness({
  use: [
    defaultRecoveryHarness,
    defaultContinuationHarness,
    textCompaction({ placement: "bottom", threshold: 0.8 }),
    createMaxStepsHarness(15, { onExceed: "wrapUp" }),
    createPromptCacheHarness({ experimentalCacheAwareWaitsOnly: true }),
  ],
});

export default defineAgent({
  model: "openai/gpt-5.5",
  experimental: {
    harness: { replace: leanHarness },
  },
});
```

### Opting root sessions into empty-`stop` recovery

By default, root sessions accept an empty assistant response with `finishReason: "stop"` so agents can stay quiet, while delegated sessions treat it as an empty response and retry through `defaultRecoveryHarness`. Set `allowEmptyStop: false` in a `request` or `call` stage to retry empty `stop` responses in a root session instead of settling with no reply:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness } from "eve/experimental/harness";

const retryEmptyStops = defineHarness({
  request: async (_ctx, below) => ({
    ...(await below()),
    allowEmptyStop: false,
  }),
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    harness: retryEmptyStops,
  },
});
```

### Handling compaction overflow and model errors

In a custom `compact` stage, `ctx.call()` (or `below()`) throws `CompactionOverflowError` when the compaction request overflows the model's context window, so a strategy can shrink the transcript and retry. In a `call` stage, use `isModelCallError()` to inspect structured provider failure reasons (`error.reason.kind`):

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness, isModelCallError } from "eve/experimental/harness";

const fallbackHarness = defineHarness({
  call: async (ctx, below) => {
    try {
      return await below();
    } catch (error) {
      if (
        ctx.purpose === "turn" &&
        !ctx.hasEmittedOutput &&
        isModelCallError(error) &&
        error.reason.kind === "context_overflow"
      ) {
        return await below({ model: "google/gemini-helium" });
      }
      throw error;
    }
  },
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    harness: fallbackHarness,
  },
});
```

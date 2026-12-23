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

Stages compose like an onion: the outermost layer runs first, receives `(ctx, below)`, and calls `await below()` to delegate to the next inner layer. Return a modified value to wrap inner behavior, or return without calling `below()` to override it. One exception is `interaction.respond`, which is strictly monotonic: returning `{ status: "allowed" }` still evaluates inner layers and eve's core responder authorization, so a harness layer can only add rejections and never overturn one.

| Stage          | What it shapes or observes                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`        | Static `defineTool()` or `webSearch()` definitions contributed by this layer.                                                                                                   |
| `model`        | Resolves the model for `"turn"` or `"compaction"` calls (`ctx.purpose`).                                                                                                        |
| `selectTools`  | Filters or transforms the tools exposed on a step, with `ctx.resolveLazy(name)` for deferred tools.                                                                             |
| `instructions` | Adds or transforms system instruction blocks (`InstructionsInput` or `(ctx, below) => InstructionsInput`).                                                                      |
| `turnContext`  | Adds or transforms per-turn context messages inserted before the model call.                                                                                                    |
| `compact`      | Compacts conversation history when automatic, reactive (`ctx.overflow`), or manual (`ctx.requested`) compaction runs.                                                           |
| `request`      | Shapes the `HarnessRequest` before dispatch (`instructions`, `messages`, `tools`, `promptCache`, `headers`, model options) and registers stateful `ctx.announce(...)` messages. |
| `call`         | Wraps each model call attempt; call `below(override?)` to retry, adjust options, rewrite history (`ctx.rewriteHistory`), or trigger `ctx.compact({ overflow: true })`.          |
| `toolResult`   | Transforms settled tool outputs (`ctx.outcome`: `"ok" \| "error" \| "denied"`) before they commit to history.                                                                   |
| `steerWork`    | Decides how in-flight foreground work handles a steering message (`"background"`, `"keep"`, `"cancel"`, or `{ action: "background", fallback }`).                               |
| `interaction`  | Shapes outgoing interactions before they open (`interaction.open`) and enforces monotonic responder vetoes on incoming answers (`interaction.respond`).                         |
| `next`         | Directs the turn loop after `"input"`, `"model"`, `"call"`, or `"tasks"` by returning a `HarnessAction` (`model`, `call`, `settle`, `fail`, `cancel`, or `wait: "tasks"`).      |
| `on`           | Post-commit observer handlers keyed by `HookEventType`.                                                                                                                         |

`eve/experimental/harness` also re-exports `defineState` (see [State](/docs/concepts/state)) for durable per-session state inside a harness layer, plus `isHarness` and `isModelCallError` type guards.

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

### Interaction shaping and responder vetoes

Use `interaction` to customize approval, question, sign-in, and budget interactions in a read-only state scope:

- **`interaction.open(ctx, below)`** runs before an interaction opens. Return an updated `HarnessInteractionOpening` to attach JSON `data`, set an ISO-8601 `expiresAt` deadline, set `acceptsTypedAnswers: false` (to require structured/button answers instead of chat text), or shape `request` fields.
- **`interaction.respond(ctx, below)`** runs when a responder submits an answer. Return `{ status: "rejected", reason }` to veto the answer or `{ status: "allowed" }` to allow it. Composition is monotonic: even if an outer handler returns `{ status: "allowed" }` without calling `below()`, eve still evaluates inner layers and core responder authorization and preserves any rejection.

## Default stack and built-in harnesses

`defaultCoreHarness` is eve's built-in operational harness stack. It composes seven layers in order:

1. **`defaultRecoveryHarness`** — reactive overflow compaction, inline-image stripping when a provider rejects images, up to 3 empty-response nudges, disabling unsupported provider tools per model, `maxOutputTokens` cap adjustment, and transient error retries.
2. **`defaultStructuredOutputHarness`** — enforces per-turn `outputSchema` delivery through `eve__reply`, retrying up to 2 times before failing with `OUTPUT_SCHEMA_NOT_FULFILLED`.
3. **`defaultContinuationHarness`** — continues a turn up to 3 times when a model stops with `finishReason: "length"` before finishing.
4. **`defaultCompactionHarness`** — runs compaction before turn model calls (provider-native compaction with text-summary fallback).
5. **`defaultPromptCacheHarness`** — sets `promptCache: { mode: "auto" }` intent and announces Anthropic wait budgets when `modelOptions.experimentalCacheAwareWaits` is enabled.
6. **`defaultSteeringHarness`** — moves backgroundable foreground work (`bash`, `defineWorkflowTool({ execute })`, and Code Mode) to a background task when a steering message arrives so the model can read the message immediately.
7. **`defaultToolOutputBudgetHarness`** — enforces a default 48,000-byte UTF-8 head+tail budget on model-facing tool text outputs in `toolResult` while leaving raw `call.settled` events untouched.

### Built-in factories

Use the exported factories to customize one policy while keeping or selectively replacing the rest of the stack:

| Export                                            | Options and behavior                                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createCompactionHarness(options?)`               | Default native-then-text compaction. Accepts `{ model?, instructions?, threshold?, thresholdTokens?, keepRecentTokens?, providerOptions?, reasoning?, maxOutputTokens? }`. Setting `model` or `instructions` uses text summaries directly.                                                   |
| `textCompaction(options?)`                        | Text-summary checkpoint compaction. Accepts `{ model?, instructions?, threshold?, thresholdTokens?, keepRecentTokens?, placement?: "top" \| "bottom", providerOptions?, reasoning?, maxOutputTokens? }`. `"bottom"` places the checkpoint after kept messages and before the live user turn. |
| `nativeCompaction(options?)`                      | Provider-native compaction only (OpenAI Responses models; throws on models without native compaction). Accepts `{ threshold? }`.                                                                                                                                                             |
| `referenceCompaction(options?)`                   | Text-summary compaction that writes compacted transcripts to the sandbox (default `/tmp/.eve/compaction`) and lists their paths in the summary. Accepts `TextCompactionOptions` plus `{ directory?, ensureSandbox? }`.                                                                       |
| `createInteractionTimeoutHarness(options)`        | Sets `expiresAt` deadlines on opened interactions via `interaction.open`. Accepts positive finite millisecond timeouts `{ defaultMs?, approvalMs?, questionMs?, signInMs?, budgetMs? }`.                                                                                                     |
| `createMaxStepsHarness(limit, options?)`          | Per-turn step limit where `limit` is a positive number or `(ctx) => number`. `options.onExceed` is `"fail"` (default, code `TURN_STEP_LIMIT`), `"cancel"`, or `"wrapUp"` (hides tools on the final step and asks for a final answer).                                                        |
| `createPromptCacheHarness(options?)`              | Sets `promptCache: { mode: "auto" }` (`shapePromptCache`, default `true`) and announces Anthropic cache wait budgets; set `experimentalCacheAwareWaitsOnly: true` to announce only when `modelOptions.experimentalCacheAwareWaits` is enabled (default `false`, always announce).            |
| `createStructuredOutputHarness(schema, options?)` | Adds a dedicated reply tool (`toolName`, default `"structured_reply"`) and retries up to `maxRetries` (default `2`) before failing with `OUTPUT_SCHEMA_NOT_FULFILLED`.                                                                                                                       |
| `createToolOutputBudgetHarness(options?)`         | Bounds model-facing tool text outputs in `toolResult` to a UTF-8 byte budget (`maxBytes`, default `48_000`; set to `Infinity` to disable) while leaving raw `call.settled` events and non-text media parts untouched.                                                                        |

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

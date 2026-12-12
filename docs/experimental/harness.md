---
title: "Experimental Harness"
description: "Compose policy layers for model selection, tools, instructions, compaction, retries, and turn flow with defineHarness."
---

`defineHarness` from `eve/experimental/harness` builds composable policy layers that customize eve's agent loop. Attach a harness in `agent/agent.ts` with `defineAgent({ experimental: { harness } })`. The same layer runs in embedded sessions and on hosts that survive restarts and redeploys. This API is experimental and may change in any release.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness, isModelCallError } from "eve/experimental/harness";

const concise = defineHarness({
  async instructions(ctx, below) {
    return [...(await below()), "Answer concisely."];
  },
});

const fallback = defineHarness({
  async call(ctx, below) {
    try {
      return await below();
    } catch (error) {
      if (
        ctx.purpose !== "turn" ||
        !isModelCallError(error) ||
        error.reason.kind !== "rate_limit" ||
        ctx.hasEmittedOutput
      ) {
        throw error;
      }
      return below({ model: "openai/gpt-5", reasoning: "low" });
    }
  },
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    harness: defineHarness({ use: [concise, fallback] }),
  },
});
```

An agent cannot set both `experimental.harness` and [`experimental.compaction`](/docs/experimental/compaction). Pass custom compaction as `compact` inside `defineHarness({ compact })`.

## Composition, defaults, and standalone mode

`defineHarness` accepts a layer object, another `Harness`, or an array of them, and returns an opaque `Harness`.

- **Wrapping order.** A layer wraps its `use` children, and earlier siblings wrap later ones.
- **Delegation.** Calling `below()` invokes the next implementation of the same stage, not the next stage. Returning a value directly replaces the downstream result.
- **Memoized `below()`.** Within one evaluation of a layer, ordinary `below()` calls return the same promise, including a rejection. Only `call` can start another attempt.

By default, eve's built-in policies sit below your layers: model-call recovery, output-token sizing, deferred-tool catalog handling, compaction, and length/output-schema continuations. Individual default layers are not exported or selectable separately.

Set `extends: false` to build a standalone harness without eve's default policies below it:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness } from "eve/experimental/harness";

const standalone = defineHarness({
  extends: false,
  instructions: "You are a research assistant.",
  turnContext(ctx) {
    return [
      {
        role: "user",
        kind: "environment",
        content: `Session ${ctx.session.id} on ${ctx.channel.kind}.`,
      },
    ];
  },
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: { harness: standalone },
});
```

An `extends: false` layer ends the stack after its explicit `use` children. Placing any explicit sibling after it fails composition and names the offending path.

## Safety boundaries

Even with `extends: false`, eve keeps authored resources and runtime enforcement intact:

| Boundary                  | Behavior                                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User and extension layers | Wrap, replace, or delegate stage decisions.                                                                                                                                               |
| Default policies          | Recovery, output sizing, deferred-tool catalog, compaction, and continuations. Omitted under `extends: false`.                                                                            |
| Authored resources        | Agent instructions, `agent/tools/`, connections, and skills stay available to a standalone base. Layers can still replace instructions or filter the tool menu.                           |
| Runtime enforcement       | Always enforces `limits.sessionUsage`, tool approval and responder authorization, OAuth sign-in, tool versions, message intake, tool completion, protocol validity, and stream contracts. |

Hiding a tool in `tools()` removes it from the model's menu, not from authorization checks.

## Stage reference

Contexts expose read-only snapshots, not methods that invoke other stages. `ctx.getSandbox()` is available only on `turnContext`, `compact`, `request`, and `next` (not `model`, `tools`, `instructions`, `call`, or `on`); it throws when no sandbox runtime is available in the active session or when the requested sandbox environment is not active. Async I/O in a stage does not guarantee once-only external side effects across retries or replays.

| Stage          | When it runs and what it returns                                                                                                                    | `defineState.update()` |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `provideTools` | Static map of `defineTool()` definitions checked at composition. Collisions with lower layers throw.                                                | —                      |
| `model`        | Chooses the turn or compaction model (`ctx.purpose`, with `ctx.turnModel` when compacting). Returns a model or selection, or `undefined`.           | No                     |
| `tools`        | Shapes the `Readonly<Record<string, HarnessTool>>` menu for the effective model. Cannot invent executors or return `defineTool()` entries.          | No                     |
| `instructions` | Produces ordered `InstructionBlock` values for the effective model and tool menu. Static string or array shorthand appends; a callback can replace. | No                     |
| `turnContext`  | Once per logical turn. Returns newly anchored `EveMessage` values, including any delegated `await below()` messages.                                | Yes                    |
| `compact`      | Before a model step, on `session.compact()`, or on context overflow. Returns replacement `EveMessage[]` or `undefined` for no change.               | Yes                    |
| `call`         | Wraps a turn or compaction model operation. Each `below(overrides?)` enters downstream `call` layers and can reach one provider attempt.            | Yes                    |
| `request`      | Once per provider attempt, including compaction. Projects the assembled `HarnessRequest` without switching models.                                  | No                     |
| `next`         | On `"input"`, `"model"`, `"call"`, or `"tasks"`. Delegates via `below()` or returns a `HarnessAction`.                                              | Yes                    |
| `on`           | Observes saved session events (`HookEvent<K>`). Errors are logged and never fail the turn.                                                          | No                     |

`model`, `tools`, and `instructions` resolve in dependency order.

## State

Read [`defineState`](/docs/concepts/state) handles from `eve/context` in any stage with `get()`. Call `update()` only in `turnContext`, `compact`, `call`, and `next`. Calling `update()` in `model`, `tools`, `instructions`, `request`, or `on` throws.

## Turn context and history

`turnContext(ctx, below)` runs once per logical turn. Return only the messages to anchor for that turn, including any messages returned by `await below()`. eve saves them immediately before the turn's input in the same transition, so retries, approval resumes, and wakes do not append them again.

eve tracks injected context with `origin: "injected"` while keeping your `kind` value intact. Use `filterConversationHistory(messages)` from `eve/experimental/harness` when you need conversation messages without injected or framework entries.

## Model attempts, overrides, and `request`

`call(ctx, below)` receives `ctx.purpose` (`"turn"` or `"compaction"`), `ctx.model`, normalized `ctx.request`, `ctx.hasEmittedOutput`, `ctx.sessionId`, `ctx.turnId`, and `ctx.abortSignal`. When available, `ctx.estimatedInputTokens` reports eve's pre-projection input token estimate, including tool schemas and measured usage, so layers can size `maxOutputTokens` without recalculating provider overhead.

Calling `below(overrides?)` starts a downstream attempt with `HarnessCallOverrides`:

- Omitted or `undefined` fields inherit the entry configuration.
- `model`, `reasoning`, `maxOutputTokens`, `instructions`, `messages`, and `tools` replace the whole field.
- `providerOptions` merges shallowly within each provider namespace.
- `maxOutputTokens: null` suppresses explicit output-token sizing, including defaults. Under `extends: false`, omitting `maxOutputTokens` sends no discretionary cap.

Overrides apply only to descendants. A retry starts from the layer's entry configuration with any saved history changes applied; failed descendant overrides do not leak. Switching `model` refreshes model-derived tools, instructions, sizing, authentication, provider configuration, and encoding without rerunning `turnContext`.

Concurrent attempts, retries after success, and replaying irreversible side effects are blocked. With [`experimental.eagerToolExecution`](/docs/agent-config#eager-tool-execution), started inline calls finish and record an interrupted-attempt note in history before a replacement attempt can run; tool-completion failures and authorization pauses block retries even when `ctx.hasEmittedOutput` is `false`.

Turn-purpose `call` contexts also expose `ctx.compact({ overflow? })` (resolves to `false` when history did not change) and `ctx.rewriteHistory(fn)`. Compaction-purpose `call` contexts omit both.

`request(ctx, below)` runs once per provider attempt, including compaction, with `ctx.model`, `ctx.purpose`, `ctx.step`, and one-based `ctx.attempt`. Its `below()` value already includes all `call` overrides. Return a complete `HarnessRequest` without changing the model; edits apply only to that attempt and never mutate saved history:

```ts
import { defineHarness, type EveMessage } from "eve/experimental/harness";

function redactSecrets(messages: readonly EveMessage[]): readonly EveMessage[] {
  return messages.map((message) => {
    if (message.role !== "user" || typeof message.content !== "string") return message;
    return { ...message, content: message.content.replaceAll(/sk-[A-Za-z0-9]+/g, "[REDACTED]") };
  });
}

export const redact = defineHarness({
  async request(ctx, below) {
    const request = await below();
    return { ...request, messages: redactSecrets(request.messages) };
  },
});
```

## Compaction

`compact(ctx, below)` receives `ctx.history` (`readonly EveMessage[]`), `ctx.tokens`, `ctx.fixedTokens`, `ctx.requested`, `ctx.overflow`, `ctx.model`, `ctx.estimate(messages)`, `ctx.call(request)`, and `ctx.abortSignal`. Returning `undefined` leaves history unchanged and does not delegate; call `await below()` to delegate.

`ctx.call({ messages, model?, instructions?, tools?, reasoning?, maxOutputTokens?, providerOptions? })` runs through `call` and `request` layers with `purpose: "compaction"`, cannot automatically compact itself, and returns `{ messages, text, finishReason }`. Omit `instructions` to inherit the applicable prefix, or pass `[]` to remove it. Omit `tools` to send no tool definitions, or pass `tools: "turn"` to send the turn tool menu without executing calls.

```ts
import { createSummaryMessage, splitHistory } from "eve/experimental/compaction";
import { defineHarness } from "eve/experimental/harness";

export const summarizeOlder = defineHarness({
  async compact(ctx, below) {
    if (!ctx.requested && !ctx.overflow) return below();
    const { system, opaque, older, recent } = splitHistory(ctx.history, {
      keepRecentExchanges: 2,
    });
    if (older.length === 0) return undefined;
    const { text } = await ctx.call({
      instructions: "Summarize completed work, decisions, and open questions.",
      messages: older,
      maxOutputTokens: 2048,
    });
    return [...system, ...opaque, createSummaryMessage(text), ...recent];
  },
});
```

See [Experimental Compaction Strategies](/docs/experimental/compaction#history-helpers) for `splitHistory`, `mapToolResults`, and summary helpers.

## Turn flow and observers

`next(ctx, below)` runs when the turn receives input (`"input"`), finishes a model step (`"model"`), finishes tool calls (`"call"`), or resumes from background tasks (`"tasks"`). It reads `ctx.calls`, `ctx.lastStep`, `ctx.continuations` (per-layer continuation count), and `ctx.workingTasks`. Delegate with `await below()` or return one `HarnessAction`:

| Action                                                  | Effect                                                  |
| ------------------------------------------------------- | ------------------------------------------------------- |
| `{ model: true \| { message?: string \| EveMessage } }` | Run another model step, optionally appending a message. |
| `{ call: [{ tool, input?, tag? }] }`                    | Invoke one or more available tools directly.            |
| `{ settle: string \| { text?: string } }`               | End the turn with the given text.                       |
| `{ fail: string \| { message: string } }`               | Fail the turn with the given error message.             |
| `{ wait: "tasks" }`                                     | Park the turn until background tasks finish.            |

`on` maps event names (`HookEventType`) to observer callbacks `(event, ctx) => void | Promise<void>`. Observers are read-only; thrown errors are logged and do not fail the turn.

## Tools and deferred metadata

`provideTools` adds executable `defineTool()` entries at composition time. `tools(ctx, below)` filters, reorders, re-describes, or toggles `deferred` on the `HarnessTool` menu for the effective model.

`deferred` metadata drives eve's default tool catalog. Under `extends: false`, entries left in the tool menu remain ordinary tools with no automatic discovery tools or announcements.

## Troubleshooting

| What you see                                                                         | What to do                                                                                                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `Cannot set both "experimental.compaction" and "experimental.harness".`              | Remove `experimental.compaction` and pass the strategy as `compact` inside `defineHarness({ compact })`.                        |
| `A harness layer with \`extends: false\` at ... must be the last layer of its stack` | Move the `extends: false` layer to the end of `use` or remove the later explicit sibling named in the error.                    |
| `returned a defineTool() entry ... from dynamic tools()`                             | Move executable `defineTool()` definitions to `provideTools`, and return only `HarnessTool` entries from `tools()`.             |
| State write error inside `model`, `tools`, `instructions`, `request`, or `on`        | Move `defineState.update()` calls to `turnContext`, `compact`, `call`, or `next`, because only those stages allow state writes. |

## Related

- [Default harness](/docs/concepts/default-harness) for eve's built-in loop and compaction behavior.
- [Experimental compaction](/docs/experimental/compaction) for standalone compaction strategies and history helpers.
- [State](/docs/concepts/state) for `defineState` handles.
- [Agent configuration](/docs/agent-config) for `defineAgent` options and runtime limits.

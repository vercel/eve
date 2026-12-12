---
title: "Experimental Compaction Strategies"
description: "Replace how eve compacts the history, and decide when it runs."
---

`experimental: { compaction }` on `defineAgent` replaces how eve compacts the agent's history. The API is experimental and can change in any release. A strategy decides when the history is due and what to keep. eve's own compaction, `defaultCompaction()`, stays available inside it as `below()`, and it keeps using the agent's [`compaction`](../agent-config#compaction) block (`model`, `threshold`). If you also customize other loop stages with [`experimental.harness`](./harness), pass compaction as `compact` inside `defineHarness({ compact })` instead of setting both fields.

A strategy is one function that decides whether the history is due and, if it is, rewrites it. eve asks it before every model call, including a retry, and when a client calls `session.compact()`. When the provider rejects a request as longer than the model's context window, eve asks again with `ctx.overflow` set and retries the call once. The strategy receives the stored history and returns the history to keep, or `undefined` to keep it as it is.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { type CompactionStrategy } from "eve/experimental/compaction";

/** Summarizes every turn before the latest user message, which it keeps word for word, at 80% of the window. */
const keepLatestTurn: CompactionStrategy = async (ctx) => {
  const { history } = ctx;
  const window = ctx.model.contextWindowTokens;
  if (!ctx.requested && !ctx.overflow && (window === undefined || ctx.tokens < 0.8 * window)) {
    return undefined;
  }
  const latest = history.findLastIndex((m) => m.role === "user" && m.kind === "user");
  const { text } = await ctx.call({
    messages: [
      ...history.slice(0, latest),
      { role: "user", kind: "context.compaction", content: "Summarize the conversation above." },
    ],
    system: "Keep every ticket ID exactly as written.",
  });
  return [
    {
      role: "user",
      kind: "context.compaction",
      content: `Summary of our conversation so far:\n\n${text}`,
    },
    ...history.slice(latest),
  ];
};

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: { compaction: keepLatestTurn },
});
```

## Run eve's compaction from a strategy

The second argument, `below`, is a function that runs eve's own compaction on `ctx` and returns its result. It runs once per call however often the strategy calls it. A strategy can return `below()` as it is, change what it returns, or catch a failure and fall back to it:

```ts title="agent/agent.ts"
const careful: CompactionStrategy = async (ctx, below) => {
  try {
    return await keepLatestTurn(ctx, below);
  } catch {
    return below();
  }
};
```

When the strategy throws or returns a history that fails the checks in [What eve checks](#what-eve-checks), the compaction fails and is recorded as failed, and the history stays as it was. The model call that asked for it fails the turn with the strategy's error, including the retry after the provider rejected a request as too long. A compaction that a client requested with `session.compact()` settles as failed with the strategy's error and fails no turn.

## Decide when it runs

The strategy decides from what `ctx` tells it. `ctx.tokens` is the next request's input tokens, including instructions, tools and recalled memory. `ctx.requested` is `true` only for `session.compact()`, and `ctx.overflow` is `true` only on the retry after a context-overflow error. Compact whatever the size when either is set. Otherwise return `undefined` while `ctx.tokens` is under the budget the strategy chose, and the history as it is when nothing needs to change. A strategy that rewrites on every call rewrites once more after each compaction, and in development and tests eve fails the strategy when it changes what it returned.

Without a strategy, eve runs the same compaction as `below()` and `defaultCompaction()`, and retries the call once when the provider rejects a request as too long.

## What a strategy reads

- `ctx.history` is a copy of the stored history that the strategy may change.
- `ctx.call({ messages, model?, system?, providerOptions?, tools?, promptCache? })` calls a model and returns `{ messages, text, finishReason }`, where `finishReason` is `"length"` when the model ran out of output tokens. eve sends exactly `messages`, with no recalled memory, client context or announcements. `system` defaults to the agent's instructions, and `model` to the turn's model. The call declares no tools unless `tools` is `"turn"`, which sends the turn's tools. It doesn't use the turn's prompt cache unless `promptCache` is `"turn"`, which sends the turn's cache key and keeps the provider caching options of the turn. eve bills the call to the compaction. A request longer than the model's context window rejects with `CompactionOverflowError`, which a strategy can catch before it drops part of what it sent and calls again.
- `ctx.requested` and `ctx.overflow` say why eve asks when it isn't an ordinary model call. Both are `false` for an ordinary call, and never both `true`.
- `ctx.model` holds the session model's `provider` and `modelId`, plus `contextWindowTokens` and `maxOutputTokens` when known.
- `ctx.tokens` is the next request's input tokens, as the provider counted the last request plus eve's estimate of what joined the history since. `ctx.estimate(messages)` is the estimate of a message list in the provider's units: a quarter of its serialized bytes plus media, scaled by the ratio eve measured between its own estimate and the provider's count. `ctx.fixedTokens` is what the request holds besides the history, in the same units.
- Every user message carries a `kind`: `"user"` for what a person sent, and a framework kind such as `"context.compaction"` for what eve or a strategy added.

## What eve checks

eve checks every result before it applies it, for every strategy. A result fails the compaction, and leaves the history as it was, when it drops a tool call's result or a call, puts a checkpoint after other messages (a checkpoint goes first, or right after the provider-opaque items that open the history), returns no messages from a history that had some, removes a user message's `kind`, or doesn't fit within the model's context window beside the instructions, tools and recall. In development and tests, a strategy that compacts what it already returned fails too. A failure leaves the history as it was.

What the model answers next is up to the strategy. Keep the turn's latest user message, or carry it in the summary and add a message, such as an `"execution.continuation"`, that tells the model to go on.

## Built-in strategies

`defaultCompaction({ model?, instructions?, threshold? })` is what eve runs when an agent sets no strategy, and what `below()` runs. On supported OpenAI Responses and Anthropic models, it uses the provider's native compaction and falls back to text summarization if that call fails. On any other model, or when `model`, `instructions`, or the agent's `compaction.model` is set, it summarizes as text. `threshold` is the fraction of the window at which it compacts, `0.9` by default.

`textCompaction({ model?, instructions?, threshold? })` always summarizes as text on every model. It caps oversized tool results in older history, and summarizes older history into a single marked summary message when capping does not fit. `model` writes the summary with another model, and `instructions` adds to eve's checkpoint prompt. It counts the checkpoint prompt it adds, so it starts before the conversation alone reaches the threshold.

`withoutInjected(history)` removes the messages eve adds to every request (memory, injected context, retry notes, and the summary checkpoint) from a history you send. eve adds memory and injected context again after compaction, so a strategy that wants the earlier summary to carry on includes it in the new summary.

## History helpers

`eve/experimental/compaction` exports eve-native helpers for writing strategies against `EveMessage` history (such as inside [`defineHarness({ compact })`](./harness#compaction)):

| Helper                                | Purpose                                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `splitHistory(messages, options?)`    | Splits history into `{ system, opaque, older, recent }`, keeping leading system messages and provider-opaque compaction items in place. Options: `keepRecentExchanges`, `maxRecentTokens`, `estimate`, and `keepCurrentTurn` (default `true`). |
| `mapToolResults(messages, transform)` | Transforms `tool-result` parts across `tool` and `assistant` messages without changing `callId` or `toolName`. Receives `{ part, toolName, role, messageIndex, partIndex, exchangesFromEnd }`.                                                 |
| `createSummaryMessage(content)`       | Builds a single marked summary checkpoint (`role: "user"`, `kind: "context.compaction"`, `summary: true`).                                                                                                                                     |
| `markSummaryMessage(message)`         | Marks an existing `EveMessage` as a summary checkpoint (`summary: true`).                                                                                                                                                                      |
| `isSummaryMessage(message)`           | Returns `true` when `message.summary === true`.                                                                                                                                                                                                |
| `extractSummary(messages)`            | Separates the summary checkpoint from the remaining messages, returning `{ summary, summaryIndex, messages }`.                                                                                                                                 |

```ts
import { createSummaryMessage, mapToolResults, splitHistory } from "eve/experimental/compaction";
import { defineHarness } from "eve/experimental/harness";

export const compactWithCappedResults = defineHarness({
  async compact(ctx, below) {
    if (!ctx.requested && !ctx.overflow) return below();
    const trimmed = mapToolResults(ctx.history, ({ part, exchangesFromEnd }) =>
      exchangesFromEnd > 1 && typeof part.output === "string" && part.output.length > 2_000
        ? { ...part, output: `${part.output.slice(0, 2_000)}\n[truncated]` }
        : undefined,
    );
    const { system, opaque, older, recent } = splitHistory(trimmed, {
      keepRecentExchanges: 2,
    });
    if (older.length === 0) return trimmed;
    const { text } = await ctx.call({
      instructions: "Summarize completed work and open questions.",
      messages: older,
    });
    return [...system, ...opaque, createSummaryMessage(text), ...recent];
  },
});
```

## Native provider compaction

With `defaultCompaction()` (the default and what `below()` runs), eve uses provider-native compaction on supported models and keeps the returned opaque compaction item at the front of history. To force text summaries on any model, set `compaction.model` or pass `textCompaction()`.

- **OpenAI Responses models** (`openai("gpt-...")`, or `"openai/gpt-..."` through AI Gateway): eve sends the request with `compactionTrigger: true` and keeps the returned encrypted compaction record. Through AI Gateway, requests carrying the record restrict routing to `gateway.only: ["openai"]` and fail if your `gateway.only` excludes `openai`. eve inserts `Continue.` when no user message follows the record.
- **Anthropic models** (Claude 5, Claude Opus 4.6–4.8, and Claude Sonnet 4.6, direct, on Bedrock, or `"anthropic/..."` through AI Gateway): eve sends the request with `anthropic.compaction: { type: "summarize" }` and keeps the returned signed compaction block. Through AI Gateway, requests carrying the block restrict routing to `gateway.only: ["anthropic"]` and fail if your `gateway.only` excludes `anthropic`. eve inserts `Continue.` when no user message follows the block.

In both cases, the compaction request reuses the turn's prompt cache key and tools, and excludes ephemeral client context and announcements (which return on the next turn). If the native call fails or returns no valid record, eve logs a warning and summarizes only what came after the last native record. If you switch to a model that cannot read a stored native record, eve omits that record from the request and logs a warning.

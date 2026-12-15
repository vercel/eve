---
title: "Experimental Compaction Strategies"
description: "Replace how eve compacts the history, and decide when it runs."
---

`experimental: { compaction }` on `defineAgent` replaces how eve compacts the agent's history. The API is experimental and can change in any release. A strategy decides when the history is due and what to keep. eve's own compaction, `defaultCompaction()`, stays available inside it as `below()`, and it keeps using the agent's [`compaction`](../agent-config#compaction) block (`model`, `threshold`).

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
    { role: "user", kind: "context.compaction", content: "Summary of our conversation so far:" },
    { role: "assistant", content: text },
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
- `ctx.call({ messages, model?, system?, providerOptions?, tools?, promptCache?, maxTextTokens? })` calls a model and returns `{ messages, text, finishReason }`, where `finishReason` is `"length"` when the model ran out of output tokens. `maxTextTokens` stops the answer once its text passes that many tokens and returns the text so far with `finishReason: "text-limit"`. Reasoning doesn't count toward it. eve doesn't send it as `maxOutputTokens`: the call gets room for that much text plus reasoning, within the model's context window. eve sends exactly `messages`, with no recalled memory, client context or announcements. `system` defaults to the agent's instructions, and `model` to the turn's model. The call declares no tools unless `tools` is `"turn"`, which sends the turn's tools. It doesn't use the turn's prompt cache unless `promptCache` is `"turn"`, which sends the turn's cache key and keeps the provider caching options of the turn. eve bills the call to the compaction. A request longer than the model's context window rejects with `CompactionOverflowError`, which a strategy can catch before it drops part of what it sent and calls again.
- `ctx.requested` and `ctx.overflow` say why eve asks when it isn't an ordinary model call. Both are `false` for an ordinary call, and never both `true`.
- `ctx.model` is the session model's `provider` and `modelId` as the AI SDK names them, with its `contextWindowTokens` and `maxOutputTokens`.
- `ctx.tokens` is the next request's input tokens, as the provider counted the last request plus eve's estimate of what joined the history since. `ctx.estimate(messages)` is the estimate of a message list in the provider's units: a quarter of its serialized bytes plus media, scaled by the ratio eve measured between its own estimate and the provider's count. `ctx.fixedTokens` is what the request holds besides the history, in the same units.
- `ctx.getSandbox()` resolves to the session's sandbox if it is already open, and to `undefined` otherwise, without starting one. `ctx.getSandbox({ start: true })` starts it when it isn't open yet, which can take seconds, and resolves to `undefined` only when the agent has no sandbox. A strategy can save what it compacts there, as `referenceCompaction()` does.
- Every user message carries a `kind`: `"user"` for what a person sent, and a framework kind such as `"context.compaction"` for what eve or a strategy added.

## What eve checks

eve checks every result before it applies it, for every strategy. A result fails the compaction, and leaves the history as it was, when it drops a tool call's result or a call, puts a checkpoint in the middle of the messages (a checkpoint goes first, right after the provider-opaque items that open the history, or last, followed by at most one user message), returns no messages from a history that had some, removes a user message's `kind`, or doesn't fit within the model's context window beside the instructions, tools and recall. In development and tests, a strategy that compacts what it already returned fails too. A failure leaves the history as it was.

What the model answers next is up to the strategy. Keep the turn's latest user message, or carry it in the summary and add a message, such as an `"execution.continuation"`, that tells the model to go on.

## Built-in strategies

`defaultCompaction({ model?, instructions?, threshold?, maxSummaryTokens? })` is what eve runs when an agent sets no strategy, and what `below()` runs. On an OpenAI Responses model it compacts with OpenAI's compaction and, if that call fails, summarizes the history as text. On any other model it summarizes as text. Setting `model` or `instructions`, or the agent's `compaction.model`, makes it summarize as text on every model. `threshold` is the fraction of the window at which it compacts, 0.9 by default.

`textCompaction({ model?, instructions?, threshold?, maxSummaryTokens?, placement? })` always summarizes as text, on OpenAI models too. It caps oversized tool results in older history, and summarizes the older history when capping doesn't fit. `model` writes the summary with another model, and `instructions` adds to eve's checkpoint prompt. `maxSummaryTokens` is the most text the summary may take; reasoning doesn't count. It defaults to a tenth of the threshold, or half the room the window leaves above the threshold when that's less. The prompt states the limit. When a summary passes the limit, runs out of output tokens, or comes back empty, eve tells the model which one happened and asks again, up to three attempts, then keeps a cut-off summary or fails on an empty one. It counts the checkpoint prompt it adds, so it starts before the conversation alone reaches the threshold. `placement` is `"top"` by default, which puts the summary before the messages eve keeps. `"bottom"` puts it after them, and the turn the model is answering stays verbatim as the last message, after the summary. The summary then covers only the turns that were removed. Later compactions find the summary wherever new turns have pushed it. `defaultCompaction()` has no `placement` option.

`nativeCompaction({ threshold? })` runs the model's own compaction and nothing else. On a model that has none (anything but an OpenAI Responses model) it throws on the first compaction with an error that names the model and points to `defaultCompaction()` or `textCompaction()`, so a comparison never runs a text summary under the native name. `defaultCompaction()` runs it on OpenAI Responses models and summarizes as text elsewhere.

`referenceCompaction({ directory?, ensureSandbox?, model?, instructions?, threshold? })` is `textCompaction()` that also saves what it compacts. The messages the summary replaces go to a transcript file in the session's sandbox, `/tmp/.eve/compaction` by default, and the summary lists the file's path, so the model can read an exact value the summary left out. Each compaction adds a file, and the summary keeps the paths of earlier files that are still there. The files share the limit of 100 files and 100 MB that `offloadContent()` keeps its saved results to, and each tool output in a transcript is cut to 100,000 characters. The strategy saves only to a sandbox that is already open. When none is open it logs a warning once and the summary is `textCompaction()`'s. Set `ensureSandbox: true` to start the sandbox for a save.

`withoutInjected(history)` removes the messages eve adds to every request (memory, instructions and state) and the previous checkpoint, its marker and its summary, from a history you send. eve adds memory, instructions and state again after the compaction but not the old checkpoint, so a strategy that wants the old summary to carry on puts it in the new one.

## Compaction on OpenAI models

On OpenAI Responses models (`openai("gpt-...")`, or `"openai/gpt-..."` through AI Gateway), OpenAI does the compacting with the default compaction, which is what `below()` runs. eve sends the turn's request with `compaction_trigger`, and OpenAI returns an encrypted compaction record. That record becomes the history and goes out with every later request, so the model keeps its working state instead of a summary of it. There's nothing to configure. To use text summaries anyway, set `compaction.model`, or set `experimental.compaction` to `textCompaction()`.

The compaction request reuses the turn's prompt cache key, so it reads the cache the turn already built. It holds the stored history, memory and injected messages in it included, but not the client context and announcements eve adds to each request, which come back after. If the call fails or returns no record, eve logs a warning and summarizes only what came after the last record.

With `store: false`, OpenAI rejects input that has no user message, so when nothing from the user follows the record, eve sends `Continue.` after it. With `store: true`, eve points to the record by id. With `store: false`, it sends the record inline, so the session still resumes after OpenAI's retention window.

Only OpenAI can read the record. Through AI Gateway, requests that carry it are limited to `gateway.only: ["openai"]`, and if your `gateway.only` leaves out `openai`, they fail with an error that says so. A model that can't read the record, like Codex or an OpenAI-compatible endpoint, gets the history without it and logs a warning on each request.

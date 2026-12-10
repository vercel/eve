---
issue: https://github.com/vercel/eve/issues/6735
status: in-progress
last_updated: "2026-11-24"
---

# Compaction strategies

> **AI status:** Written entirely by AI; human review pending.

Compaction on `main` is one fixed algorithm: once the next request would pass 90% of the context window, eve summarizes the older history into a text checkpoint. An agent can pick the summary model and the threshold, nothing else. This doc proposes `experimental: { compaction }` on `defineAgent`, a strategy function `(ctx, below)` that decides both when and how the history is rewritten, with eve's own compaction available as `below()`. Stable `compaction` does not change. Providers' own compaction, such as OpenAI's, is not a strategy: the model profile turns it on per provider, with no user setting.

## Why

1. **An agent can't choose how to compact.** Keeping the newest whole turns within a budget, clearing old tool outputs, or keeping only the newest user messages can't be written on eve today.
2. **A text summary loses work on OpenAI models.** In [eve#6735](https://github.com/vercel/eve/issues/6735), OpenAI reports that on Responses models a text rewrite of the history drops reasoning state and details from earlier tool results. In their synthetic task (400 customers, threshold 0.35, `gpt-6.1-sol`) a run with eve's text compaction re-read the same records 680 times, and 12 times with OpenAI's native compaction. At 2,000 customers and 0.9 the text run stopped at the observation limit after 2,100 re-reads. These are the issue author's numbers, not a general speed or cost claim.
3. **Whatever decides when must see the real size and be able to decline.** [eve#5290](https://github.com/vercel/eve/pull/5290) found that a compaction that can't get under the threshold compacts again on every step: ten steps cost $4.19 against $0.67 after the fix.

## Authoring API

A strategy is one function. It receives a context that holds the stored history, and `below`, and returns the history to keep, or `undefined` to keep the history as it is.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { type CompactionStrategy } from "eve/experimental/compaction";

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
      {
        role: "user",
        kind: "context.compaction",
        content: "Summarize the conversation above.",
      },
    ],
  });
  return [
    {
      role: "user",
      kind: "context.compaction",
      content: "Summary of our conversation so far:",
    },
    { role: "assistant", content: text },
    ...history.slice(latest),
  ];
};

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: { compaction: keepLatestTurn },
});
```

`eve/experimental/compaction` exports `CompactionStrategy`, `CompactionContext`, `Below`, `StoredHistoryMessage`, `CompactionOverflowError`, `defaultCompaction()` and `withoutInjected()`. A strategy is set as `experimental: { compaction }` on `defineAgent`. `below()` runs eve's own compaction with the agent's `compaction` options, once per call however often the strategy asks, so `try { ... } catch { return below(); }` is a fallback.

### What the context holds

| Field                                                       | Meaning                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.tokens`                                                | The next request's input tokens: the provider's count for the last request plus eve's estimate of what joined the history since. Includes instructions, tools and recalled memory.                                                                                               |
| `ctx.requested`                                             | `true` only when a client called `session.compact()`.                                                                                                                                                                                                                            |
| `ctx.overflow`                                              | `true` only on the retry after the provider rejected a request as longer than the context window. Never `true` together with `requested`.                                                                                                                                        |
| `ctx.model`                                                 | The session model's `provider`, `modelId`, `contextWindowTokens` and `maxOutputTokens`.                                                                                                                                                                                          |
| `ctx.history`                                               | A copy of the stored history, which the strategy may change.                                                                                                                                                                                                                     |
| `ctx.estimate(messages)`, `ctx.fixedTokens`                 | eve's estimate of a message list, in the provider's units, and what the request holds besides the history.                                                                                                                                                                       |
| `ctx.call({ messages, model?, system?, providerOptions? })` | Calls a model and returns `{ messages, text }`. eve sends exactly `messages`, billed to the compaction. `system` defaults to the agent's instructions, `model` to the turn's model, and no tools are declared. A request past the window rejects with `CompactionOverflowError`. |

The threshold is not on the context. A strategy keeps its own budget, and `below()` uses the agent's `compaction.threshold`.

### Built-in strategies

- `defaultCompaction({ model?, instructions?, threshold? })` is today's text compaction as a helper, and what `below()` runs. It caps oversized tool results in older history and summarizes when capping doesn't fit. `threshold` defaults to 0.9. It counts the 406-token checkpoint prompt it adds, so it starts slightly before the conversation alone reaches the threshold, as `main` does. It reads only the public context.
- `withoutInjected(history)` removes the messages eve adds to every request (memory, instructions, state, the previous checkpoint) so a strategy doesn't summarize them. eve adds them again after the compaction.

## Lifecycle

eve asks the strategy before every model-call attempt, retries included, and on `session.compact()`. It never asks at turn end.

```mermaid
sequenceDiagram
  participant M as eve model loop
  participant S as Strategy
  participant P as Provider
  M->>S: ctx (history, tokens, requested=false, overflow=false), below
  S-->>M: undefined, or a new history
  M->>M: check the result, then store it
  M->>P: model request
  P-->>M: context-overflow error
  M->>S: ctx (overflow=true), below
  S-->>M: a new history
  M->>P: the request again, once
```

- **Overflow.** A provider's context-overflow error compacts and retries the call once, with or without a strategy, as on `main`. With a strategy set, eve asks it once more with `ctx.overflow`.
- **Checks.** eve checks every result before storing it. A result fails the compaction and leaves the history unchanged when it drops a tool call or its result, answers a call twice or before it is made, drops half of a provider-executed exchange, puts a checkpoint in the middle of the messages, removes a user message's `kind`, or doesn't fit the window beside instructions, tools and recall. When a strategy fails, the history stays as it was.
- **Isolation.** The strategy receives a copy of the history, so mutating it changes nothing.
- **Repeat detection.** In development and tests, a strategy that rewrites what it just returned fails, which catches the every-step loop from eve#5290.

## Alternatives

| Approach                                                                                                                     | Why not                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shouldCompact()` plus `compact()` ([eve#5332](https://github.com/vercel/eve/pull/5332))                                     | Two functions for one decision; replaced by authored strategies.                                                                                                                                             |
| A hook calls `ctx.compact()` ([eve#5410](https://github.com/vercel/eve/pull/5410))                                           | Puts "when" in hooks. Owen's research ([eve#5361](https://github.com/vercel/eve/pull/5361)) took the hook trigger out.                                                                                       |
| `compaction: { threshold, compact }` with `ctx.summarize()` ([eve#5573](https://github.com/vercel/eve/pull/5573))            | Parked until history came from one place; [eve#5609](https://github.com/vercel/eve/pull/5609) then gave every model call and `session.compact()` one path, `historyBeforeCall`, which this proposal runs on. |
| A `when` map of session events and fractions, with turn-end compaction ([eve#5661](https://github.com/vercel/eve/pull/5661)) | A second place that decides when, beside the strategy. Deleted with `compactAtTurnEnd` and the event types.                                                                                                  |

## Relation to the session kernel

Owen's [session kernel research](https://github.com/vercel/eve/pull/5644) asks one question before each model call, with size passed as data and `session.compact()` setting a flag. The harness `compact` stage in [eve#6305](https://github.com/vercel/eve/pull/6305) (not on `main`) has `ctx.history`, `tokens` and `requested`, and runs each stage as `(ctx, below)`. A strategy here has the same signature, so it can become a `compact` stage when `defineHarness` lands. It differs in one place: `ctx.overflow` is new, because these PRs add recovery from a provider's overflow error.

## Real-path test

`packages/eve/src/execution/compaction/compaction-evals.integration.test.ts` runs a custom strategy that keeps the latest turn past 20% of the window, plus a manual `session.compact()` eval case.

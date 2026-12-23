## Reasoning effort

`reasoning` sets the model's reasoning effort through AI SDK's provider-agnostic
option. In an authored `agent.ts` with a static model, omit `reasoning` to use
the provider's default.

```ts title="agent/agent.ts"
export default defineAgent({
  model: "openai/gpt-5.5",
  reasoning: "high",
});
```

Supported values are `"provider-default"`, `"none"`, `"minimal"`, `"low"`,
`"medium"`, `"high"`, and `"xhigh"`. The selected model and provider determine
which levels are available and how they map to provider-native settings. Use
`modelOptions.providerOptions` for provider-specific reasoning controls.
A dynamic model selection can return `reasoning` to override the agent setting;
omit it to inherit the agent setting.

Run `eve set model --reasoning high` to update this field from the command line.

## Prompt caching

eve caches prompts automatically for AI Gateway models and for Anthropic models
it recognizes by provider or model id. Set `modelOptions.promptCache` to cache
the system prompt for 1 hour instead of 5 minutes, on a directly called model or
on an Anthropic model through Gateway. It also marks an unrecognized model as
Anthropic, such as a Bedrock application inference profile:

```ts title="agent/agent.ts"
import { bedrock } from "@ai-sdk/amazon-bedrock";
import { defineAgent } from "eve";

export default defineAgent({
  model: bedrock(process.env.BEDROCK_INFERENCE_PROFILE_ARN!),
  modelContextWindowTokens: 200_000,
  modelOptions: {
    promptCache: { anthropic: { ttl: "1h" } }, // or { anthropic: {} } for the default 5m
  },
});
```

Not every Claude model supports a 1-hour cache. A 1-hour write costs 2x the
base input price, against 1.25x for 5 minutes, and applies to every cached
breakpoint, including the conversation's, so it pays off only when the cached
prefix is read again after the 5-minute cache has expired.

On an Anthropic model through Gateway, the default `5m` keeps Gateway's
automatic caching, and eve sets `providerOptions.gateway.cacheAnchorMessageIndex`
to `0` so sessions that share a system prompt share its cache. eve sends
the base part of the system prompt as its own message first, and the sections
that differ by session, such as dynamic instructions, tasks and approvals,
after it, so those sessions share the base. With `1h`, eve
turns Gateway's automatic caching off, including a `gateway.caching: "auto"` you set,
because Gateway ignores a 1-hour TTL under it, and places its own breakpoints, all for 1 hour, as it does on a directly
called model. eve rejects `promptCache` on other
Gateway models; use `providerOptions.gateway.caching` instead.

Set `modelOptions.experimentalCacheAwareWaits: true` (off by default) to announce the active model's Anthropic prompt-cache wait budget (`~5m` / `<=240s` or `~1h` / `<=3000s`) in user-role context messages whenever model caching state changes. This helps models keep sleeps and polls within a warm cache without shortening user-requested delays. Unlike `promptCache`, `experimentalCacheAwareWaits` is accepted on any model, including non-Anthropic AI Gateway models (announcements emit only while the active model has an Anthropic prompt cache). This option is experimental and may change or be removed in any release.

## Compaction

Compaction summarizes older turns as the conversation approaches the context window, and is on by default. The token count includes the fixed checkpoint prompt, so compaction starts before the conversation alone reaches the threshold. Configure `compaction` to lower `threshold` (a fraction from `0` to `1`) or choose a dedicated summary model:

```ts title="agent/agent.ts"
export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  compaction: {
    threshold: 0.75, // default 0.9
    model: "openai/gpt-5.4-mini",
    // modelContextWindowTokens: 128_000, // optional override for unlisted models
  },
});
```

- `compaction.threshold`: fraction of the primary model's context window that triggers compaction (defaults to `0.9`).
- `compaction.model`: optional static AI Gateway model ID, `EveLanguageModel`, or `defineDynamic(fn)` from `eve` used only for generating compaction summaries. Omit it to summarize with the active turn model. Summary calls can't hold a turn for a sign-in, so `compaction.model` does not accept `defineModel` values. On OpenAI Responses models, setting `compaction.model` also switches from OpenAI native compaction to text summaries.
- `compaction.modelContextWindowTokens`: optional override for a static compaction summary model's context window, in tokens. When set, eve uses it verbatim and skips the AI Gateway catalog lookup (same escape hatch as the top-level `modelContextWindowTokens`). A dynamic `compaction.model` can't have a sibling `compaction.modelContextWindowTokens`; return it in a selection object instead.

To choose the summary model per session, such as to keep each tenant's summaries with the provider its turns use, pass `defineDynamic(fn)` from `eve`. eve runs the function only when it compacts. It reads the session and `ctx.model`, the turn's model, and returns a model, a selection object, or `null` to summarize with the turn model:

```ts title="agent/agent.ts"
import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  compaction: {
    model: defineDynamic((ctx) =>
      ctx.session.auth.current?.attributes.region === "eu" ? null : "anthropic/claude-haiku-4.5",
    ),
  },
});
```

The function follows the [dynamic model](/docs/agent-config#choose-the-model-dynamically) rules,
except that `null` falls back to the turn model. Return per-model `modelContextWindowTokens` and
`modelOptions` in a selection object. A dynamic subagent's returned config can't set a dynamic
`compaction.model`. For a user-requested compaction, `ctx.session.auth.current` is the verified
caller of that request, not the previous turn's caller. A dynamic summary model inherits Gateway
routing options, and an existing `gateway.zeroDataRetention: true` setting requires an AI Gateway
model and stays enabled.

eve picks the summary model in this order:

1. A model the [compaction strategy](/docs/experimental/harness) passes itself, such as
   `textCompaction({ model })`.
2. What a dynamic `compaction.model` returns, composed through any `defineHarness({ model })`
   layer for `purpose: "compaction"`. eve runs it only when a compaction call has no explicit
   `model`.
3. A static `compaction.model`, or the turn model when `null` came back or none is set.

See [Default harness](/docs/concepts/default-harness#compaction) for how the loop applies compaction, and [Harness](/docs/experimental/harness) for custom compaction strategies (`textCompaction`, `nativeCompaction`, `referenceCompaction`).

## Runtime limits

`limits` sets eve's runtime caps. `sessionUsage` receives the session's usage
and returns `true` when the session must stop starting model calls:

```ts title="agent/agent.ts"
export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    sessionUsage: ({ window }) =>
      window.inputTokens - window.cacheReadTokens >= 200_000 ||
      window.outputTokens >= 20_000 ||
      (window.costUsd ?? 0) >= 1.5,
    sessionTimeoutMs: 7 * 24 * 60 * 60 * 1_000,
  },
});
```

`sessionTimeoutMs` sets how long any session, including a delegated session,
may sit idle before eve completes it. Omit it for 30 days, or set it to `false`
to disable the timeout. The idle window starts when the session is created. It
restarts each time a turn ends, including turns that clear or compact the
context or are cancelled. A session never expires while a turn is open, such as while its
[tasks](/docs/tools/tasks) work or it waits for a person to answer. Process restarts
don't change the window.

When the window elapses, eve emits `session.ended` with `outcome: "completed"`
and releases the channel addresses, such as a Slack thread, that route messages
to the session. The next message at that address starts a new session. To carry the earlier conversation over, pass it as
[prior history](/docs/channels/eve#start-from-prior-history). A session with
[zero retention](#run-data-retention) loses its stored payloads when it ends.

`sessionUsage` gets two `TokenUsage` records, a type exported from `eve`. `total` is everything the session has
spent, and `window` is what it spent since the last approved continuation. Each
record has these fields:

| Field              | Meaning                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inputTokens`      | All input, including cache reads and writes.                                                                                                       |
| `cacheReadTokens`  | History the provider replays from its prompt cache on every step. Subtract it from `inputTokens` to count only new input.                          |
| `cacheWriteTokens` | Input written to the prompt cache.                                                                                                                 |
| `outputTokens`     | Generated output.                                                                                                                                  |
| `costUsd`          | Model token cost in US dollars that AI Gateway reports with each step. Excludes tool and infrastructure spend. Unset when no step reported a cost. |

`window` is `total` minus the session's
[total](/docs/concepts/sessions-runs-and-streaming#replies-and-narration) when its
own budget prompt was last accepted. Before the first approval, it equals
`total`. Accepting a budget prompt that a subagent passed up starts the
subagent's window, not the parent's. The window survives redeploys and
replays.

Omit `sessionUsage` to stop at `40_000_000` new input tokens per window:

```ts
({ window }) => window.inputTokens - window.cacheReadTokens >= 40_000_000;
```

`sessionUsage` can raise its threshold after each approval. This limit asks
at 20,000 new input tokens, then at 40,000, 80,000, and so on:

```ts title="agent/agent.ts"
export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    sessionUsage: ({ total, window }) => {
      const used = total.inputTokens - total.cacheReadTokens;
      // Usage when the last continuation was approved; 0 before the first.
      const approvedAt = used - (window.inputTokens - window.cacheReadTokens);
      // Double past it, so each approval allows twice the usage before the next prompt.
      let next = 20_000;
      while (next <= approvedAt) next *= 2;
      return used >= next;
    },
  },
});
```

Set `sessionUsage: false`, or a callback that always returns `false`, to leave
sessions uncapped. To fail the session immediately instead of asking a person
for approval, pass the structured form `{ limit, onExceed }` with
`onExceed: "fail"` (`onExceed` defaults to `"ask"`):

```ts title="agent/agent.ts"
export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    sessionUsage: {
      limit: ({ total }) => (total.costUsd ?? 0) >= 5,
      onExceed: "fail", // default "ask"
    },
  },
});
```

With `onExceed: "fail"`, eve terminates the session immediately with
`SESSION_USAGE_LIMIT_REACHED` as soon as `limit` returns `true`—even in
interactive sessions that can request human input.

eve calls a `sessionUsage` callback before each model call
once the window has usage. The model call that crosses a limit finishes, because
exact usage arrives after the call completes. Under the default `"ask"` policy,
before the next model call, eve pauses the turn (`turn.paused`) and sends a
continuation prompt:

| Option       | Result                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Continue** | Starts a new window and resumes the same turn.                                                                                                                                 |
| **Stop**     | Cancels the turn (`turn.settled` with `outcome: "cancelled"`), not an error. The session stays resumable, but because it is still over budget, the next message prompts again. |

Declining a delegated child's prompt cancels the root turn and the whole
delegation tree, so the parent never receives an error result it could retry.

A message that answers neither option waits behind the open prompt. It starts
no second prompt or turn. After **Continue**, the paused turn receives it
(`delivery.consumed`).

If an earlier deployment showed the continuation prompt, that turn has already
ended. A message that answers neither option waits behind the prompt and emits
no event until **Continue**. **Continue** starts a new turn that receives the
waiting message once.

Some sessions can't request input from a human, such as markdown schedules and
delegated runs without input proxying. They skip the prompt and fail the next
model call with `SESSION_USAGE_LIMIT_REACHED`. Its details carry the `total` and
`window` usage the check saw.

Each subagent session checks its own usage against its own `sessionUsage`, or
the root agent's when it authors none. A dynamic subagent always uses the root
agent's. Remote agents run under their own deployment's limits.

A child's usage, including its own subagents', also counts in the parent's
usage. Approving a continuation starts a new window without erasing `total`.
The parent counts delegated usage at these points:

| Delegated work                                           | Counts against the parent                                                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Agent task                                               | With each reply. A turn with no reply, such as a cancelled one, counts with the next reply, or when the turn ends if no call waits. |
| `ctx.agent` session from any other `serve` workflow tool | The same way as an agent task.                                                                                                      |
| `ctx.agent` session from an `execute` or `task` tool     | When the tool finishes.                                                                                                             |
| Remote agent                                             | The same way as an agent task, cost included.                                                                                       |

Some delegated usage doesn't count against the parent:

- A `ctx.agent` turn still running when its workflow tool finishes or is cancelled.
- The `ctx.agent` usage of an `execute` tool whose parent turn is cancelled while it waits.
- What a cancelled agent task's own subagents spend after the task reports its cancelled turn.

A cancelled agent task ends and sends no further reply. Usage the cancelled run
reported up to that point still counts against the parent when its usage report
or final outcome arrives.

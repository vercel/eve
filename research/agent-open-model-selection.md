---
issue: "#7479"
status: implemented
last_updated: "2026-12-08"
---

# Open-ended model and reasoning selection for `agent()`

## Summary

`agent({ models })` from `eve/tools/agent` previously accepted only a static record of named model options. This plan extends `models` with two open-ended forms so the root agent can choose any tool-capable AI Gateway model and reasoning effort per delegated task, while allowing hosts to wrap each selection with per-caller credentials, billing, or provider options.

## Authoring API

`agent({ models })` from `eve/tools/agent` accepts three `models` shapes:

1. **Static record** (`Readonly<Record<string, AgentToolModel>>`): unchanged schema, keys, and behavior.
2. **Wildcard** (`models: "*"`): lets the model pick any tool-capable AI Gateway language model and optional reasoning effort.
3. **Resolver callback** (`models: (selection, ctx) => DynamicModelResult | Promise<DynamicModelResult>`): validates and resolves the model name against AI Gateway before spawning the child session, then evaluates the callback inside the child session with `{ model, reasoning, modelContextWindowTokens? }` and `DynamicModelContext`.

```ts
// agent/tools/agent.ts
import { agent } from "eve/tools/agent";

export default agent({ models: "*" });
```

```ts
// agent/tools/agent.ts
import { agent } from "eve/tools/agent";

export default agent({
  models: (selection, ctx) => ({
    model: selection.model,
    reasoning: selection.reasoning,
    modelOptions: {
      providerOptions: { gateway: { user: ctx.session.auth.current?.principalId ?? "anon" } },
    },
  }),
});
```

`ctx.agent(name, options)` also accepts a standalone `reasoning?: AgentReasoningDefinition` option so delegated sessions can override reasoning effort without replacing the model.

## Tool input schema

Static `agent({ models: { ... } })` keeps its existing `{ message, model? }` schema with `model.enum` and no `reasoning` field.

With `models: "*"` or a resolver callback, the tool exposes:

- `message` (required `string`)
- `model` (optional free-form `string` without `enum`)
- `reasoning` (optional `string`, `enum: ["none", "minimal", "low", "medium", "high", "xhigh"]`)

Both forms set `availableInSubagents: false`. A task keeps the model and reasoning effort it started with; continuations may omit or repeat them and fail if they request different values.

## Resolution and matching rules

Before a child session is created, `resolveOpenAgentModel` loads the AI Gateway catalog from `/v1/models` through a process-local cache (5 s timeout, 8 MB body cap, 15 min fresh TTL, deduplicated in-flight refresh, stale-while-error fallback, 60 s failure cooldown, and cold-start fallback to build-time `modelMetadata`).

Eligible models have `type === "language"` and `"tool-use"` in `tags`. Exact ID matches that are not tool-capable language models fail immediately with a clear error.

Queries are trimmed, capped at 160 characters, and matched in four tiers:

1. **Exact ID** (case-insensitive). Slash-qualified queries with no exact match skip directly to Tier 4 and never auto-select another model.
2. **Exact normalized slug, display name, or full ID** (`value.toLowerCase().replace(/[^a-z0-9.]+/gu, " ").trim()`).
3. **Whole-token subset match** against normalized slug, name, and ID, suppressing speed/variant siblings (`-fast`, `-highspeed`, `-lightning`, `-ultraspeed`, `-ultrafast`, `-thinking`) when their base ID exists and the query does not name that suffix. If no matches exist with `.` preserved, Tier 3 retries with `.` treated as whitespace while preserving token multiplicity.
4. **Closest suggestions**: scores eligible models by token overlap, prefix/substring similarity, and recency above a minimum similarity threshold, returning up to 6 candidates (or none when unrelated).

When live `/v1/models` capabilities are available, requested reasoning efforts (other than `"provider-default"`) are validated against `reasoning_options` efforts filtered to `["none", "minimal", "low", "medium", "high", "xhigh"]` plus `"none"` when `{ type: "toggle" }` is present. Any resolution failure throws `NonRetryableError` before child session creation with candidate lines formatted as `- <id> (<name>) — reasoning: <levels>` and retry guidance.

## Durability and precedence boundary

```
tool call (model?, reasoning?)
  -> agentModelsServeWorkflow / code-mode agent-call
  -> openAgentSessionStep -> roster.runtimeOverrides
       |-- model omitted + reasoning set -> { reasoning }
       |-- models: "*" -> { model: { id, contextWindowTokens?, reasoning: reasoning ?? "provider-default" } }
       |-- models: fn  -> { model: { id, contextWindowTokens?, reasoning: reasoning ?? "provider-default",
                                     source, sourceModelResolver: true } }
  -> child session
       |-- parentModel evaluates fn(selection, ctx) inside ctx.keep(..., { choosesModel: true })
       |   preserving live contextWindowTokens when fn returns the same model ID
       |-- call.ts reasoning precedence:
             options.reasoningOverride
             ?? AgentSessionRuntimeOverridesKey.reasoning
             ?? reference.reasoning
             ?? agentSettings(runtime).reasoning
```

Switching models without passing `reasoning` sets `reference.reasoning = "provider-default"` so a static root `reasoning` in `agent.ts` never leaks onto an incompatible target model. Remote targets reject `reasoning` overrides with `NonRetryableError`, matching `model` overrides.

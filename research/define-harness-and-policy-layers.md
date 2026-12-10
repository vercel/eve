---
issue: https://github.com/vercel/eve/stack/7449
status: in-progress
last_updated: "2026-12-10"
---

# `defineHarness` v2 and policy as harness layers

> This document updates the v1 architecture that landed with #7406 and Stack #7449. It records the v2 simplifications: promoting `call` to a first-class stage, evaluating stages as a fixed DAG with static `activeStages` fast-paths, separating static `provideTools` from pure JSON `tools()` shaping, unifying turn and compaction model selection under one `model` stage, removing `name` / `disable` magic-string splicing, and keeping HITL answer intake cleanly in the engine below `extends: false`.

## The short version

A lot of what makes eve dependable is operational behavior rather than safety. When a provider rejects an image, eve retries without it. When `maxOutputTokens` is rejected, eve lowers the cap. When a reply hits the output length limit or answers a structured-output turn in prose, eve nudges the model to continue. Each of these behaviors is middleware around one stage of the agent loop.

In v1 (#7406), eve moved those policies into `defaultEveHarness`, but the internal implementation still relied on five private escape hatches that users couldn't touch: a `recoveryRules` `WeakMap`, a `DefaultModelRetryLayer` symbol, a `WeakSet`-gated `defineInternalHarness({ call, intake })`, a `defaultCompactionOptionsOf` `WeakMap` keyed off `layer.name === "eve/compaction"`, and `ModelMaxOutputTokensKey` / `DisabledProviderToolsKey` hacks on `ctx.store`. On top of that, v1 exposed `name` and `disable: ["eve/..."]` magic strings, which risked semver-locking internal provider workarounds as public API.

`defineHarness` v2 removes every one of those escape hatches:

1. **No public `policies` config blob and no `disable: ["eve/..."]` magic strings.** Users compose on top of eve's defaults via `below()`, or opt out of operational defaults en masse with `extends: false` while keeping authored `defineAgent` declarations and safety limits underneath.
2. **`call(ctx, below)` is a first-class stage.** All six model-call recovery policies (`retry`, `empty-response`, `max-output-tokens`, `unsupported-provider-tools`, `degrade-images`, `compact-on-overflow`) are ordinary `defineHarness({ call })` layers using plain `defineState` and clean `HarnessCallRequest` overrides — and users get the exact same stage for 6-line model fallback chains or custom degradation.
3. **Static `provideTools` is separate from pure JSON `tools(ctx, below)` shaping.** Executable tools enter the static tool table and declaration-version hash once at composition time; `tools(ctx, below)` only filters, reorders, defers, or edits descriptions.
4. **Stages evaluate as a fixed DAG with an `activeStages` bitmask.** Stages run strictly in order (`model` → `tools` → `instructions` → `context` → `compact` → `request` → `call` → `next`) with pre-resolved read-only snapshots (`ctx.model`, `ctx.tools`, `ctx.instructions`) instead of lazy re-entrant thunks. Untouched stages skip `HarnessContext` construction and onion dispatch in O(1).
5. **One composable `model` stage handles both turns and compaction (`purpose: "turn" | "compaction"`).** Static `compaction.model`, dynamic `compaction.model: defineDynamic(...)` (#6602), and user `defineHarness({ model })` compose through one onion, and `ctx.call()` inside `compact(ctx, below)` inherits the resolved compaction model uniformly for both built-in and user compaction layers.
6. **HITL answer intake stays below `extends: false` in the engine.** Typed-answer parsing and stale-click protection operate on raw deliveries before a turn opens; keeping them in `harness/hitl/` avoids smuggling an internal `intake` stage into `HarnessDefinition`.

## Architecture: fixed DAG and three layers

Every turn evaluates stages strictly top-to-bottom along one directed acyclic graph, with read-only post-commit `on` observers hanging off committed session events:

```text
  model ──▶ tools ──▶ instructions ──▶ context ──▶ compact ──▶ request ──▶ call ──▶ next
    │         │            │              │           │           │          │        │
    │         ▼            ▼              ▼           │           ▼          │        ▼
    └───▶ ctx.model   ctx.tools   ctx.instructions ───┴───────▶ full      attempt   turn
                                                              snapshot    wrapper   loop
                                                                                     │
                                                                       (post-commit) ▼
                                                                                     on
```

Because each stage only reads snapshots from stages to its left, re-entrant cycles (like `instructions` calling `ctx.harness.tools()` while `tools` calls `ctx.harness.instructions()`) are structurally impossible. At `defineHarness()` composition time, eve computes a static `activeStages` bitmask across the stack so untouched stages skip `HarnessContext` allocation and onion dispatch completely.

Orthogonally, eve enforces a strict three-tier boundary:

```text
┌────────────────────────────────────────────────────────────────────────┐
│  Tier 1 — User & extension layers (defineHarness)                      │
│    stack with arrays or `use`, wrap defaults with `below()`,           │
│    or drop every operational default with `extends: false`             │
├────────────────────────────────────────────────────────────────────────┤
│  Tier 2 — Default eve operational harness (defaultEveHarness)          │
│    honest defineHarness layers using the exact same primitives:        │
│    call: compact-on-overflow · degrade-images · empty-response ·       │
│          max-output-tokens · unsupported-provider-tools · retry        │
│    compact: defaultCompaction (native OpenAI or text summarization)    │
│    next: missing-final-output · length-continuation                    │
├════════════════════════════════════════════════════════════════════════┤
│  Tier 3 — Sealed floor (always runs, below `extends: false`)           │
│    agent's own authored tools, instructions, connections, skills       │
│    spend cap (limits.sessionUsage) · approval gates & responder auth · │
│    HITL delivery intake (typed answers, stale-click normalization) ·   │
│    tool declaration-version checks · OAuth sign-in · v27 event stream  │
└────────────────────────────────────────────────────────────────────────┘
```

### The stages

| Stage          | Runs when                                         | Pre-resolved snapshots on `ctx`                                                                  | What `below()` returns at the bottom          |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `provideTools` | Once at composition time (`stackOf`)              | None (static `defineTool()` map)                                                                 | Static tool table entries                     |
| `model`        | Selecting turn or compaction model (`purpose`)    | `purpose`, `turnModel` (when compacting)                                                         | Configured turn or compaction model           |
| `tools`        | Each model step (pure JSON shaping only)          | `ctx.model`                                                                                      | Agent, `provideTools`, and connection entries |
| `instructions` | Each model step                                   | `ctx.model`, `ctx.tools`                                                                         | Agent and eve system prompt sections          |
| `context`      | Once when a turn starts (persisted per turn)      | `ctx.model`, `ctx.tools`, `ctx.instructions`                                                     | Lower anchored context (e.g. memory recall)   |
| `compact`      | Before each model call and on `session.compact()` | `HarnessCompactContext` (`HarnessContext` + `ctx.call()`, `tokens`, `fixedTokens`, `estimate()`) | Built-in `defaultCompaction`                  |
| `request`      | Every model attempt (ephemeral)                   | `ctx.model`, `ctx.tools`, `ctx.instructions`                                                     | Assembled request for that attempt            |
| `call`         | Wrapping every model attempt (turn + compaction)  | `ctx.model`, `ctx.request`, `ctx.hasEmittedOutput`, `ctx.compact()`                              | Provider `streamText()` attempt               |
| `next`         | On turn input, after model/tool calls, on tasks   | `ctx.model`, `ctx.tools`, `ctx.instructions`, `ctx.lastStep`                                     | Kernel's default next action                  |
| `on`           | After session events commit (observer-only)       | Session frame + history                                                                          | Nothing; handler errors are logged only       |

## Why no `policies` config blob or `disable: ["eve/..."]` magic strings

Provider workarounds age poorly. Today Anthropic rejects >5 MB images, OpenAI rejects `web_search_call.action.sources` on some models, and reasoning models occasionally spend their entire output budget thinking without emitting text. Turning each workaround into a named public key — either `policies: { degradeImages: false }` on `defineAgent` or `disable: ["eve/degrade-images"]` on `defineHarness` — semver-locks internal quirks forever and forces a 90-line N-way tree-splicing engine inside `stackOf()`.

Instead, v2 gives users two clean, durable operations:

- **Compose above the defaults (`below()`):** wrap any stage (`call`, `compact`, `next`, `request`, `model`, `tools`, `instructions`, `context`) to intercept errors, rewrite prompts, substitute a fallback model, or short-circuit before eve's defaults run.
- **Opt out en masse (`extends: false`):** drop `defaultEveHarness` cleanly and build from the sealed floor up, keeping authored tools/instructions and all safety invariants intact.

## What changed from v1 to v2

Every internal mechanism that used a private backdoor in v1 now runs on the exact same `defineHarness` primitives users get.

<details>
<summary>Escape hatches deleted in v2</summary>

| Removed v1 mechanism                                                       | Replaced in v2 by                                                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `recoveryRules` `WeakMap` + `recoveryLayer()` + `recoverCall()`            | First-class `defineHarness({ call })` onion (6 honest layers in `default-policies.ts`)                                    |
| `defineInternalHarness()` + `internalLayers` `WeakSet`                     | First-class `call` on `defineHarness`; HITL intake in `harness/hitl/` below `extends: false`                              |
| `InternalHarnessCallContext` (`store`, `retryPolicies`)                    | Plain `HarnessCallContext` + `defineState` + `CompactionStageError` non-retryable wrapper                                 |
| `trailingUserNote`, `extraSystemNote`, `strippedImages`                    | Clean `HarnessCallRequest` (`messages`, `instructions`, `model`, `maxOutputTokens`, `reasoning`, `disabledProviderTools`) |
| `ModelMaxOutputTokensKey` & `DisabledProviderToolsKey`                     | Plain `defineState("eve/max-output-tokens", ...)` & `defineState("eve/unsupported-provider-tools", ...)`                  |
| `[DefaultModelRetryLayer]` symbol + `AfterModelRetry`                      | Honest `defineHarness({ next })` layers reading `ctx.lastStep` and `ctx.continuations`                                    |
| `layer.name === "eve/compaction"` + `defaultCompactionOptionsOf` `WeakMap` | Unified `resolveModel({ purpose: "compaction", turnModel })` + uniform `ctx.call()` default                               |
| `name` / `disable` N-way tree splicing in `stackOf()`                      | Straight-line stack flattening + static `activeStages` bitmask                                                            |
| Lazy async `ctx.harness.tools()` / `ctx.harness.instructions()`            | Fixed-DAG read-only snapshots (`ctx.model`, `ctx.tools`, `ctx.instructions`)                                              |
| Mid-turn `defineTool()` fabrication inside `tools()`                       | Static `provideTools` + pure JSON `tools(ctx, below)` shaping                                                             |

</details>

### Before and after: model-call recovery as honest `call` layers

In v1, recovery rules were hidden behind a private `WeakMap` and executed by a bespoke `recoverCall()` state machine with `once: true`, `transport: true`, `state.lastRule`, and one-off request fields (`trailingUserNote`, `extraSystemNote`, `strippedImages`).

In v2, the six default recovery layers compose as an ordinary middleware onion from outermost to innermost:

```text
compact-on-overflow           catches overflow once → await ctx.compact({ overflow: true }) → retry below()
 └─ degrade-images            catches image rejection once → rewriteHistory + strip messages → retry below()
     └─ empty-response        catches EmptyModelResponseError ≤3x → append nudge + retryReason → retry below()
         └─ max-output-tokens reads/persists cap via defineState → retries with lower maxOutputTokens
             └─ unsupported-provider-tools  reads/persists disabled tools via defineState (skips if retryReason === "empty-response")
                 └─ retry     innermost: backs off & retries transient errors on the exact same request
                     └─ streamText() + credential renewal
```

Because the onion order encodes the interaction naturally, every subtle cross-rule invariant falls out without flags:

- `empty-response` sits outside `retry`, so a transient 503 on a nudged attempt automatically retries with the exact same nudge and `reasoning: "low"`.
- `empty-response` sits outside `unsupported-provider-tools` and sets `retryReason: "empty-response"`, so a rejected nudge never falsely disables provider tools.
- `empty-response` sits outside `max-output-tokens`, so empty-response retry counts are never reset by a mid-call output-cap recovery, while `defineState` preserves the lowered cap across subsequent retries and turns.
- `compact-on-overflow` sits outermost and calls `await ctx.compact({ overflow: true })`, which refreshes the call's base `messages` and `instructions` before retrying `below()`.

<details>
<summary>Before (v1) vs After (v2): recovery layer and user fallback chain</summary>

**Before (v1 — private `WeakMap` + `ctx.store` hack + one-off flags):**

```ts
recoveryLayer({
  name: "eve/max-output-tokens",
  initial(ctx) {
    const maxOutputTokens = ctx.store?.get(ModelMaxOutputTokensKey)?.[ctx.modelId];
    if (ctx.request.maxOutputTokens === undefined && maxOutputTokens !== undefined) {
      return { maxOutputTokens };
    }
  },
  recover(ctx, error) {
    const adjustment = nextMaxOutputTokensOverride(
      error,
      ctx.request.maxOutputTokens,
      ctx.attemptedMaxOutputTokens(),
    );
    if (adjustment === undefined) return;
    ctx.store?.set(ModelMaxOutputTokensKey, {
      ...ctx.store.get(ModelMaxOutputTokensKey),
      [ctx.modelId]: adjustment.next,
    });
    return { maxOutputTokens: adjustment.next };
  },
});
```

**After (v2 — honest `defineHarness({ call })` + plain `defineState`):**

```ts
const maxOutputTokensState = defineState<Readonly<Record<string, number | null>> | undefined>(
  "eve/max-output-tokens",
  () => undefined,
);

const maxOutputTokens = defineHarness({
  async call(ctx, below) {
    const cached = ctx.model.id.length > 0 ? maxOutputTokensState.get()?.[ctx.model.id] : undefined;
    let cap = ctx.request.maxOutputTokens !== undefined ? ctx.request.maxOutputTokens : cached;
    for (;;) {
      try {
        return await below(
          cap !== ctx.request.maxOutputTokens ? { maxOutputTokens: cap } : undefined,
        );
      } catch (error) {
        const adjustment = nextMaxOutputTokensOverride(error, cap, ctx.attemptedMaxOutputTokens());
        if (adjustment === undefined) throw error;
        cap = adjustment.next;
        if (ctx.model.id.length > 0) {
          maxOutputTokensState.update((prev) => ({ ...prev, [ctx.model.id]: adjustment.next }));
        }
      }
    }
  },
});
```

**And users get the exact same primitive for a 6-line model fallback chain:**

```ts
const fallbackChain = defineHarness({
  async call(ctx, below) {
    try {
      return await below();
    } catch (error) {
      if (ctx.hasEmittedOutput) throw error;
      return await below({ model: "openai/gpt-5.4" });
    }
  },
});
```

</details>

### Before and after: static `provideTools` vs pure JSON `tools(ctx, below)`

In v1, `tools()` accepted both static tool maps and functions that returned newly fabricated `defineTool({ execute })` closures mid-turn. Rebuilding schemas and declaration-version hashes on every model step added per-step overhead and blurred the line between declaring an executable capability and shaping what the model sees on this step.

In v2:

- **`provideTools`** declares harness-bundled executable tools statically. eve compiles and hashes their declaration versions once at composition time.
- **`tools(ctx, below)`** is strictly pure JSON shaping over `Readonly<Record<string, HarnessTool>>` — filter, reorder, toggle `deferred`, or edit `description` (which still updates the declaration version so approval drift checks stay airtight). Returning a `defineTool()` entry from dynamic `tools()` throws an actionable error pointing to `provideTools`.

<details>
<summary>Before (v1) vs After (v2): providing and shaping tools</summary>

**Before (v1 — mid-turn closure fabrication + lazy thunk in `request`):**

```ts
defineHarness({
  tools: async (ctx, below) => {
    const current = await below();
    return {
      ...current,
      ping: defineTool({
        description: "Returns pong.",
        execute: async () => ({ pong: true }),
        inputSchema: {},
      }),
    };
  },
  request: async (ctx, below) => {
    const req = await below();
    const instructions = await ctx.harness.instructions();
    return { ...req, instructions: [...instructions, "Extra note."] };
  },
});
```

**After (v2 — static `provideTools`, pure JSON `tools()`, synchronous DAG snapshots):**

```ts
defineHarness({
  provideTools: {
    ping: defineTool({
      description: "Returns pong.",
      execute: async () => ({ pong: true }),
      inputSchema: {},
    }),
  },
  tools: async (ctx, below) => {
    const { blocked_tool: _blocked, ...rest } = await below();
    return {
      ...rest,
      ...(rest.deferred_tool && { deferred_tool: { ...rest.deferred_tool, deferred: true } }),
    };
  },
  request: async (ctx, below) => {
    const req = await below();
    return { ...req, instructions: [...ctx.instructions, "Extra note."] };
  },
});
```

</details>

### Unified `model` stage (`purpose: "turn" | "compaction"`) and `#6602`

In v1, compaction model selection had an awkward split:

- `compaction/step.ts` inspected `layer.name === "eve/compaction"` to give the built-in layer `defaultCompactionOptionsOf(ctx)` (with `settings.compactionModel`), while user `compact(ctx, below)` layers calling `ctx.call({ messages })` fell back to the turn model and ignored `compaction.model`.
- Supporting dynamic `compaction.model: defineDynamic(...)` (#6602) would have required duplicating model-resolution caching outside `HarnessStack`.

In v2, `HarnessLayer.resolveModel` and `defineHarness({ model })` take `purpose: "turn" | "compaction"` (plus `turnModel` when compacting):

- **Static `compaction.model`** compiles into a `resolveModel` layer (`compactionModelLayer`) that answers `purpose === "compaction"` and delegates `purpose === "turn"` to `below()`.
- **Dynamic `compaction.model: defineDynamic(...)` (#6602)** drops into the exact same slot via `dynamicSlotLayer(..., { modelPurpose: "compaction" })` — zero separate compaction-model engine and zero changes to `compaction/step.ts`.
- **User `defineHarness({ model })`** sits above both, sees `ctx.purpose` and `ctx.turnModel`, and can override either turn or compaction models in one place.
- **`compact(ctx, below)`** stays a real async function with `await ctx.call(...)` (no `{ summarize }` config DSL). `ctx.call({ messages, system, model? })` **always** defaults `model` to the compaction model resolved through `resolveModel({ purpose: "compaction", turnModel })` (falling back to `turnModel`) for **both** built-in and user `compact` layers.
- **Unified `HarnessCompactContext` and `HarnessModelSnapshot`:** Every stage on `defineHarness` (`tools`, `instructions`, `context`, `compact`, `request`, `call`, `next`) shares the same `HarnessModelSnapshot` (`{ id, provider?, contextWindowTokens?, maxOutputTokens?, reasoning? }`), and `HarnessCompactContext` extends `HarnessContext` (full `SessionFrame` + `input` + `model` + `tools` + `instructions`) with `history: readonly StoredHistoryMessage[]`, `requested`, `overflow`, `tokens`, `fixedTokens`, `estimate()`, `call()`, and `abortSignal`. The existing `eve/experimental/compaction` `CompactionContext` (`model.modelId`, `model.provider`) adapts cleanly at the `experimental.compaction` boundary with zero breaking public API change.

<details>
<summary>Example: dynamic compaction model routing + custom compaction strategy</summary>

```ts
const compactionRouter = defineHarness({
  model: (ctx, below) => {
    if (ctx.purpose === "compaction") {
      return ctx.turnModel?.id.startsWith("anthropic/")
        ? "anthropic/claude-haiku-4.5"
        : "openai/gpt-5-mini";
    }
    return below();
  },
  compact: async (ctx, below) => {
    if (!ctx.requested && !ctx.overflow && ctx.tokens < 80_000) return undefined;
    // ctx.call() automatically inherits the compaction model chosen above
    const { text } = await ctx.call({
      messages: [
        ...ctx.history,
        { content: "Summarize key decisions.", kind: "user", role: "user" },
      ],
    });
    return [{ content: text, kind: "context.compaction", role: "user" }, ...ctx.history.slice(-2)];
  },
});
```

</details>

### Why HITL answer intake stays below `extends: false`

In v1, `textAnswersPolicy()` and `staleAnswersPolicy()` were wrapped in `defineInternalHarness({ name: "eve/...", intake })` and guarded by an `internalLayers` `WeakSet` so users couldn't forge an `intake` stage.

Unlike the loop stages (`model` → `next`), HITL delivery intake runs before a turn even opens, operating directly on `HarnessStepInput`, `SessionView`, and `deliveryId` receipts:

- **Stale-answer normalization (#7377)** is a delivery-integrity guard preventing repeat clicks on settled approvals from withdrawing a subsequent open prompt.
- **Typed-answer parsing** bridges text-only channels (Slack, CLI, SMS) to open approval/limit prompts and is already controlled per channel via `config.typedAnswers`.

Keeping `resolveHumanIntake()` cleanly in `harness/hitl/default-intake.ts` and calling it directly from `execution/hitl/intake.ts` keeps HITL protocol correctness below `extends: false` alongside responder authorization and `limits.sessionUsage`, while deleting `defineInternalHarness` and its `WeakSet` gate completely.

## Honest trade-offs and roadmap

- **No per-workaround opt-out strings (`disable: ["eve/..."]`):** An agent that specifically wants to disable only image degradation without writing a custom `call` layer cannot pass a single magic string. It either intercepts image errors in a small `call` layer above `defaultEveHarness` (before `degrade-images` sees them) or opts out with `extends: false`. This is an intentional trade-off: avoiding semver-locked workaround identifiers keeps eve free to evolve or retire provider fixes cleanly.
- **No mid-turn executable tool fabrication in `tools()`:** Tools whose execute bodies close over per-turn values must be declared statically in `provideTools` and read per-turn state from `defineState` or tool context, while `tools(ctx, below)` decides visibility, ordering, deferral, and descriptions. This guarantees stable tool declaration hashes and zero per-step schema compilation.
- **Observer-only `on` handlers:** `on` handlers remain strictly read-only post-commit observers whose errors are logged and never fail a turn. Control-flow decisions belong in `next`, `call`, or `compact`.
- **Canonical `EveMessage` / `EvePart` and `ModelCallError` (PR C1 + C2):**
  - `defineHarness` (`HarnessContext.history`, `HarnessCompactContext.history`, `HarnessRequest.messages`, `HarnessCallRequest.messages`, `HarnessAction`) and chunked `SessionRecord` storage (`chunk:<sha256>`) speak eve-owned, JSON-serializable `EveMessage` (4 roles) and `EvePart` (6 canonical variants: `text`, `reasoning`, `file` with `base64` / `url` / `blob` / `provider` source, `tool-call`, `tool-result`, and `provider-opaque`), isolating AI SDK `ModelMessage` translation strictly to `execution/model-port/message-codec.ts`.
  - Model-port failures crossing `below()` into `call(ctx, below)` are classified once into a structured `ModelCallError` (`kind: "eve.model_error"`, `retryable`, `reason: ModelErrorReason` with 8 variants: `rate_limit`, `transient`, `context_overflow`, `empty_response`, `content_filtered`, `auth`, `request_rejected`, `unknown`) guarded by `isModelCallError(err)`. Provider-specific 400 quirks (image size limits, `maxOutputTokens` caps, unsupported provider tools) stay internal under `{ kind: "request_rejected", status: 400 }` rather than leaking into `ModelErrorReason`.

## Recipes

<details>
<summary>Recipe 1: direct operator reply without calling a model (#7371)</summary>

```ts
const directOperatorReply = defineHarness({
  next: (ctx, below) => {
    if (ctx.reason !== "input") return below();
    if (ctx.input.startsWith("/say ")) {
      return { settle: { text: ctx.input.slice(5) } };
    }
    return below();
  },
});
```

</details>

<details>
<summary>Recipe 2: deterministic pre-fetch and a bounded citation check</summary>

```ts
const verifiedSupportHarness = defineHarness({
  next: async (ctx, below) => {
    if (ctx.reason === "input") {
      return { call: [{ tool: "lookup_account", input: { scope: "current" }, tag: "prefetch" }] };
    }
    if (ctx.reason === "call" && ctx.calls.some((c) => c.tag === "prefetch")) {
      return { model: true };
    }
    const action = await below();
    if (ctx.reason === "model" && "settle" in action) {
      const text = typeof action.settle === "string" ? action.settle : action.settle.text;
      if (!text?.includes("docs.acme.com")) {
        return {
          model: {
            message:
              "Cite the exact docs.acme.com policy URL supporting your answer before replying.",
          },
        };
      }
    }
    return action;
  },
});
```

Tool calls issued via `{ call }` run through standard input validation, approval gates, declaration-version checks, `endsTurn` checks, and call receipts, bounded by `MAX_HARNESS_NEXT_STEPS = 25`.

</details>

<details>
<summary>Recipe 3: stricter token estimate wrapping default compaction (#7285)</summary>

```ts
const denseCompaction = defaultCompaction({ threshold: 0.7 });

const strictCompactionHarness = defineHarness({
  compact: async (ctx) => {
    const estimated = Math.ceil(JSON.stringify(ctx.history).length / 1.4);
    const tokens = estimated + ctx.fixedTokens;
    const limit = ctx.model.contextWindowTokens;
    if (!ctx.requested && !ctx.overflow && limit !== undefined && tokens < limit * 0.7) {
      return undefined;
    }
    return await denseCompaction({ ...ctx, tokens });
  },
});
```

Because `ctx.call()` inside `denseCompaction` inherits the model chosen by the unified `model` stage (`purpose: "compaction"`), this layer composes automatically with `compaction.model`, #6602's dynamic compaction model, and any user `defineHarness({ model })` layer.

</details>

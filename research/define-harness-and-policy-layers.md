---
issue: https://github.com/vercel/eve/stack/7449
status: in-progress
last_updated: "2026-12-11"
---

# `defineHarness`: composing policies for durable agents

An author can change one aspect of the agent loop without implementing the rest. The same TypeScript layer runs in an embedded session and on a durable host. The host owns execution, persistence and enforcement. The harness decides what to ask the model, how to recover and when to continue.

## Authoring and composition

```ts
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
      )
        throw error;
      return below({ model: "openai/gpt-5", reasoning: "low" });
    }
  },
});

export default defineHarness({ use: [concise, fallback] });
```

`defineHarness` returns an opaque `Harness`. A layer wraps its `use` children; earlier siblings wrap later ones. `below()` delegates to the next implementation of this stage, not the next stage. Returning a value directly replaces the downstream decision. Within one evaluation of a layer, ordinary `below()` calls share the same promise, including a rejection. A new evaluation gets a new promise. Only `call` can start another attempt.

```ts
const standalone = defineHarness({
  extends: false,
  use: [concise, fallback],
  instructions: "You are a research assistant.",
  turnContext(ctx) {
    return [{ role: "user", kind: "environment", content: describeWorkspace(ctx) }];
  },
});

export default defineHarness({ use: [companyPolicy, standalone] });
```

`extends: false` ends the base after its explicit children. Reject later explicit siblings even across nested compositions, with the offending path. Never silently drop a layer. Implicit defaults are not explicit siblings.

| Boundary                  | Responsibility                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User and extension layers | Wrap, replace or delegate decisions.                                                                                                                                                |
| Default policies          | Recovery, output sizing, catalog, compaction and continuations. Absent with `extends: false`.                                                                                       |
| Authored resources        | Agent instructions, tools, connections and skills remain available to the standalone base. Authors can replace instructions and filter the menu.                                    |
| Runtime                   | Always enforce configured spend limits, approvals and responder authorization, sign-in, tool versions, delivery intake, durable settlement, protocol validity and stream contracts. |

Hiding a tool is not authorization. The default policies use the same stage capabilities as authors. Their grouping and order are not public identifiers. No default layer exports or selection API in the initial release.

## Stage contract

Contexts expose read-only snapshots, not methods for evaluating other stages. State writes refer to `defineState`, not general TypeScript effects. Async reads, including sandbox access via `ctx.getSandbox()` on working and compaction contexts, do not imply exactly-once external effects.

| Surface        | Evaluation and bottom value                                                                                                                     | State writes |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `provideTools` | Static map of actual tool definitions, checked at composition.                                                                                  | —            |
| `model`        | Choose configured turn or compaction model by purpose, with turn model available when compacting.                                               | No           |
| `tools`        | For the effective model, shape a JSON menu of available tools; cannot invent executors.                                                         | No           |
| `instructions` | For the effective model and menu, produce ordered instruction blocks. Static shorthand appends; a callback may replace.                         | No           |
| `turnContext`  | Once per logical turn, return only newly anchored messages including any delegated contributions.                                               | Yes          |
| `compact`      | Before a model step, on explicit compaction or overflow. Return replacement history or `undefined` for no change.                               | Yes          |
| `call`         | Wrap a turn or compaction model operation. Each delegation enters downstream call layers and can reach one provider attempt.                    | Yes          |
| `request`      | Once per actual attempt, project the assembled request, including compaction.                                                                   | No           |
| `next`         | On input, after model or tool work, or when tasks resolve. Delegate to the runtime's next decision or return model, call, settle, fail or wait. | Yes          |
| `on`           | Observe committed events. Log failures without failing the turn.                                                                                | No           |

`next` exposes the last step, call outcomes, working tasks and per-layer continuation count. A runtime loop bound belongs in agent limits, not each layer. Keep model, tools and instructions in dependency order. Resolve initial snapshots before a hook needs them; refreshing a snapshot never replays turn initialization.

```text
turn input + turnContext → committed history
model step → model / tools / instructions → compact if needed
  call layers → effective attempt → request layers → provider encoding
      ↑                 retry on eligible failure only          │
      └─────────────────────────────────────────────────────────┘
  accepted outcome → runtime tool execution / next → continue, wait or settle
```

## History and representation

Store one working history of eve-owned `EveMessage` and `EvePart` values. Commit injected context immediately before its associated input in the same durable transition. Retries, approval resumes and durable wakes do not append it again. `session.history()`, history rewrites and compaction see the same messages. Previously persisted context must remain readable exactly once. Track injected origin separately from author `kind`; provide a conversation filter, not another store. The filtered working history is not a permanent transcript after compaction. Preserve existing event consumers.

Request edits are ephemeral. Provider compatibility insertions (including synthetic assistant separators) belong only in encoding. Preserve provider references as `{ kind: "provider", references: Readonly<Record<string, string>> }`. Missing target references produce an actionable structured failure, never base64 interpretation. Preserve multimodal tool outputs and apply provider-specific media relocation consistently across hosts.

## Request vocabulary

The following sketches use short names for existing eve-owned model, JSON, reasoning and tool types. All public collections and fields are read-only. Keep type inference for mixed `provideTools` maps via `HarnessProvidedTool`.

```ts
type InstructionBlock = { readonly text: string; readonly cacheControl?: true };
type InstructionsInput = string | readonly (string | InstructionBlock)[];
type Menu = Readonly<Record<string, HarnessTool>>;
interface HarnessModelOptions {
  readonly reasoning?: Reasoning;
  readonly maxOutputTokens?: number | null;
  readonly providerOptions?: Readonly<Record<string, JsonObject>>;
}
interface HarnessRequest extends HarnessModelOptions {
  readonly instructions: readonly InstructionBlock[];
  readonly messages: readonly EveMessage[];
  readonly tools: Menu;
}
interface HarnessCallOverrides extends HarnessModelOptions {
  readonly model?: Model;
  readonly instructions?: InstructionsInput;
  readonly messages?: readonly EveMessage[];
  readonly tools?: Menu;
}
interface HarnessCompactionCallRequest extends HarnessModelOptions {
  readonly model?: Model;
  readonly instructions?: InstructionsInput;
  readonly messages: readonly EveMessage[];
  readonly tools?: "turn";
}
```

Normalize strings at authoring boundaries. Preserve logical blocks and order; omit empty instructions rather than sending an empty system message. A breakpoint is a hint, not a cache guarantee. Leave provider cache capabilities and TTLs to the adapter/SDK. No sampling, arbitrary headers or additional generation knobs. Do not expose internal retry reasons or provider-disable lists.

## Attempts and fallback

`call(ctx, below)` sees `ctx.model` and the complete normalized `ctx.request` at entry, before downstream calls and final projection. `ctx.estimatedInputTokens`, when available, is the runtime's estimate before final projection, including tool schema costs and relevant measured usage. It is a read-only observation, not a generation option or an exact count. This lets authors and the default policy budget output without reconstructing provider overhead. `below(overrides?)` starts a downstream attempt, not a recursive call to the current layer. Its result is opaque. Omitted or `undefined` values inherit. Scalars and whole prompt fields replace; provider options merge shallowly within each namespace, never recursively. `maxOutputTokens: null` suppresses explicit sizing, including defaults. Omitting sizing under `extends: false` sends no discretionary cap.

Nested overrides apply to descendants only. A retry starts from the layer's entry configuration with any committed history changes reflected; failed descendant overrides do not leak. A model switch refreshes model-derived tools, instructions, sizing, authentication, provider configuration and encoding. Preserve applicable explicit overrides, not stale derived snapshots or destination credentials. Revalidate tool availability. Do not rerun `turnContext`. Disallow concurrent attempts, retries after success and replay of irreversible effects. A provisional stream may be discarded through the existing stream protocol. After eager execution, first settle started calls and record the interruption in history; only then can a replacement request use the refreshed history. Never retry from a stale pre-execution snapshot. Settlement failure and authorization pauses block retries, even if no text was emitted.

`request(ctx, below)` sees the effective model, purpose, step and one-based attempt within this operation. Its bottom value includes all call overrides. It returns a complete request, never a different model. Validate output at the layer boundary with layer, field and message/part index. Reprojection can differ on retry; a redaction layer still sees replacement messages. This is not a way to edit persisted history.

```ts
const redact = defineHarness({
  async request(ctx, below) {
    const request = await below();
    return { ...request, messages: redactSecrets(request.messages) };
  },
});
```

## Compaction and tools

`compact` receives history, token estimates, fixed overhead, requested/overflow flags, abort signal and `ctx.call`. Returning `undefined` is not delegation. A changed history must make progress, including on overflow of the first input. Turn `call` layers can `rewriteHistory` or `await ctx.compact(...)`; false means no change. A compaction-purpose call context has neither capability. Compaction calls go through recovery and final projection but cannot automatically compact themselves. Only the enclosing strategy returns replacement history.

```ts
const summarize = defineHarness({
  async compact(ctx, below) {
    if (!ctx.requested && !ctx.overflow) return below();
    const result = await ctx.call({
      instructions: "Summarize the work and unresolved questions.",
      messages: ctx.history,
      maxOutputTokens: 2048,
    });
    return [createSummaryMessage(result.text)];
  },
});
```

Compaction uses its selected model. Omitted instructions inherit the applicable prefix; `[]` removes it. Omitted tools mean no definitions; `tools: "turn"` presents the turn menu without execution. Preserve matching prefix order for reuse. Return text, messages and finish reason. Expose eve-native splitting, result mapping and summary helpers via `eve/experimental/compaction`.

`deferred` is authored metadata for the default catalog. Without the catalog, entries left in the tool map are ordinary tools regardless of provider. No automatic discovery tools or announcements below `extends: false`.

## Outside the initial release

Revisit discoverable selective default composition, universal tool interception across approval/resume, native discovery strategies, privileged mid-conversation roles, scheduling, mid-call escalation, cache-sharing forks and speculative compaction separately. Do not make their implementation a condition of publishing `eve/experimental/harness`.

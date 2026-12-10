---
issue: https://github.com/vercel/eve/stack/7449
status: in-progress
last_updated: "2026-12-07"
---

# `defineHarness` and policy as harness layers

> This document builds on the v0 proposal in [`research/define-harness.md`](./define-harness.md). It covers what landed with `eve/experimental/harness` in #7406, as carried forward in Stack #7449.

## The short version

A lot of what makes eve dependable is operational behavior rather than safety. When a provider rejects an image, eve retries without it. When the output cap is too high, it lowers the cap. When a reply gets cut off at the length limit, it asks the model to continue. When a person types "yes", it treats that as an approval. Each of these behaviors used to be hard-coded in a different corner of the codebase. Some were written twice, and none could be changed or turned off per agent.

All of them turn out to be the same thing: a small piece of middleware wrapped around one stage of the agent loop. This stack gives that shape one name, `defineHarness()`, and rewrites eve's own policies as named layers in the default harness. You can read each layer, replace it, or turn it off. The things that must never be turned off, such as spend limits, approval gates, and sign-in, stay underneath every layer, where no harness can reach them.

## Start from the loop

At its core, an agent harness is a loop:

```ts
while (true) {
  const response = await callModel({ model, system, tools, history });
  history.push(...response.messages);
  if (response.toolCalls.length === 0) return response.text;
  for (const call of response.toolCalls) history.push(await runTool(call));
}
```

Everything anyone wants to customize in that loop answers one of two questions:

1. **What goes into each model call?** The model, the system prompt, the tools, per-turn context, the history, and any last-second request shaping.
2. **What happens next?** Call the model again, run a tool, wait for background work, settle with an answer, or react to something that just happened.

Before this stack, eve answered those questions with a different mechanism for nearly every feature:

- **Memory** needed special access to prompt assembly to pin recalled messages just before the turn's input. No other feature could do that.
- **Compaction** was a one-off field on the agent, which risked pulling provider quirks and retry flags onto `defineAgent`.
- **Model-call recovery**, the image, output-cap, provider-tool, empty-response, and overflow fixes, lived inside the model-call code and was copied a second time into the compaction code.
- **Turn continuations**, the retries for a reply cut off at the length limit or written as prose when the agent expected structured output (#7376), lived inside the kernel's after-model logic.
- **Answer intake heuristics**, such as reading typed "yes" as an approval or ignoring a repeat click on a settled prompt (#7377), were woven into the approval state machine.
- **Dynamic definitions** ran on a separate eight-file engine whose caching bugs kept recurring in production.

<details>
<summary>Where each mechanism lived before #7406</summary>

- Model-call recovery: `execution/model-port/call/call.ts`, duplicated in `execution/compaction/step.ts`.
- Turn continuations: `kernel/after-model.ts` and `execution/step/after-model.ts`.
- Answer intake: `harness/hitl/approvals.ts` and `harness/hitl/delivery.ts`.
- Dynamic definitions: `definitions/{kernel,definition,combine,model,state,step,agent-definitions,approvals}.ts`. Its cache bugs included #6562, #6630, #6974, #6987, and #7089.

</details>

## One shape for every policy

A harness layer is a set of optional functions, one per loop stage. Each function receives the current context and a `below` function that produces whatever the layers underneath would have returned. A layer can call `below()` and adjust the result, return its own result without calling it, or skip the stage entirely and let it pass through. Layers stack the way middleware does, and the agent's own declarations sit at the bottom.

eve's built-in behavior is itself a stack of named layers called the default harness. Your layers sit on top of it. You can replace a built-in layer by reusing its name, remove one with `disable`, or drop all of them with `extends: false`. Underneath everything sits a floor that no setting removes.

```text
┌──────────────────────────────────────────────────────────────┐
│  Your layers and extension layers (defineHarness)            │
│    stack with `use`, replace by `name`, remove with          │
│    `disable`, or drop every default with `extends: false`    │
├──────────────────────────────────────────────────────────────┤
│  Default harness (named eve/* layers)                        │
│    model-call recovery · turn continuations ·                │
│    compaction · answer intake                                │
├══════════════════════════════════════════════════════════════┤
│  Sealed floor (always runs)                                  │
│    the agent's own tools, instructions, connections, skills  │
│    spend cap · approval gates · responder auth ·             │
│    tool-version checks · OAuth sign-in · event stream        │
└──────────────────────────────────────────────────────────────┘
```

### The eight stages

| Stage          | When it runs                                        | What `below()` returns at the bottom           |
| -------------- | --------------------------------------------------- | ---------------------------------------------- |
| `instructions` | Each model step                                     | The agent's and eve's system prompt sections   |
| `tools`        | Each model step                                     | The agent's and eve's tools and connections    |
| `context`      | Once when a turn starts                             | Lower anchored context, such as memory recall  |
| `model`        | When the step's model is resolved                   | The agent's configured model                   |
| `request`      | Every model call attempt, including retries         | The assembled request for that attempt         |
| `compact`      | Before each model call and on `session.compact()`   | eve's default compaction (`eve/compaction`)    |
| `next`         | On turn input, after model and tool calls, on tasks | eve's default decision about what happens next |
| `on`           | After session events commit                         | Nothing; every matching handler runs           |

`on` handlers are observers only. Their errors are logged and never fail a turn.

<details>
<summary>What each stage persists</summary>

| Stage          | Persisted                                            |
| -------------- | ---------------------------------------------------- |
| `instructions` | No                                                   |
| `tools`        | No                                                   |
| `context`      | Yes, per turn, and pruned on compaction              |
| `model`        | Yes, for the step                                    |
| `request`      | No; it's ephemeral                                   |
| `compact`      | Yes; it rewrites history                             |
| `next`         | Yes; continuation counts and tags                    |
| `on`           | No, except `defineState` updates made by the handler |

The stack lives in [`definitions/harness/stack.ts`](../packages/eve/src/definitions/harness/stack.ts) and [`shared/harness-definition.ts`](../packages/eve/src/shared/harness-definition.ts).

</details>

Two internal kinds of layer use the same stack without becoming public API. Model-call recovery rules wrap a single model call attempt, and answer intake rules decide how incoming answers are read. Both respect `name`, `disable`, and `extends: false`. `defineHarness` validation rejects any hand-written object that tries to add their private stages.

## How model-call recovery works

Recovery runs around one model call attempt, for both normal turns and compaction summaries. The model is simple. When an attempt fails, eve asks each recovery rule in order whether it can fix the error. The first rule that can returns a small patch to the request, such as stripping images, lowering the output cap, disabling a provider tool, or adding a nudge, and eve retries. If no rule can fix the error, it propagates.

Rules differ in how long their patch lasts:

- **Sticky rules** keep their patch for every later retry of the same call. Image degradation, output-cap clamping, and disabling unsupported provider tools are sticky, so a transient retry afterward doesn't undo them.
- **One-shot rules** apply their patch to the next attempt only. The empty-response rule adds a one-time nudge this way.
- **Transport rules** back off and retry without touching the request. The retry rule handles rate limits and transient network errors this way.

Each rule is attached to an ordinary named layer. Disabling one by name removes it before recovery ever sees it, and `extends: false` removes all six. Rule objects sit in a private map, so user code can't forge one.

<details>
<summary>How <code>recoveryLayer()</code> and <code>recoverCall()</code> are built</summary>

[`execution/model-port/call/recovery.ts`](../packages/eve/src/execution/model-port/call/recovery.ts) attaches a `RecoveryRule` to a named layer through a private `WeakMap`:

```ts
const recoveryRules = new WeakMap<HarnessDefinition, RecoveryRule>();

export function recoveryLayer(rule: RecoveryRule): Harness {
  const harness = defineHarness({ name: rule.name });
  recoveryRules.set(harness.layers[0]!, rule);
  return harness;
}
```

The turn runner (`run.ts`) and the compaction runner (`compaction/step.ts`) both resolve the active rules from the session's stack and pass them to `recoverCall()`:

```text
recoverCall(span, state, base, initial, bottom)
  ├─ 1. Seed overrides: rule.initial?.(ctx) for each rule
  │     (eve/max-output-tokens and eve/unsupported-provider-tools read cached per-model values)
  └─ 2. Loop:
        ├─ abortSignal?.throwIfAborted()
        ├─ await bottom(request) ──▶ the one shared streamText() runner
        └─ on error:
             ├─ throwIfSessionStreamDead(error)   never retry a dead stream
             ├─ first rule whose recover() returns a patch wins:
             │    count it; unless transport, record lastRule and
             │    merge the patch (sticky unless once: true), then retry
             └─ no rule matched ──▶ rethrow
```

The three rule flags:

- Default (sticky): `eve/degrade-images` (`strippedImages`), `eve/max-output-tokens` (`maxOutputTokens`), and `eve/unsupported-provider-tools` (`disabledProviderTools`) merge into `span.overrides`.
- `once: true`: `eve/empty-response` adds a one-shot `trailingUserNote`, and lowers `reasoning` to `"low"` if the empty step hit `length`.
- `transport: true`: `eve/retry` sleeps for backoff without changing `request` or `state.lastRule`, so `eve/unsupported-provider-tools` can still tell whether the previous retry came from `eve/empty-response`.

```ts
export async function recoverCall<TResult>(
  span: RecoverySpan,
  state: RecoveryState,
  base: InternalHarnessCallContext,
  initial: HarnessCallRequest,
  bottom: (request: HarnessCallRequest) => Promise<TResult>,
): Promise<TResult> {
  let prepared = initial;
  for (const rule of span.rules) {
    const patch = rule.initial?.({ ...base, request: prepared });
    if (patch !== undefined) prepared = { ...prepared, ...patch };
  }
  let request = { ...prepared, ...span.overrides };
  for (;;) {
    base.abortSignal?.throwIfAborted();
    try {
      return await bottom(request);
    } catch (error) {
      throwIfSessionStreamDead(error);
      base.abortSignal?.throwIfAborted();
      const ctx = { ...base, request };
      let handled = false;
      for (const rule of span.rules) {
        const patch = await rule.recover(ctx, error, state);
        if (patch === undefined) continue;
        state.counts.set(rule.name, (state.counts.get(rule.name) ?? 0) + 1);
        handled = true;
        if (rule.transport !== true) {
          state.lastRule = rule.name;
          if (rule.once !== true) span.overrides = { ...span.overrides, ...patch };
          request = { ...prepared, ...span.overrides, ...patch };
        }
        break;
      }
      if (!handled) throw error;
    }
  }
}
```

</details>

## eve's own policies, rewritten as layers

The real test of an abstraction is whether the framework itself can be written in it. Before #7406, eve's policy code was spread across 17 files in four subsystems. Now every built-in policy is a named layer in a handful of small modules. Image and output-cap recovery exist once instead of twice. Retry prompts no longer live in the kernel. Answer intake fits in one 69-line file. One public stack engine replaces the internal eight-file one.

<details>
<summary>File-level before and after, with line counts at #7406</summary>

```text
BEFORE (origin/main — scattered across 17 files, 4,895 lines total)
  execution/model-port/call/call.ts (762)        ──┐ image degrade, maxOutputTokens,
  execution/model-port/call/recovery.ts (176)    ──┤ unsupported tools, empty-response,
  execution/compaction/step.ts (770)             ──┤ DUPLICATE image/maxOutputTokens loop
  execution/model-port/stream/ordered-* (354)    ──┘
  definitions/{kernel,definition,combine,model,  ──┐ 8-file Definition[] / combine engine
               state,step,agent-definitions,     ──┤ (1,461 lines) + bespoke memory recall
               approvals}.ts                     ──┘
  kernel/after-model.ts (64)                     ──┐ hardcoded length & outputSchema retries
  execution/step/after-model.ts (447)            ──┘
  harness/hitl/approvals.ts (620)                ──┐ typed answers & stale-answer heuristics
  harness/hitl/delivery.ts (241)                 ──┘ mixed into approval state machine

                                        │
                                        ▼

AFTER (#7406 — isolated in named layers & one shared runner)
  execution/model-port/call/run.ts (1,099)       ◀── single streamText runner for turn + compaction
  execution/model-port/call/recovery.ts (125)    ◀── generic recoverCall() engine
  execution/model-port/default-policies.ts (189) ◀── all 6 model-call recovery policies in ONE file
  execution/compaction/step.ts (453)             ◀── −317 lines! delegates recovery to run.ts
  execution/compaction/control.ts (70)           ◀── manual compaction entrypoint
  execution/default-harness.ts (79)              ◀── defaultEveHarness + length & outputSchema retries
  harness/hitl/default-intake.ts (69)            ◀── eve/text-answers + eve/stale-answers
  definitions/harness/{stack,context}.ts (1,275) ◀── one HarnessStack engine replacing 8 files
  definitions/cached-slot.ts (603)               ◀── unified memoized slot evaluation
  execution/harness-next.ts (519)                ◀── public next stage ({ model, call, wait, settle })
```

| Area                               | Before (`origin/main`)                                                                                                                      | After (#7406)                                                                                                                             | Result                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Model-call and compaction recovery | 5 files, 2,062 lines (`call.ts` 762, `compaction/step.ts` 770, `recovery.ts` 176, `ordered-stream-emitter.ts` 251, `stream-actions.ts` 103) | 5 files, 1,936 lines (`run.ts` 1,099, `compaction/step.ts` 453, `default-policies.ts` 189, `recovery.ts` 125, `control.ts` 70)            | −126 lines, `compaction/step.ts` −317; no duplicated recovery loops; every rule can be disabled |
| Turn continuation retries          | `kernel/after-model.ts` (64) + `execution/step/after-model.ts` (447) = 511 lines                                                            | `kernel/after-model.ts` (46) + `execution/step/after-model.ts` (359) + 35 lines in `default-harness.ts` = 440 lines                       | −71 lines; length and structured-output retries (#7376) are ordinary `next` layers              |
| Answer intake heuristics           | `harness/hitl/approvals.ts` (620) + `delivery.ts` (241) = 861 lines                                                                         | [`harness/hitl/default-intake.ts`](../packages/eve/src/harness/hitl/default-intake.ts), 69 lines for both rules                           | Typed-answer and stale-click rules (#7377) are separate from approval authorization             |
| Composition engine                 | 8 files, 1,461 lines, internal only                                                                                                         | 6 files, 2,532 lines (`harness/{stack,context}.ts`, `cached-slot.ts`, `compiled-stack.ts`, `harness-definition.ts`, `default-harness.ts`) | The public eight-stage API, with `extends: false`, `name`, `disable`, and validation            |

</details>

### Image degradation and output-cap recovery

Before #7406, the code that retried without images after a provider rejected them, and the code that lowered the output cap, were each written twice, once for turns and once for compaction. Neither could be turned off per agent. Both kinds of call now share one model-call runner, and six small named rules wrap it. An agent that would rather fail loudly than silently drop screenshots turns image degradation off with one line:

```ts
defineHarness({ disable: ["eve/degrade-images"] });
```

<details>
<summary>Before and after: two duplicate retry loops become two named rules in <code>default-policies.ts</code></summary>

**Before (`origin/main`), copy 1 in `execution/model-port/call/call.ts`:**

```ts
if (!options.strippedImages && isImageRejectionError(error)) {
  log.warn("provider rejected image input; retrying without inline images", {
    sessionId: diagnostics.sessionId,
    turnId: diagnostics.turnId,
  });
  this.stripHistoryImages();
  await this.prepareRetry(error);
  options = { ...options, strippedImages: true };
  continue;
}
const recovery = recoverModelCall(error, options, {
  ...diagnostics,
  attemptedMaxOutputTokens: this.lastMaxOutputTokens,
});
if (recovery === undefined) throw error;
if (
  recovery.maxOutputTokensOverride !== undefined &&
  recovery.maxOutputTokensOverride !== options.maxOutputTokensOverride
) {
  const previous = this.runtime.ctx.get(ModelMaxOutputTokensKey) ?? {};
  this.runtime.ctx.set(ModelMaxOutputTokensKey, {
    ...previous,
    [modelId]: recovery.maxOutputTokensOverride,
  });
}
```

**Before (`origin/main`), copy 2 in `execution/compaction/step.ts`:**

```ts
if (!strippedImages && isImageRejectionError(error)) {
  log.warn("compaction model rejected image input; retrying without inline images", retryScope);
  strippedImages = true;
  continue;
}
const adjustment = nextMaxOutputTokensOverride(error, maxOutputTokensOverride, maxOutputTokens);
if (adjustment === undefined) throw error;
maxOutputTokensOverride = adjustment.next;
if (reference !== undefined) {
  const previous = runtime.ctx.get(ModelMaxOutputTokensKey) ?? {};
  runtime.ctx.set(ModelMaxOutputTokensKey, {
    ...previous,
    [reference.id]: adjustment.next,
  });
}
```

**After (#7406):** one copy in [`execution/model-port/default-policies.ts`](../packages/eve/src/execution/model-port/default-policies.ts) serves turns and compaction, through the shared runner in [`execution/model-port/call/run.ts`](../packages/eve/src/execution/model-port/call/run.ts).

```ts
recoveryLayer({
  name: "eve/degrade-images",
  recover(ctx, error) {
    if (ctx.request.strippedImages === true || !isImageRejectionError(error)) return;
    log.warn(
      ctx.purpose === "compaction"
        ? "compaction model rejected image input; retrying without inline images"
        : "provider rejected image input; retrying without inline images",
      { sessionId: ctx.sessionId, turnId: ctx.turnId },
    );
    if (ctx.purpose === "turn") ctx.rewriteHistory(stripInlineImages);
    return { strippedImages: true };
  },
}),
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
    if (ctx.store !== undefined && ctx.modelId.length > 0) {
      ctx.store.set(ModelMaxOutputTokensKey, {
        ...ctx.store.get(ModelMaxOutputTokensKey),
        [ctx.modelId]: adjustment.next,
      });
    }
    return { maxOutputTokens: adjustment.next };
  },
}),
```

</details>

### Turn continuations

Some turns end early for reasons the model can fix itself. The reply hits the output length limit, or an agent that should return structured output answers in prose instead (#7376). eve already nudged the model to continue in both cases, but the nudge prompts and their retry counting lived inside the kernel. Both are now ordinary `next` layers in the default harness. Each one waits for the layers below to decide the turn should settle, and if its condition holds, it asks for one more model call with a short notice instead.

At the top of Stack #7449, each layer bounds its own retries with the per-layer continuation count that every `next` layer gets. The structured-output retry counter no longer lives on core turn state (#7444).

<details>
<summary>Code: <code>eve/length-continuation</code> and <code>eve/missing-final-output</code> in <code>default-harness.ts</code></summary>

From [`execution/default-harness.ts`](../packages/eve/src/execution/default-harness.ts):

```ts
function defineModelRetryLayer(
  name: string,
  retry: NonNullable<ModelRetryDefinition[typeof DefaultModelRetryLayer]>,
  shouldRetry: (ctx: HarnessNextContext) => boolean,
): Harness {
  const layer: ModelRetryDefinition = {
    [DefaultModelRetryLayer]: retry,
    name,
    async next(ctx, below) {
      const action = await below();
      return "settle" in action && shouldRetry(ctx) ? { model: { message: retry.notice } } : action;
    },
  };
  return defineHarness(layer);
}

const lengthContinuation = defineModelRetryLayer(
  "eve/length-continuation",
  { reason: "length", notice: LENGTH_CONTINUATION_PROMPT },
  (ctx) => {
    let count = 0;
    for (let index = ctx.history.length - 1; index >= 0; index -= 1) {
      const message = ctx.history[index];
      if (message?.role === "assistant") continue;
      if (message?.role !== "user" || message.content !== LENGTH_CONTINUATION_PROMPT) break;
      count += 1;
    }
    return count < MAX_LENGTH_CONTINUATIONS;
  },
);

const missingFinalOutput = defineModelRetryLayer(
  "eve/missing-final-output",
  { reason: "missing_final_output", notice: FINAL_OUTPUT_MISSING, anchorNotice: true },
  (ctx) => ctx.continuations < MAX_MISSING_FINAL_OUTPUT_RETRIES,
);
```

</details>

### Memory as an ordinary context layer

Memory recall has to sit just before the turn's user input, so the prompt cache stays warm across tool calls. That used to require special plumbing in prompt assembly. Memory is now a regular layer on the `context` stage, the same stage any harness gets through `defineHarness({ context })`.

<details>
<summary>Code: <code>memoryLayer()</code> in <code>memory/definition.ts</code></summary>

From [`memory/definition.ts`](../packages/eve/src/memory/definition.ts), composed in [`definitions/compiled-stack.ts`](../packages/eve/src/definitions/compiled-stack.ts):

```ts
export function memoryLayer(memory: ResolvedMemoryDefinition): HarnessLayer {
  const id = `memory:${memory.slot}:recall`;
  const spec = { id, label: memory.logicalPath };
  const append = memory.supersede === "append";
  return {
    ...spec,
    resolveContext: async (run, below) => {
      const lower = await below();
      const kept = await cachedSlot(run, spec, async (evaluation, previous) => {
        const latest = readDefinitionsState(evaluation.ctx).latest;
        const turn = latest["turn.started"] ?? null;
        if (turn === null) return null;
        const cleared = latest["context.settled:clear"] ?? null;
        const recalled = await evaluation.memo(
          { cleared, principal: principalOf(evaluation), turn },
          () => recallOnce(memory, evaluation, cleared),
        );
        if (recalled === null) return null;
        const messages = validateMemoryRecallResult(recalled.result as never, memory.slot);
        return { value: parseJsonValue(accumulate(previous ?? null, recalled, messages, append)) };
      });
      const added = (slotValueOf<Recalls | null | undefined>(kept?.value)?.batches ?? []).flatMap(
        ({ messages, turnId }) =>
          messages.map(({ content }) => ({
            message: createFrameworkUserMessage("memory.load", content),
            turnId,
          })),
      );
      return [...lower, ...added];
    },
    resolveEffects: (container, commit, where) => [
      // Captures committed events (turn.settled, compaction.requested, ...) into memory
    ],
  };
}
```

</details>

### Answer intake

#7377 fixed a race: a repeat click on an approval that had already settled was turned into a user message, and that message withdrew the next open prompt. Rules like this decide how a person's input is read. They are separate from the question of whether that person may answer. Both intake rules, reading typed text as an answer and handling stale responses, now live in one 69-line file, away from approval authorization.

<details>
<summary>Code: <code>textAnswersPolicy()</code> and <code>staleAnswersPolicy()</code> in <code>default-intake.ts</code></summary>

From [`harness/hitl/default-intake.ts`](../packages/eve/src/harness/hitl/default-intake.ts):

```ts
export function textAnswersPolicy(): Harness {
  return defineInternalHarness({
    name: "eve/text-answers",
    async intake(ctx, below) {
      if (!ctx.typedAnswersAllowed) return await below();
      const tables = ctx.view.projection.view;
      const incoming =
        ctx.queued !== undefined && ctx.hasOpenLimit
          ? resolveTextInput(tables, ctx.input)
          : ctx.input;
      const result = await below(incoming === ctx.input ? undefined : { input: incoming });
      const typed = resolveTypedApproval(ctx.view, result.input);
      const answered = ctx.hasOpenLimit ? resolveTextInput(tables, typed) : typed;
      return {
        ...result,
        input: answered,
        rawInput: result.rawInput ?? result.input,
        typedMessage: typed?.message,
      };
    },
  });
}

export function staleAnswersPolicy(): Harness {
  return defineInternalHarness({
    name: "eve/stale-answers",
    async intake(ctx, below) {
      const result = await below();
      const tables = ctx.view.projection.view;
      const pendingRequestIds = awaitedRequestIds(ctx.view);
      const converted = convertStaleResponsesToUserMessage({
        awaitingPerson: pendingRequestIds.size > 0 || ctx.view.signIns.length > 0,
        pendingRequestIds,
        stepInput: dropStaleSessionLimitContinuationResponses({
          pendingRequestIds,
          stepInput: result.input,
        }),
        view: tables,
      });
      return converted.kind === "converted"
        ? {
            ...result,
            displayMessage: converted.displayMessage,
            input: converted.stepInput,
            rawInput: converted.stepInput,
          }
        : {
            ...result,
            ...(converted.ignoredDeliveryIds && {
              ignoredDeliveryIds: converted.ignoredDeliveryIds,
            }),
            input: converted.stepInput,
            rawInput: converted.stepInput,
          };
    },
  });
}
```

</details>

## What stays below `extends: false`

A stack of policies only works if everyone agrees which behavior is policy and which is safety. Early in this work, the session spend cap was briefly a default layer. Review rejected that design: anyone who set `extends: false`, or disabled that one layer, would silently remove the agent's configured spending limit. The budget check moved back underneath the stack, into the model-call runner and approval intake.

`AGENTS.md` principle 15 now states the rule:

- **Above the floor, as named default layers:** retry heuristics, image degradation, output-cap clamping, compaction triggers, length and structured-output nudges, and typed-answer parsing.
- **Below `extends: false`, always enforced:** the `limits.sessionUsage` spend cap, approval gates and responder authorization, tool-version checks, OAuth sign-in, the v27 event stream contract, and the agent's own authored tools, instructions, and connections.

## Recipes

These short harnesses each solve a real request without touching the core. Each recipe shows the code in a collapsible block.

**Reply without calling a model.** An operator types `/say ...` and the agent posts that text verbatim. This is open issue #7371. A `next` layer settles the turn on input, and every channel delivers the reply normally.

<details>
<summary>Recipe 1: direct operator reply</summary>

```ts
import { defineHarness } from "eve/experimental/harness";

const directOperatorReply = defineHarness({
  next: (ctx, below) => {
    if (ctx.reason !== "input") return below();
    const last = ctx.history.at(-1);
    if (
      last?.role === "user" &&
      typeof last.content === "string" &&
      last.content.startsWith("/say ")
    ) {
      return { settle: { text: last.content.slice(5) } };
    }
    return below();
  },
});
```

Returning `{ settle: { text } }` on `reason: "input"` commits the turn input, emits the standard v27 reply events, and settles the turn with no model call. Slack, Discord, web chat, and the CLI deliver it normally.

</details>

**Fetch first, then check the answer.** A support agent always looks up the account before the model speaks, and it won't reply until the answer cites a policy page. The layer issues a tool call, hands off to the model, and sends the model back whenever the citation is missing, within the harness loop limit.

<details>
<summary>Recipe 2: deterministic pre-fetch and a citation check</summary>

```ts
import { defineHarness } from "eve/experimental/harness";

const verifiedSupportHarness = defineHarness({
  next: async (ctx, below) => {
    // 1. Deterministically pre-fetch account context before the first model call
    if (ctx.reason === "input") {
      return { call: [{ tool: "lookup_account", input: { scope: "current" }, tag: "prefetch" }] };
    }
    // 2. After the pre-fetch call settles, hand off to the model
    if (ctx.reason === "call" && ctx.calls.some((c) => c.tag === "prefetch")) {
      return { model: true };
    }
    // 3. Before settling, verify the reply cites a policy doc (bounded by HARNESS_LOOP_LIMIT = 25)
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

Tool calls that a harness issues through `{ call }` go through the same input validation, approval gates, end-of-turn checks, and call receipts as tool calls from the model. A harness can't use `{ call }` to skip an approval. The `HARNESS_LOOP_LIMIT` of 25 loop steps bounds the critic loop.

</details>

**Use a stricter token estimate for compaction.** The default estimate of bytes divided by four undercounts JSON, base64, and CJK text (#7285). Replacing the layer named `eve/compaction` lets an agent count more conservatively today, without waiting for a core change.

<details>
<summary>Recipe 3: compaction with a dense-content estimate</summary>

```ts
import { defineAgent } from "eve";
import { defaultCompaction } from "eve/experimental/compaction";
import { defineHarness } from "eve/experimental/harness";

const denseCompaction = defaultCompaction({ threshold: 0.7 });

export default defineAgent({
  model: "anthropic/claude-sonnet-4.6",
  experimental: {
    harness: defineHarness({
      name: "eve/compaction",
      compact: async (ctx) => {
        // Count JSON/base64/CJK at bytes / 1.4 instead of bytes / 4 and pass the stricter total through
        const estimated = Math.ceil(JSON.stringify(ctx.history).length / 1.4);
        const tokens = estimated + ctx.fixedTokens;
        const limit = ctx.model.contextWindowTokens;
        if (!ctx.requested && !ctx.overflow && limit !== undefined && tokens < limit * 0.7) {
          return undefined;
        }
        return await denseCompaction({ ...ctx, tokens });
      },
    }),
  },
});
```

The layer reads the real `CompactionContext` fields: `ctx.requested`, `ctx.overflow`, `ctx.fixedTokens`, and `ctx.model.contextWindowTokens`. It passes the stricter total through with `denseCompaction({ ...ctx, tokens })`. `experimental.compaction` was retired in #7406, and using it fails with a migration error that points to `experimental.harness: defineHarness({ compact })`.

</details>

## Issues and PRs measured against the harness

A sweep of the last 80 merged PRs and 80 open or recently closed issues tested the design against real problems. Most operational fixes fit cleanly into a single layer. Some are already folded in, and others become a few lines of user code. The exceptions are deliberate: who may answer a question is a security rule, so it stays below the stack, and how model-emitted text is classified as narration or a reply still belongs to stream emission.

<details>
<summary>Issue and PR map</summary>

| Issue or PR                                                                                                                             | Status           | Fit                                    | Details                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #7376 (retry structured-output turns answered in prose)                                                                                 | Merged           | Folded in by #7406                     | Now the `eve/missing-final-output` layer in `default-harness.ts`.                                                                                                                |
| #7377 (ignore repeat answers to settled interactions)                                                                                   | Merged           | Folded in by #7406                     | Now `eve/stale-answers` in `harness/hitl/default-intake.ts`.                                                                                                                     |
| #6562, #6630, #6974, #6987, #7089 (old dynamic definition cache, unbranded value, memory recall serialization, between-turn compaction) | Closed           | Root cause deleted by #7406            | The eight-file `Definition[]` engine is gone, replaced by one `HarnessStack` and `cached-slot.ts` memoization.                                                                   |
| #7371 (direct reply without a model)                                                                                                    | Open             | About 8 lines of `next`                | Recipe 1. A stock helper or a `session.send()` option can build on it.                                                                                                           |
| #7285 (`estimateTokens` undercounts dense content)                                                                                      | Open             | Overridable through `compact`          | Recipe 3. A fix to the stock estimate stays inside `eve/compaction` (`defaultCompaction`).                                                                                       |
| #7381, #7410, #6735 (compaction reasoning, finish-reason diagnostics, native compaction)                                                | Merged or closed | Contained in `compact`                 | Compaction tuning stays in `defaultCompaction`, `textCompaction`, and `eve/compaction`, not on `defineAgent`.                                                                    |
| #7412, #7157 (Claude tool-call pairing on AI Gateway, BYOK retries)                                                                     | Merged           | Contained in `request` and `eve/retry` | Provider wire quirks and retry classifiers live in `default-policies.ts` and `request`, never in kernel state.                                                                   |
| #7387 (keep unanswered approvals open on a follow-up message)                                                                           | Open             | An intake policy knob                  | Authorization stays below `extends: false`. Whether a follow-up withdraws open approvals is an intake decision in `default-intake.ts`.                                           |
| #7280 (who may answer `ctx.ask` questions)                                                                                              | Open             | Stays below `extends: false`           | Responder authorization is a security rule, like `approval.response` and `limits.sessionUsage`.                                                                                  |
| #7386 (text beside a side-effect tool call is narration, not posted)                                                                    | Open             | Partly covered                         | A `next` layer can issue side-effect `{ call }` steps separately from `{ settle }`, but classifying `phase: "narration"` versus `"reply"` stays in `harness/stream/emission.ts`. |

</details>

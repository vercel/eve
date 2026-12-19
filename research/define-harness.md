---
issue: https://github.com/vercel/eve/stack/7945
status: in-progress
last_updated: "2026-12-17"
---

# `defineHarness`: composable behavioral architecture for eve

## 1. Why a harness is its own layer

At its simplest, an agent is a six-line loop:

```ts
while (true) {
  const response = await callModel({ model, system, tools, history });
  history.push(...response.messages);
  if (response.toolCalls.length === 0) return response.text;
  for (const call of response.toolCalls) history.push(await runTool(call));
}
```

In practice, no production agent stays six lines for long. Over time, every serious agent accumulates dozens of behavioral opinions on top of that loop: how to recover from rate limits or context overflow, when and how to compact history, how to keep prompt caches warm, how to expose fifty tools without drowning the context window, how to nudge a model that stopped mid-output, how to hydrate images or offload huge tool results, and how to announce background tasks or workspace state.

Most frameworks fall into one of two traps when those behaviors pile up:

- **Hardcode them into the engine.** Every new behavior becomes a bespoke top-level knob on the agent config, and changing how compaction, tool discovery, or prompt layout works means forking the framework.
- **Hand the raw loop back to user code.** You get total flexibility, but you give up everything a durable backend runtime exists to guarantee: pause and resume across deploys and multi-day human approvals, multiplayer channels, per-user OAuth/MCP connections, spend limits, and kernel-enforced approval gates.

eve takes a third path: **build eve with eve.**

We added dozens of these behaviors to eve over time without originally thinking of them as composable pieces. It turns out almost all of them are—and once you separate **behavioral policy** from **durability, safety, and host mechanics**, every one of those behaviors collapses into the same stackable abstraction: `defineHarness()`.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Authoring & Harnesses (replaceable behavioral policy)                  │
│    User & extension harnesses ──▶ eve default harnesses                 │
│    (retries, compaction, caching, tool discovery, skills, attachments)  │
├─────────────────────────────────────────────────────────────────────────┤
│  Authored Capabilities & Safety Floor (always holds under extends:false)│
│    Agent instructions/tools/connections · Approvals & responder auth ·  │
│    OAuth sign-in · Spend limits · Upload & inline-byte caps · Wire codec│
├─────────────────────────────────────────────────────────────────────────┤
│  Sealed Pure Kernel                                                     │
│    Synchronous turn/wait/step decisions · Intent-before-effect commits ·│
│    Fenced generations · History & stream invariants                     │
├─────────────────────────────────────────────────────────────────────────┤
│  Narrow Host & Storage Boundary                                         │
│    SessionStorage · 4-port CoreHost · FencedActorRuntime · resolveModel │
└─────────────────────────────────────────────────────────────────────────┘
```

The guiding test is simple:

> **The default harness is an ordinary harness.** You can read eve's built-in recovery, compaction, caching, or tool-discovery policy, copy it into your own project, change three lines, and run the exact same TypeScript layer in an embedded session, a local CLI, or a durable production deployment—without knowing or caring which host is underneath.

---

## 2. How `defineHarness` works

Every harness is built from optional `(ctx, below)` hooks. An outer layer wraps its `use` children (and earlier siblings wrap later ones). Calling `below()` delegates to the next layer for _this_ stage; returning a value directly replaces the downstream decision. `below()` is lazy and memoized within a single evaluation—only `call` can start another model attempt.

```ts
import { defineHarness, isModelCallError } from "eve/experimental/harness";

const concise = defineHarness({
  async instructions(_ctx, below) {
    return [...(await below()), "Answer concisely."];
  },
});

const fallbackOnRateLimit = defineHarness({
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

export default defineHarness({ use: [concise, fallbackOnRateLimit] });
```

If you want to build a completely custom agent experience from scratch—without inheriting eve's default policies—mount it via `HarnessMount` as `{ replace: myHarness }` (or `false` for no operational policy layers). That drops eve's implicit default harnesses while keeping your agent's own authored instructions, tools, connections, skills, and the entire safety floor intact below `below()`.

### Ten public stages, three mental models

Public `defineHarness` deliberately stays small—**ten stages**, grouped into three intuitive families—plus `defineState()` for durable per-session state that survives pauses, retries, and restarts:

| Family                 | Stages                                                     | Role                                                                                                                                                               | `defineState` writes |
| ---------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| **Shaping the step**   | `tools`, `model`, `selectTools`, `instructions`, `request` | Declare harness-owned tools, pick the model, control tool visibility, assemble instruction blocks, and project each attempt's request.                             | Read-only            |
| **Owning turn policy** | `turnContext`, `compact`, `call`, `next`                   | Anchor per-turn context, compact history, wrap model attempts with retries/fallbacks, and decide what happens next (`model`, `call`, `settle`, `fail`, or `wait`). | Writable             |
| **Observing commits**  | `on`                                                       | React to committed session events without ever failing a turn.                                                                                                     | Read-only            |

Here is how those stages line up across a single durable turn:

```text
turn input ──▶ turnContext ──▶ committed history
                                      │
                                      ▼
               model ──▶ tools ──▶ instructions ──▶ compact (when needed)
                                                          │
                         ┌──── retry / fallback ──────────┘
                         ▼
                        call ──▶ request ──▶ provider wire encoding ──▶ model
                         │
                         ▼ (accepted outcome)
               runtime tool execution (approvals / OAuth / durable tools)
                         │
                         ▼
                       next ──▶ continue (model / call), wait, settle, or fail
                         │
                         └──▶ on (post-commit observers)
```

A few rules keep composition predictable:

- **Persisted vs. attempt-staged vs. ephemeral is explicit.** `turnContext`, `compact`, and tool outcomes commit to durable history. `request` edits are ephemeral projections for one attempt, and `ctx.announce(...)` deltas are **attempt-staged**—discarded on failed attempts and retries so retries stay clean, then committed to durable history when the attempt succeeds.
- **Model fallback refreshes derived state.** Calling `below({ model: otherModel })` inside `call` re-evaluates model-dependent tools, instructions, credentials, and wire encoding for the destination provider without leaking stale provider options from the failed attempt.
- **`defineState` is durable and scoped.** Any policy that needs memory across steps or turns (retry counters, unlocked tools, sticky capabilities, failure tracking) uses `defineState()` inside policy stages; the runtime persists it atomically with turn state.

---

## 3. Inside eve's default harness: everything that is now swappable

The biggest shift in this architecture is not that users can add a tiny instruction tweak—it is that **nearly every opinionated behavior in eve is now a named, inspectable, swappable harness layer** sitting on top of the same ten stages (plus a small `eve/internal` proving ground for newer primitives).

When you run a stock eve agent, your harness wraps this stack from the outside in:

```text
Outermost
  ├── Your harness / extension harnesses            (override, filter, wrap, or { replace: Harness } / false)
  │
  ├── Runtime Policy Harnesses                      (dropped by { replace } / false)
  │     ├── buildDirectoryHarness                   (eve__search + eve__tool proxy discovery)
  │     ├── skillsHarness                           (eve__skill + skill guidance & change notes)
  │     ├── subscriptionsHarness                    (eve__subscribe + subscribable-source notes)
  │     ├── backgroundTasksHarness                  (eve__task_wait/cancel + [Tasks] notes)
  │     ├── workspaceHarness                        (workspace / cwd instructions)
  │     └── sandboxAttachmentsHarness               (Two-Clock media storage & hydration)
  │
  ├── Core Policy Harnesses (defaultCoreHarness)    (dropped by { replace } / false)
  │     ├── defaultPromptCacheHarness               (semantic promptCache + cache-aware waits)
  │     ├── defaultStructuredOutputHarness          (outputSchema retry & prose nudges)
  │     ├── defaultContinuationHarness              (length-cutoff continuation via defineState)
  │     ├── defaultCompactionHarness                (proactive & native-then-text compaction)
  │     └── defaultRecoveryHarness                  (retries, overflow, maxOutputTokens, tool fallback)
  │
  ├── Opt-in Built-ins & Capability Harnesses
  │     ├── defaultToolsHarness                     (ask_question, sleep — gated by defaultTools: false)
  │     ├── codeModeHarness                         (sandboxed JS workflow({ js }) via defineDurableTool)
  │     └── subagentsHarness                        (agent delegation tool + child relay)
  │
  ├── Authored Floor                                (preserved even under { replace } / false)
  │     └── Agent instructions, tools, connections, skills, reply-tool floor for outputSchema
  │
  └── Sealed Safety Floor & Pure Kernel             (cannot be bypassed)
        └── Approvals, OAuth, spend limits, upload/inline caps, fetch budgets, history repair
Innermost
```

### Collapsible taxonomy of customizable behaviors

Expand any area below to see what eve's built-in layer owns, which stages it uses, and what you can swap in instead.

<details>
<summary><strong>1. Resilience, retries, fallback &amp; output sizing</strong> — <code>defaultRecoveryHarness</code></summary>

- **Stages used:** `call`, `defineState`
- **What eve's default owns:** Exponential backoff on transient network and rate-limit failures, automatic `maxOutputTokens` bumps when a response truncates, overflow compaction (`await ctx.compact({ overflow: true })`), and stripping unsupported provider tools (like `web_search` on a model that rejects it) based on typed semantic `ModelErrorReason` (`rate_limit`, `context_overflow`, `request_rejected.unsupportedTools`, `imageRejected`, `maxOutputTokensLimit`).
- **How you can swap it:** Wrap `call` to route rate-limited or expensive turns to a secondary provider (`below({ model })`), enforce a strict single-attempt budget for latency-sensitive endpoints, or replace `defaultRecoveryHarness` entirely via `{ replace: myHarness }` while still receiving normalized `ModelErrorReason` facts.

</details>

<details>
<summary><strong>2. Compaction strategies</strong> — <code>defaultCompactionHarness</code>, <code>textCompaction</code>, <code>nativeCompaction</code>, <code>createCompactionHarness</code>, <code>referenceCompaction</code></summary>

- **Stages used:** `call`, `compact`
- **What eve's default owns:** Proactive pre-turn threshold checks (`call` triggering `ctx.compact()`) and a native-then-text strategy (`compact`) that checks `ctx.native.isEnabled`, attempts provider-native compaction via `ctx.native.compact()`, and falls back to model-generated text summarization if native compaction is unavailable or fails—preserving stored native records safely across providers.
- **How you can swap it:** Plug in any custom `compact(ctx)` handler—for example, sliding-window pruning, semantic clustering, or an archival disk-backed compactor (like `fx`'s `M`/`T`/`L` handles + BM25 `read_tool_result` tool)—without touching token estimation, history validation, or compaction lifecycle events (`context.started` / `context.settled`).

</details>

<details>
<summary><strong>3. Prompt caching &amp; dynamic announcements</strong> — <code>defaultPromptCacheHarness</code>, <code>createPromptCacheHarness</code></summary>

- **Stages used:** `request`
- **What eve's default owns:** Sets semantic `promptCache: { mode: "auto" }` on requests and emits cache-aware waiting advice via `ctx.announce(...)` when long sleeps or waits might expire a hot prompt prefix. The attempt-local provider wire adapter compiles semantic intent (`{ mode: "auto" | "off", ttl?: "5m" | "1h" }` plus `InstructionBlock.cacheControl`) fresh for each target provider—and coalesces multi-block system instructions for providers without multi-system cache breakpoints—so falling back from Anthropic to OpenAI or Gemini never leaks incompatible provider options or drops system blocks.
- **How you can swap it:** Toggle `promptCache: { mode: "off" }` or `{ mode: "auto", ttl: "1h" }` per step, disable cache-aware wait advice, or inject your own dynamic turn context via `ctx.announce({ key, placement: "before_input" | "after_input", ... })` without busting the cached system prefix.

</details>

<details>
<summary><strong>4. Continuations, verifiers &amp; structured output</strong> — <code>defaultContinuationHarness</code> &amp; <code>defaultStructuredOutputHarness</code></summary>

- **Stages used:** `next`, `defineState` (and `tools` for static `createStructuredOutputHarness(schema)`)
- **What eve's default owns:** Tracks consecutive length-cutoff continuations in `defineState` so a truncated turn automatically resumes up to a bounded retry limit, and nudges the model to settle via `eve__reply` when an `outputSchema` is active (while keeping `eve__reply` itself in the safety floor for per-turn `outputSchema`).
- **How you can swap it:** Author custom verifier loops (run a test command or judge check before allowing `{ settle }`), build multi-branch `output_limit` recovery using `ctx.lastStep` (`finishReason`, `invalidToolCalls`, `providerExecutedToolCalls`, `usage`), or change how structured-output retries behave.

</details>

<details>
<summary><strong>5. Tool availability &amp; discovery UX (no baked-in <code>catalog</code> stage!)</strong> — <code>ToolVisibility</code>, <code>ToolDirectory</code> &amp; <code>buildDirectoryHarness</code></summary>

- **Stages used:** `tools`, `selectTools`, `request`, `call`, `defineState`
- **The deeper primitives:** Rather than baking eve's `eve__search` / `eve__tool` UX into a special `catalog` stage, eve separates **advertised** from **callable** with three-state tool visibility in `selectTools(ctx, below)`:
  - `"direct"` — advertised in the model's tool schema and callable directly.
  - `"deferred"` — omitted from the model's tool schema (zero schema tokens), still callable in the step namespace.
  - omitted from the returned map — forbidden everywhere (neither advertised nor callable via proxies or code mode).
    Combined with a finalized, read-only `ctx.toolDirectory` (`list`, `describe`, `has`, `namespaces`) and `ctx.resolveLazy(name)` for lazy MCP/connection tools, **five completely different discovery strategies** all work on plain `defineHarness`:

| Discovery strategy                                               | How it works on `defineHarness`                                                                                                                                                            | Tradeoff                                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| **Flat / eager**                                                 | Flip every `"deferred"` tool to `"direct"` in `selectTools()`.                                                                                                                             | Simplest; largest prompt schema.                                                               |
| **Unlock-on-search** _(Claude Code `ToolSearch` style)_          | A plain `search_tools` tool queries `ctx.toolDirectory` and writes matches to `defineState`; `selectTools()` promotes them (via `ctx.resolveLazy` for MCP) to `"direct"` on the next step. | Native JSON Schema enforcement, 1 receipt, zero proxy; busts prompt cache once when unlocking. |
| **Phase / role-gated** _(plan → edit → deploy)_                  | `selectTools()` filters or hides tools by phase stored in `defineState` or caller permissions.                                                                                             | Hard capability narrowing per phase.                                                           |
| **Cache-stable proxy** _(eve's default `buildDirectoryHarness`)_ | Keeps hidden tools out of the schema and exposes `eve__search` + `eve__tool` (with composable `SearchableSource`s and fail-closed `ownerTool` pruning).                                    | 100% cache-stable tool list across turns.                                                      |
| **Code mode** _(`codeModeHarness`)_                              | Keeps tools `"deferred"` from the model schema and invokes them programmatically inside sandboxed JS via `ctx.callTools()`.                                                                | Batching & data shaping without round-trips.                                                   |

</details>

<details>
<summary><strong>6. Skills, subscriptions, background tasks &amp; workspace</strong> — standalone runtime harnesses</summary>

- **Stages used:** `tools`, `tools`, `instructions`, `request`, `call`, `defineState`
- **What eve's defaults own:**
  - `skillsHarness`: provides `eve__skill`, injects static skill listings, announces changed skills, and plugs into `buildDirectoryHarness` as a `SearchableSource` with `ownerTool: "eve__skill"` (so deleting `eve__skill` in an outer `selectTools()` layer automatically prunes skill search results too).
  - `subscriptionsHarness`: provides `eve__subscribe` / `eve__subscription_stop`, manages sticky availability in `call`, and announces subscribable sources.
  - `backgroundTasksHarness`: reads the read-only `ctx.tasks` snapshot (`working`, `idle`, `pendingResults`), offers `eve__task_wait` / `eve__task_cancel` when tasks exist, and announces `[Tasks]` status and guidance.
  - `workspaceHarness`: contributes workspace/cwd instructions cleanly to the system prompt.
- **How you can swap them:** Replace any of them with your own presentation, remove `eve__skill` or `eve__subscribe` cleanly in `selectTools()`, or drop the entire bundle via `{ replace: myHarness }` or `false`.

</details>

<details>
<summary><strong>7. Attachments &amp; tool output projection</strong> — <code>sandboxAttachmentsHarness</code> (via <code>defineInternalHarness</code>)</summary>

- **Stages used:** `toolResult`, `request` (`ctx.attachments.renderWith`)
- **What eve's default owns:** Stores large inline tool file outputs as compact `eve-sandbox://...` pointers on write, and hydrates images/PDFs inline with sandbox path labels on each model attempt (falling back to path notes for non-inlineable types or missing files).
- **How you can swap it:** Swap in an `inlineVision` renderer (raw image bytes, no sandbox paths), a `notesOnly` renderer (zero vision tokens), PII/secret redaction, disk-backed output spill handles (`T1`, `T2`), or mid-turn `<scoped-rules>` injection—all while the `UploadPolicy` and `3 MiB / 10 MiB` inline-history safety caps remain enforced below `{ replace } / false`.

</details>

<details>
<summary><strong>8. Durable interactive tools, code mode &amp; subagents</strong> — <code>defaultToolsHarness</code>, <code>codeModeHarness</code>, <code>subagentsHarness</code></summary>

- **Stages used:** `tools`, `tools`, `request`, `next` (plus `defineDurableTool` in `eve/internal`)
- **What eve's defaults own:**
  - `defaultToolsHarness` (`ask_question`, `sleep`): controlled independently via `defaultTools: false`, orthogonal to `{ replace } / false`.
  - `codeModeHarness`: runs sandboxed JS programs that checkpoint resumable `O(1)` cursors (`ctx.cursor`) and submit batched, approval-aware, replay-safe tool calls (`ctx.callTools`).
  - `subagentsHarness`: exposes the `agent` delegation tool on top of the actor-level subagent supervisor.
- **How you can swap them:** Disable default tools without losing recovery/compaction (`defaultTools: false`), replace `ask_question` with a multi-question CLI prompt tool, or plug in a completely different multi-agent UX (such as persistent named subagents with `message`/`wait`/`stop`/`close`/`approve`/`deny`) on the actor boundary with a thin `defineHarness` layer.

</details>

### Real-world proof: replicating an entire terminal coding CLI (`defineFxHarness`)

To stress-test whether this abstraction holds up under a materially different agent design, we replicated **`fx`**—a full terminal coding agent with frozen cache-stable prompts, live `AGENTS.md` rule diffs, mid-turn `<scoped-rules>` discovery, disk-backed output spill handles, archival `M`/`T`/`L` compaction with BM25 `read_tool_result`, four-branch `output_limit` recovery, multi-question `ask_user_question`, live permission modes, and persistent named subagents—directly on `@eve/core` with zero framework patches or subsystem stubs.

The entire behavioral brain (`fx-harness/`) came out to **2,090 lines across 8 files**, with just **382 lines in `index.ts`** (and **184 lines** for the `defineHarness({ ... })` hook wiring itself), composed cleanly under `permissionsHarness` and `namedSubagentsHarness` with `CoreAgentInput.approval` staying below `{ replace } / false`.

<details>
<summary><strong>Explore the <code>defineFxHarness</code> breakdown &amp; wiring excerpt</strong> (2,090 LoC total · 382 LoC in <code>index.ts</code> · 184 lines of hooks)</summary>

#### File breakdown (`fx-harness/`, 8 active files)

| File                      | Total LoC | Non-empty | Role                                                                                                               |
| ------------------------- | --------: | --------: | ------------------------------------------------------------------------------------------------------------------ |
| `index.ts`                |   **382** |       348 | `defineFxHarness(...)` — **184 lines** for the `defineHarness({ ... })` hook block + 5 `defineState` slots + setup |
| `compactor.ts`            |       663 |       611 | Archival `M`/`T`/`L` compaction, verbatim kept turns, and ledger prompt                                            |
| `rules.ts`                |       392 |       352 | System prompt, `<global-rules>`, `<project-rules>`, `<scoped-rules>`, and live rule diffs                          |
| `result-store.ts`         |       315 |       288 | Disk spill handles + BM25 `read_tool_result` search                                                                |
| `output-limit.ts`         |        95 |        88 | 4-branch `output_limit` recovery + consecutive identical-failure escalation                                        |
| `turn-context.ts`         |        88 |        82 | `<fx-turn-context>` + `<fx-context-update>` rendering                                                              |
| `ask-user-question.ts`    |        80 |        77 | Multi-question durable HITL (`ctx.ask`; 25 lines of loop + JSON Schema)                                            |
| `encoding.ts`             |        75 |        70 | Carried XML tag spoofing escape (`&lt;`)                                                                           |
| **Total (`fx-harness/`)** | **2,090** | **1,916** | Composed beneath thin `permissionsHarness` + `namedSubagentsHarness` layers                                        |

#### Concise wiring excerpt (`fx-harness/index.ts`)

```ts
const sentRulesState = defineState<SentRulesState | undefined>("fx/sent-rules", () => undefined);
const ruleAnnouncementState = defineState<PendingRuleAnnouncement | undefined>(
  "fx/rule-announcement",
  () => undefined,
);
const frozenRuntimeState = defineState<FrozenRuntimeState | undefined>(
  "fx/frozen-runtime-context",
  () => undefined,
);
const failureTrackerState = defineState<TurnFailureTracker | undefined>(
  "fx/identical-failure-tracker",
  () => undefined,
);
const outputLimitState = defineState<OutputLimitTracker | undefined>(
  "fx/output-limit-tracker",
  () => undefined,
);

const fxLayer = defineInternalHarness({
  // 1. Prompt-cache-stable system prefix (base prompt + frozen rules + initial runtime context)
  instructions: async (_ctx, below) => {
    const lower = await below();
    const rules = ensureInitialRules();
    return [
      { cacheControl: true, text: basePrompt },
      ...(rules.frozenBlock.length > 0 ? [{ cacheControl: true, text: rules.frozenBlock }] : []),
      { text: ensureFrozenRuntime() },
      ...lower,
    ];
  },

  // 2. Atomic turn-level deltas placed after the user message (zero cache busting)
  request: async (ctx, below) => {
    const req = await below();
    if (ctx.purpose !== "turn") return req;
    const liveRuntime = currentTurnContextText();
    ctx.announce({
      initial: ensureFrozenRuntime(),
      key: "fx.runtime_context",
      kind: "context.state",
      placement: "after_input",
      render: () => renderContextUpdate(liveRuntime),
      value: liveRuntime,
    });
    const ruleDiff = ruleAnnouncementState.get();
    if (ruleDiff !== undefined) {
      ctx.announce({
        initial: "",
        key: "fx.rule_updates",
        kind: "context.instruction",
        placement: "after_input",
        render: () => ruleDiff.text,
        value: ruleDiff.digest,
      });
    }
    return req;
  },

  // 3. Persist initial frozen snapshots, check live AGENTS.md edits, trigger pre-turn compaction
  call: async (ctx, below) => {
    if (ctx.purpose === "turn") {
      syncFrozenAndLiveRules();
      if (!ctx.hasEmittedOutput && ctx.request.messages.length > 0) await ctx.compact();
    }
    return await below();
  },

  // 4. Archival M/T/L + verbatim-turn compaction via ctx.call()
  compact: async (ctx) => await runFxCompaction(ctx, { store: resultStore }),

  // 5. Multi-branch output_limit recovery via HarnessLastStep
  next: async (ctx, below) => {
    const action = await below();
    if (ctx.reason !== "model" || ctx.lastStep?.finishReason !== "length") return action;
    const decision = decideOutputLimit(ctx.lastStep, earlierCuts);
    if (decision.action === "end_turn") {
      return { fail: { code: "OUTPUT_LIMIT_EXCEEDED", message: "Output limit reached." } };
    }
    return { model: { message: formatOutputLimitNote(decision) } };
  },

  // 6. Post-auth tool output pipeline (with writable defineState):
  //    (a) escape carried XML tags, (b) spill oversized results to disk handles,
  //    (c) track identical consecutive failures, (d) inject mid-turn <scoped-rules>
  toolResult: async (ctx, below) => projectFxToolOutput(ctx, await below()),

  // 7. Harness-owned tools (BM25 read_tool_result + durable ctx.ask ask_user_question)
  tools: {
    read_tool_result: createReadToolResultTool(resultStore),
    ask_user_question: FX_ASK_USER_QUESTION_TOOL,
  },
});

// Safety floor (CoreAgentInput.approval) stays below { replace }:
const composed = {
  replace: defineHarness([
    permissionsHarness,
    namedSubagentsHarness,
    fxLayer,
    defaultRecoveryHarness,
  ]),
};
```

</details>

---

## 4. Keeping public small: the `eve/internal` proving ground

One lesson from building real harnesses on top of eve is that **not every internal capability should rush onto the stable public surface on day one.** Public `defineHarness` deliberately stays at ten stages while two heavier primitives mature under `eve/internal` (returning the exact same composable `Harness` and `ToolDefinition` types so eve's own defaults dogfood them every day):

### `defineInternalHarness` and Two-Clock attachments

Multimodal attachments and large tool outputs happen on **two different clocks**:

```text
Clock 1 — Write Clock (runs ONCE per settled tool result, before history commits)
  tool finishes (post-approval & post-OAuth)
    ──▶ toolResult(ctx, below)  [writable defineState]
          • redact secrets, escape tags, spill >maxBytes to disk handles, inject <scoped-rules>
          • choose "sandbox" pointer vs. "inline" storage (bounded by 3 MiB / 10 MiB safety floor)
    ──▶ committed to durable session history

Clock 2 — Read / Render Clock (runs ONCE per individual model attempt)
  history loaded for Turn N (or retry / provider fallback)
    ──▶ request(ctx, below) registers ctx.attachments?.renderWith(file => "inline" | "note")
    ──▶ materializeAttempt hydrates refs once for THIS target provider
          • inline image bytes + path label for vision models
          • path note only for non-vision fallbacks or old turns (zero vision tokens)
```

Separating the two clocks keeps retries idempotent (you never re-upload or re-spill a file on a retry) and lets a single durable session switch presentation dynamically across vision and non-vision models without mutating history.

### `defineDurableTool` (and internal `defineRouteTool`)

Ordinary tools return a value in one step. Durable multi-step tools—like `ask_question`, `sleep`, and `codeModeHarness`'s sandboxed JS VM—need to pause for human input, sleep across deploys, checkpoint `O(1)` resumable cursors, or dispatch batched, approval-gated sub-tool calls (`ctx.step`, `ctx.sleep`, `ctx.ask`, `ctx.callTools`, `ctx.cursor`, `ctx.fail`, `onCancel`). `defineDurableTool` exposes those primitives cleanly under `eve/internal` while preserving a lean bundle path for minimal core embedders.

Similarly, `defineRouteTool` stays strictly in `eve/internal` so eve's default `eve__tool` proxy preserves single-receipt approval cards, mid-stream connection prewarming, and native `toModelOutput` without adding a `catalog` stage to `defineHarness`.

---

## 5. Where the harness ends: safety, kernel, and host boundaries

A harness abstraction is only trustworthy if the lines _around_ it are sharp. Four categories of functionality intentionally stay outside `defineHarness`:

| Layer outside `defineHarness`                                       | What lives here                                                                                                                                                                                                                                                                                                                                                                                        | Why it must stay outside                                                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Safety & wire-correctness floor** _(below `{ replace } / false`)_ | Spend limits (`limits.sessionUsage`), approval evaluation & responder provenance (`CoreAgentInput.approval`), OAuth sign-in, `UploadPolicy` & `3 MiB / 10 MiB` inline-history caps, per-session response byte budgets, input schema validation, stored tool-history repair, and provider wire codecs (`stripWebSearchInclude`, stored native compaction replay, provider cache/system-block encoding). | Must remain un-bypassable even when a user replaces every default policy with `{ replace }` / `false` or falls back across providers.          |
| **Pure kernel & durable execution**                                 | Synchronous decision functions (`decideNext`, `decideAfterModel`, `sessionWait`), intent-before-effect commits, fence generations, and atomic event publication.                                                                                                                                                                                                                                       | Keeps durability and crash recovery provable and host-independent.                                                                             |
| **Narrow host & storage boundary**                                  | `SessionStorage`, explicit 4-port `CoreHost` (`provider`, `auth`, `host`, `telemetry`), `FencedActorRuntime`, `resolveModel`, sealed `@eve/core` (zero vendored `#compiled/*` deps), opt-in HITL `eve/internal/core/bare` (`~30.6 KB` min bare-core), actor-boundary multi-agent supervisors, and Workflow World containment.                                                                          | Lets the exact same harness run unchanged in an in-memory unit test, a native CLI binary, a Node server, or a durable Workflow deployment.     |
| **Authored resource compilation**                                   | `AgentPlan` unifying disk-compiled and inline agents, memoized dynamic resource slots (`cachedSlot`), and mutating post-commit lifecycle hooks (`hooks.ts`).                                                                                                                                                                                                                                           | Resource discovery, declaration versioning, and side-effecting hooks have different failure and caching semantics than turn-time model policy. |

---

## 6. What's next

With the ten-stage public harness (`eve/experimental/harness` and `defineAgent({ experimental: { harness } })` shipping in Stack `#7945` via PR `#8027`), the `eve/internal` proving ground, and the narrow core/host boundary in place, four focused follow-ups remain intentionally open for future iterations:

1. **Programmatic per-call tool scheduling and `finishReason === "length"` admission** — letting a harness decide parallelism, per-resource locking (e.g., serializing edits to the same file while parallelizing reads), eager mid-stream execution, and executing complete calls on truncated responses programmatically rather than via static tool flags.
2. **Multi-actor `CoreSessionHandle` controls and UI transcript projection** — graceful `interrupt()`, non-blocking durable `deliver({ turnPolicy: "steer", auth })`, `externalUsage` rollup, session `onClose` resource cleanup, and an opt-in step-scoped block reducer outside `@eve/core`.
3. **Graduating `eve/internal` primitives to public API** — promoting `toolResult`, `defineDurableTool`, and `defineTool({ tags })` once battle-tested across eve and embedded CLIs.
4. **Full Workflow host convergence** — gradually unifying Workflow World's remaining session-engine interfaces onto the same `FencedActorRuntime` / `SessionStorage` boundary used by embedded and server hosts.

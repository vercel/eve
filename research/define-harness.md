---
issue: https://github.com/vercel/eve/stack/8058
status: in-progress
last_updated: "2026-12-18"
---

# `defineHarness`: composable behavioral architecture for eve

## 1. Why `defineHarness` exists

By default, eve gives a clean interface for defining an _agent_. You plug in your model, tools, skills, instructions, and then eve plugs in some opinionated defaults for how to arrange that information and make it available to the model.

Some of these default behaviors hide a lot of complexity for the user. We have a whole tool catalog with deferred tools that are exposed to the model in a cache-safe way, a memory system that injects and collects information at specific places, different fallback behaviors for specific error states on the model calls, etc.

These are all great to have, but reasonable minds can differ on the specifics. Stock eve is tuned well to be a great out of the box experience, but as people hill-climb their own use cases and use eve in particular niches, they will naturally want more and more control over how their agent behaves.

We want eve to be the place to build **ALL** durable cloud agents. **ANY** behavior that you could conceivably want to express should be expressible with eve, without giving up durability or lifecycle guarantees.

### Build eve with eve

`defineHarness` is the natural endpoint of building eve with eve. Every single behavioral feature in eve is built through this primitive:

- memory
- compaction
- model selection
- the tool catalog
- skills
- attachments
- code mode

Every subjective choice in eve's defaults is something you can inspect, wrap, or replace.

As a test, I replicated all of `fx`'s terminal coding-agent behavior on eve's core in ~2000 LoC. To the model, a session on this agent feels identical to a session on regular `fx`.

We want to be in a place where essentially any durable agent can be expressed as a particular instance of eve with a custom harness definition.

And regardless of how customized your harness gets, eve guarantees that it will still have the exact same durability guarantees and the exact same event lifecycle. So a UI that works for one eve agent will work for all eve agents. You don't need to re-derive how to make it safe to have multiplayer sessions or how to spin down to zero when you reach a turn boundary, etc.

---

## 2. How `defineHarness` works

A harness is an object of optional `(ctx, below)` hooks. You can compose harnesses into a list where each layer wraps the ones after it: call `below()` to run the next layer, or return a value directly to override it.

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

export default defineHarness([concise, fallbackOnRateLimit]);
```

Mounting a harness on an agent wraps eve's defaults. To start from a clean slate without those defaults, mount it as `{ replace: myHarness }` (or `false` for no policy layers). Your agent's authored tools, instructions, connections, skills, and the safety floor stay intact underneath.

### Overall shape

`defineHarness` has eleven stages in three groups, paired with `defineState()` for durable per-session state and `ctx.turn.metadata` for durable per-turn data:

| Group               | Stages                                                     | What they do                                                                                                                                                        | State writes |
| ------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Shape the step**  | `tools`, `model`, `selectTools`, `instructions`, `request` | Add harness tools, pick the model, control tool visibility, assemble instructions, and shape each request (including headers).                                      | Read-only    |
| **Own turn policy** | `turnContext`, `compact`, `call`, `toolResult`, `next`     | Anchor turn context, compact history, wrap model attempts, transform tool outputs, and pick the next step (`model`, `call`, `settle`, `cancel`, `fail`, or `wait`). | Writable     |
| **Observe commits** | `on`                                                       | React to committed session events (including provider metadata on settled model calls) without ever failing a turn.                                                 | Read-only    |

---

## 3. Inside eve's default harness

Nearly every opinionated behavior in eve is now a named, swappable harness layer built on those eleven stages. When you run a stock eve agent, your harness wraps this stack from the outside in:

```text
Outermost
  ├── Directory prune                               (prunes unoffered search/proxy helpers after selectTools)
  ├── Your harness / extension harnesses            (wrap, override, or { replace: Harness } / false)
  │
  ├── Runtime Policy Harnesses                      (dropped by { replace } / false)
  │     ├── Directory discovery                     (search and proxy-call tools)
  │     ├── Skills                                  (skill loading, guidance, and change notes)
  │     ├── Subscriptions                           (event subscription tools and source notes)
  │     ├── Background tasks                        (task wait/cancel tools and status notes)
  │     ├── Attachments                             (media storage and per-attempt hydration)
  │     └── Workspace                               (workspace and working-directory instructions)
  │
  ├── Core Policy Harnesses (defaultCoreHarness)    (dropped by { replace } / false)
  │     ├── Recovery                                (retries, overflow, output sizing, tool fallback)
  │     ├── Structured output                       (output-schema retries and nudges)
  │     ├── Continuation                            (length-cutoff continuation)
  │     ├── Compaction                              (proactive native-then-text compaction)
  │     └── Prompt caching                          (cache intent and cache-aware waits)
  │
  ├── Opt-in Built-ins & Capabilities
  │     ├── Default tools                           (ask_question, sleep — gated by defaultTools: false)
  │     ├── Code mode                               (sandboxed JS execution over deferred tools)
  │     └── Subagents                               (delegation tool and child session relay)
  │
  ├── Authored Floor                                (preserved under { replace } / false)
  │     └── Agent instructions, tools, connections, skills, memory, structured-output reply floor
  │
  └── Sealed Safety Floor & Pure Kernel             (cannot be bypassed)
        └── Approvals, OAuth, spend limits, upload and history caps, wire codecs
Innermost
```

### Swappable defaults by area

Expand any section to see what eve's built-in layer owns and how to replace it.

<details>
<summary><strong>1. Retries, fallback &amp; output sizing</strong> — <code>defaultRecoveryHarness</code></summary>

- **Stages:** `call`, `defineState`
- **Default behavior:** Exponential backoff on transient network and rate-limit errors, automatic output-token bumps on truncation, overflow compaction, and stripping unsupported provider tools (like web search) using normalized error reasons.
- **How to swap:** Wrap `call` to fall back to another model with `below({ model })`, cap retry attempts for latency-sensitive paths, or replace recovery entirely.

</details>

<details>
<summary><strong>2. Compaction strategies</strong> — <code>defaultCompactionHarness</code>, <code>textCompaction</code>, <code>nativeCompaction</code>, <code>createCompactionHarness</code>, <code>referenceCompaction</code></summary>

- **Stages:** `call`, `compact`
- **Default behavior:** Checks token thresholds before turns, tries provider-native compaction when available, and falls back to model-generated text summaries while keeping native records safe across model switches.
- **How to swap:** Supply any `compact` handler—sliding windows, semantic pruning, or archival disk-backed compaction—while eve keeps handling token budgets, validation, and compaction events.

</details>

<details>
<summary><strong>3. Prompt caching &amp; dynamic announcements</strong> — <code>defaultPromptCacheHarness</code>, <code>createPromptCacheHarness</code></summary>

- **Stages:** `request`
- **Default behavior:** Sets semantic cache intent on requests and announces cache-aware wait advice when long pauses might expire a warm prefix. Each provider adapter compiles that intent fresh per model so fallbacks never leak incompatible options.
- **How to swap:** Override cache mode or TTL per step, turn off wait advice, or inject dynamic turn announcements before or after user input without busting the system prefix.

</details>

<details>
<summary><strong>4. Continuations, verifiers &amp; structured output</strong> — <code>defaultContinuationHarness</code>, <code>defaultStructuredOutputHarness</code></summary>

- **Stages:** `next`, `defineState` (and `tools` for `createStructuredOutputHarness`)
- **Default behavior:** Resumes length-truncated turns up to a bounded retry count in durable state, and nudges the model to finish with valid structured output when an output schema is active.
- **How to swap:** Add verifier loops (run tests or a judge before settling), build custom output-limit recovery, or change structured-output retries.

</details>

<details>
<summary><strong>5. Tool availability &amp; discovery UX</strong> — <code>ToolVisibility</code>, <code>ToolDirectory</code>, <code>buildDirectoryHarness</code></summary>

- **Stages:** `tools`, `selectTools`, `request`, `call`, `defineState`
- **How it works:** Instead of a hardcoded catalog stage, `selectTools` separates advertised tools from callable tools with three states:
  - `"direct"` — shown in the model's tool schema and callable directly.
  - `"deferred"` — omitted from the schema (zero schema tokens), still callable in the step namespace.
  - omitted from the returned map — blocked everywhere, including proxies and code mode.

Combined with the read-only tool directory and lazy connection loading, five discovery patterns work on plain `defineHarness`:

| Pattern                            | How it works                                                                                        | Tradeoff                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **Flat / eager**                   | Mark every `"deferred"` tool `"direct"` in `selectTools`.                                           | Simplest; largest prompt schema.                               |
| **Unlock-on-search**               | A search tool writes matches to durable state; `selectTools` promotes them to `"direct"` next step. | Native schema enforcement; busts prompt cache once per unlock. |
| **Phase / role-gated**             | `selectTools` filters tools by durable phase state or caller permissions.                           | Hard capability narrowing per phase.                           |
| **Cache-stable proxy** _(default)_ | Keeps deferred tools out of the schema behind search and proxy-call tools.                          | Cache-stable tool list across turns.                           |
| **Code mode**                      | Keeps tools `"deferred"` and invokes them inside sandboxed JS.                                      | Batching and data shaping without extra round-trips.           |

</details>

<details>
<summary><strong>6. Memory, skills, subscriptions, background tasks &amp; workspace</strong> — standalone runtime harnesses</summary>

- **Stages:** `tools`, `selectTools`, `instructions`, `turnContext`, `compact`, `request`, `call`, `on`, `defineState`
- **Default behavior:**
  - **Memory:** recalls per-turn memory into durable state, splices it into requests with live principal and steering isolation, and captures updates on compaction and turn settlement.
  - **Skills:** provides skill loading, static listings, change notes, and directory search integration.
  - **Subscriptions:** provides subscribe/stop tools, sticky availability, and source notes.
  - **Background tasks:** exposes wait/cancel tools when tasks are active and announces task status notes.
  - **Workspace:** adds workspace and working-directory context to instructions.
- **How to swap:** Replace any layer's presentation, remove its tools in `selectTools`, or drop the implicit runtime bundle with `{ replace: myHarness }` or `false` (authored `defineMemory` stays preserved on the authored floor).

</details>

<details>
<summary><strong>7. Attachments &amp; tool outputs</strong> — <code>sandboxAttachmentsHarness</code></summary>

- **Stages:** `toolResult`, `request`
- **Default behavior:** Saves large tool file outputs as sandbox references once at settlement, then hydrates images and PDFs inline per model attempt (falling back to path notes on non-vision models).
- **How to swap:** Swap in raw inline vision, path-notes-only rendering, secret redaction, disk-backed output spill handles, or mid-turn rule injection while upload and history caps remain enforced underneath.

</details>

<details>
<summary><strong>8. Built-in interactive tools, code mode &amp; subagents</strong> — <code>defaultToolsHarness</code>, <code>codeModeHarness</code>, <code>subagentsHarness</code></summary>

- **Stages:** `tools`, `selectTools`, `request`, `next`
- **Default behavior:** Built-in `ask_question` and `sleep` tools (toggled independently via `defaultTools: false`), sandboxed JS code mode with resumable cursors and batched approval-aware calls, and subagent delegation.
- **How to swap:** Turn off built-in tools without losing recovery or compaction, replace `ask_question` with a custom prompt tool, or build a custom multi-agent UX (such as persistent named subagents).

</details>

### Real-world proof: replicating `fx` (`defineFxHarness`)

To stress-test the abstraction against a very different agent design, we replicated `fx`—a terminal coding CLI with frozen cache-stable prompts, live rule diffs, scoped mid-turn rules, disk-backed output spills, archival compaction with BM25 search, four-branch output-limit recovery, multi-question prompts, live permission modes, and persistent named subagents—directly on eve's core with zero framework patches.

The entire behavioral brain came out to **2,090 lines across 8 files**, with **382 lines in `index.ts`** (**184 lines** of `defineHarness` hook wiring), composed beneath thin permissions and subagent layers while approval enforcement stayed below `{ replace }`.

<details>
<summary><strong>Explore the <code>defineFxHarness</code> breakdown &amp; wiring excerpt</strong> (2,090 LoC total · 382 LoC in <code>index.ts</code> · 184 lines of hooks)</summary>

#### File breakdown (`fx-harness/`, 8 files)

| File                      |       LoC | Role                                                                          |
| ------------------------- | --------: | ----------------------------------------------------------------------------- |
| `index.ts`                |   **382** | `defineFxHarness(...)` — **184 lines** of hook wiring + 5 state slots + setup |
| `compactor.ts`            |       663 | Archival `M`/`T`/`L` compaction, verbatim kept turns, and ledger prompt       |
| `rules.ts`                |       392 | System prompt, global/project/scoped rules, and live rule diffs               |
| `result-store.ts`         |       315 | Disk spill handles and BM25 `read_tool_result` search                         |
| `output-limit.ts`         |        95 | Four-branch output-limit recovery and consecutive failure escalation          |
| `turn-context.ts`         |        88 | Turn context and context-update rendering                                     |
| `ask-user-question.ts`    |        80 | Multi-question durable user prompt                                            |
| `encoding.ts`             |        75 | Carried XML tag spoofing escape                                               |
| **Total (`fx-harness/`)** | **2,090** | Composed beneath thin permissions and named-subagents layers                  |

#### Wiring excerpt (`fx-harness/index.ts`)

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

const fxLayer = defineHarness({
  // 1. Prompt-cache-stable system prefix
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

  // 2. Turn-level deltas placed after the user message (zero cache busting)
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

  // 3. Persist frozen snapshots, check live AGENTS.md edits, trigger pre-turn compaction
  call: async (ctx, below) => {
    if (ctx.purpose === "turn") {
      syncFrozenAndLiveRules();
      if (!ctx.hasEmittedOutput && ctx.request.messages.length > 0) await ctx.compact();
    }
    return await below();
  },

  // 4. Archival M/T/L compaction
  compact: async (ctx) => await runFxCompaction(ctx, { store: resultStore }),

  // 5. Multi-branch output-limit recovery
  next: async (ctx, below) => {
    const action = await below();
    if (ctx.reason !== "model" || ctx.lastStep?.finishReason !== "length") return action;
    const decision = decideOutputLimit(ctx.lastStep, earlierCuts);
    if (decision.action === "end_turn") {
      return { fail: { code: "OUTPUT_LIMIT_EXCEEDED", message: "Output limit reached." } };
    }
    return { model: { message: formatOutputLimitNote(decision) } };
  },

  // 6. Post-auth tool output pipeline: escape tags, spill large outputs, track failures, inject scoped rules
  toolResult: async (ctx, below) => projectFxToolOutput(ctx, await below()),

  // 7. Harness-owned tools
  tools: {
    read_tool_result: createReadToolResultTool(resultStore),
    ask_user_question: FX_ASK_USER_QUESTION_TOOL,
  },
});

// Safety floor stays below { replace }:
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

## 4. Where the harness ends

Four layers stay outside `defineHarness` by design:

- **Safety and wire correctness.** Spend limits, approvals, responder authorization, OAuth sign-in, upload and inline-history caps, input validation, stored tool-history repair, and provider wire codecs stay enforced even when every default policy is replaced.
- **Pure kernel and durability.** Turn, wait, and step decisions live in synchronous kernel functions backed by atomic commits and fenced generations—keeping crash recovery provable and host-independent.
- **Host and storage boundary.** Storage, host ports, actor runtimes, and model resolution sit behind a small sealed core interface, so the same harness runs in a unit test, CLI, Node server, or cloud deployment.
- **Resource compilation.** Compiling agent directories, caching dynamic resources, and running side-effecting post-commit hooks have different lifecycle rules from turn policy, so they stay in the compilation and runtime layer.

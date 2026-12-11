---
title: "Experimental Custom Harnesses"
description: "Compose layered harnesses to customize instructions, tools, compaction, turn control, and built-in defaults."
---

`experimental: { harness }` on `defineAgent` lets you wrap, override, or replace how eve assembles model calls and drives each turn. The API is experimental and can change in any release. Import it from `eve/experimental/harness`.

A harness is an ordered stack of layers, outermost first. Each layer defines only the stages it needs and calls `below()` to read or delegate to lower layers. Unless a layer sets `extends: false`, eve composes `defaultEveHarness` underneath your harness automatically.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineHarness } from "eve/experimental/harness";

const customHarness = defineHarness({
  // Append instructions without replacing the agent's base prompt.
  instructions: async (_ctx, below) => [
    ...(await below()),
    "Always cite ticket IDs when referencing issues.",
  ],
  // Intercept slash commands before calling the model.
  next: async (ctx, below) => {
    if (ctx.reason === "input" && ctx.input.trim() === "/ping") {
      return { settle: "pong" };
    }
    return below();
  },
});

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: { harness: customHarness },
});
```

## How layers compose

Pass a single layer object, another `Harness`, or an array of them to `defineHarness()`. Layers run outermost first, and nested harnesses flatten in place.

```ts title="agent/harness.ts"
import { defaultEveHarness, defineHarness } from "eve/experimental/harness";

const auditLayer = defineHarness({
  name: "audit",
  on: {
    "turn.settled": async (event, ctx) => {
      console.log(ctx.session.id, event.data.outcome);
    },
  },
});

export const harness = defineHarness({
  // Drop specific built-in defaults by name while keeping the rest.
  disable: ["eve/text-answers"],
  // Compose reusable child harnesses underneath this layer.
  use: [auditLayer],
});

// Or drop every built-in default and compose only what you want.
export const minimalHarness = defineHarness({
  extends: false,
  use: [auditLayer, defaultEveHarness],
});
```

### Layer fields

| Field     | Type                 | Behavior                                                                                                                                                                       |
| --------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`    | `string`             | Identifies the layer. Naming a layer after a lower layer replaces that lower layer in place at its original stack position.                                                    |
| `disable` | `readonly string[]`  | Drops named layers below this layer. Passing an unknown layer name throws during stack composition.                                                                            |
| `use`     | `readonly Harness[]` | Composes child harnesses directly underneath this layer.                                                                                                                       |
| `extends` | `false`              | Drops `defaultEveHarness`, eve's background-task tools and instructions, workspace instructions, and framework tools below this layer. Must be on the last layer of its stack. |

Authored instructions, tools, skills, and connections, configured session usage limits (`limits.sessionUsage`), approval responder authorization, and OAuth sign-in run below the harness stack and remain active even when `extends: false` is set.

## Built-in layers in `defaultEveHarness`

`defaultEveHarness` ships eve's built-in policies as named layers. You can disable any layer by name or replace it in place with a layer carrying the same `name`.

| Layer name                       | What it does                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `eve/compact-on-overflow`        | Triggers compaction and retries once when a provider rejects a turn request for exceeding the context window.                  |
| `eve/degrade-images`             | Strips inline images and retries when a provider rejects image inputs.                                                         |
| `eve/max-output-tokens`          | Lowers `maxOutputTokens` and retries when a provider rejects the requested output cap.                                         |
| `eve/unsupported-provider-tools` | Removes provider-native tools that the active model rejects and retries.                                                       |
| `eve/empty-response`             | Nudges the model and retries up to three times after an empty turn response.                                                   |
| `eve/retry`                      | Retries transient provider errors.                                                                                             |
| `eve/length-continuation`        | Prompts the model to continue up to three times when a step stops at the output length limit.                                  |
| `eve/missing-final-output`       | Prompts the model to produce the required structured output up to two times when `outputSchema` is set and the reply omits it. |
| `eve/compaction`                 | Runs eve's default history compaction before model calls and on `session.compact()`.                                           |
| `eve/text-answers`               | Parses typed text replies as answers to open approvals and budget prompts.                                                     |
| `eve/stale-answers`              | Drops stale session-limit answers and converts stale interaction replies into user messages.                                   |

## Stage reference

Every stage is optional. Omitting a stage delegates directly to the layers below. In `tools`, `instructions`, `context`, `model`, `request`, `compact`, and `next`, the second argument `below` computes the lower layers on first call and memoizes the result for that evaluation.

| Stage          | Signature                                                            | What it controls                                                                                                                                           |
| -------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`        | `(ctx, below) => DynamicModelResult \| undefined`                    | Selects the model for a call: a gateway ID, `DefinedModel`, or `ModelSelection`.                                                                           |
| `tools`        | `Record<string, DynamicToolEntry>` or `(ctx, below) => HarnessTools` | Adds `defineTool()` tools, filters or reorders existing tools, or updates `description` and `deferred` on `HarnessTool` entries.                           |
| `instructions` | `string` or `(ctx, below) => readonly string[]`                      | Appends system instructions or rewrites system prompt parts in order.                                                                                      |
| `context`      | `(ctx, below) => readonly ModelMessage[]`                            | Computes per-turn messages placed right before that turn's input on every call for prompt caching.                                                         |
| `request`      | `(ctx, below) => HarnessRequest`                                     | Makes a final per-call edit to `{ instructions, messages, tools, providerOptions }` without mutating recorded history.                                     |
| `compact`      | `CompactionStrategy`                                                 | Rewrites stored history before a model call or on `session.compact()`. See [Experimental Compaction Strategies](./compaction).                             |
| `next`         | `(ctx, below) => HarnessAction`                                      | Decides what the turn does next: call the model, run tools directly, reply, fail, or wait for background tasks.                                            |
| `on`           | `HarnessOn`                                                          | Observer-only post-commit event handlers keyed by event type. Every layer's handlers run independently; thrown errors are logged and do not fail the turn. |

### What stages read on `ctx`

`HarnessContext` includes the session frame (`session`, `turn`, `conversation`) plus:

- `ctx.input`: text of the open turn's input, or `""` between turns.
- `ctx.history`: recorded conversation messages as of the latest saved state.
- `ctx.getSandbox()`: resolves the session's sandbox, starting it on first use.
- `ctx.harness.tools()` and `ctx.harness.instructions()`: inspect the other stages. In `request`, they reflect the whole stack; in `tools`, `instructions`, and `context`, they reflect the layers below the current layer.

`model` and `on` receive `Omit<HarnessContext, "harness">`.

## Control the turn loop with `next`

Use `next` to steer a turn before or after model steps, run tools directly without a model call, or add verifier loops.

```ts title="agent/verifier-harness.ts"
import {
  defineHarness,
  type HarnessAction,
  type HarnessNextContext,
} from "eve/experimental/harness";

export const verifyBeforeReply = defineHarness({
  next: async (ctx: HarnessNextContext, below): Promise<HarnessAction> => {
    const action = await below();

    // Run a deterministic tool call before settling a model reply once per turn.
    if (ctx.reason === "model" && "settle" in action && ctx.continuations === 0) {
      return {
        call: [{ tool: "run_checks", input: { draft: ctx.lastStep?.text ?? "" }, tag: "verify" }],
      };
    }

    // After the tagged check settles, ask the model to fix failures before replying.
    if (ctx.reason === "call") {
      const check = ctx.calls.findLast((call) => call.tag === "verify");
      if (check?.status === "failed") {
        return { model: { message: `Verification failed: ${check.error}. Fix and reply.` } };
      }
    }

    return action;
  },
});
```

### `HarnessNextContext` fields

| Field           | Type                                      | Description                                                                                                                           |
| --------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`        | `"input" \| "model" \| "call" \| "tasks"` | Why eve called `next`: new turn input arrived, a model step ended, harness-issued tool calls finished, or background tasks completed. |
| `calls`         | `readonly HarnessNextCall[]`              | Finished tool calls from the current turn (`callId`, `tool`, `input`, `output`, `error`, `status`, and optional `tag`).               |
| `lastStep`      | `HarnessLastStep \| undefined`            | The model step that just ended (`text`, `finishReason`, `toolCalls`). Present when `reason` is `"model"`.                             |
| `continuations` | `number`                                  | Number of times this layer redirected a settling turn from `below()` back to `{ model }` or `{ call }` in the current turn.           |
| `workingTasks`  | `readonly string[]`                       | IDs of background tasks currently running in the session.                                                                             |

### `HarnessAction` outcomes

| Return value                                    | Effect                                                                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `{ model: true }`                               | Runs the next model step with the current history.                                                                     |
| `{ model: { message } }`                        | Appends `message` (a string or `ModelMessage`) and runs the next model step.                                           |
| `{ call: [{ tool, input?, tag? }] }`            | Invokes tools directly through eve's tool catalog and approval checks. Results return to `next` with `reason: "call"`. |
| `{ settle: string }` or `{ settle: { text? } }` | Finishes the turn. When `text` is provided and no model text was emitted, eve sends `text` as the assistant reply.     |
| `{ fail: string }` or `{ fail: { message } }`   | Fails the turn with code `HARNESS_FAILED`.                                                                             |
| `{ wait: "tasks" }`                             | Holds the turn until background tasks finish. Fails with `HARNESS_FAILED` when `workingTasks` is empty.                |

A turn can run at most 25 `next` loop steps. Every `{ call }` and `{ model: { message } }` counts, as does a `{ model: true }` that redirects a settling turn. Exceeding this limit fails the turn with `HARNESS_LOOP_LIMIT`.

## Filter tools and edit requests per call

Use `tools` to add or narrow tools for the whole step, and `request` to narrow tools or adjust messages for one model call without altering stored history.

```ts title="agent/read-only-harness.ts"
import { defineHarness, type HarnessTool } from "eve/experimental/harness";
import { defineTool } from "eve/tools";
import { z } from "zod";

const statusTool = defineTool({
  description: "Read the current deployment status.",
  inputSchema: z.object({ service: z.string() }),
  execute: async ({ service }) => ({ service, healthy: true }),
});

export const readOnlyHarness = defineHarness({
  tools: async (_ctx, below) => {
    const existing = await below();
    const safe: Record<string, HarnessTool> = {};
    for (const [name, tool] of Object.entries(existing)) {
      if (!name.startsWith("delete_")) safe[name] = tool;
    }
    return { ...safe, check_status: statusTool };
  },
  request: async (_ctx, below) => {
    const req = await below();
    return {
      ...req,
      instructions: [...req.instructions, "Prefer read-only diagnostics first."],
    };
  },
});
```

## Related pages

- [Default Harness](../concepts/default-harness): understand eve's built-in compaction and turn loop when you do not customize the harness.
- [Experimental Compaction Strategies](./compaction): customize only history compaction through `compact` or `defaultCompaction()`.
- [Hooks](../guides/hooks): add standalone event reactions when you do not need a custom harness stack.

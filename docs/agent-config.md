---
title: "Agent Configuration"
description: "Configure an eve agent's model, reasoning effort, compaction, limits, and runtime behavior in agent.ts."
---

An agent's optional `agent.ts` calls `defineAgent` (from `eve`) to configure the model and other runtime behavior. The root agent's file lives at `agent/agent.ts`, or in the app root with a [flat layout](./reference/agent-files#flat-layout). Declared [subagents](./subagents) have their own `agent.ts` and accept the same configuration. For a new project, run `eve init <name>` first (`--non-interactive` in scripts or coding agents) to scaffold `package.json`, `tsconfig.json`, starter `agent/` files, and `AGENTS.md` before editing `agent.ts`; see [Getting Started](./getting-started).

## Set the model

A typical config selects a model:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
});
```

For a static AI Gateway model ID, make the same change with
`eve set model anthropic/claude-opus-5.5` from the project root or
`/model anthropic/claude-opus-5.5` in the local dev TUI.

Omit the root `agent.ts` to use `openai/gpt-6-luna-fast` with `reasoning: "high"`. When `agent.ts` is present, `model` is required.

Every local `agent.ts`, root or subagent, must export the value `defineAgent` returns, and so must a dynamic subagent resolver that selects a local agent. The build rejects a plain object with `Export defineAgent({...}) from "<path>".`

A gateway model ID string routes through the [Vercel AI Gateway](https://vercel.com/docs/ai-gateway). To call a provider directly and configure the model in code, pass a model instance. eve types it as `EveLanguageModel`, exported from `eve` and `eve/models`, and every AI SDK language model satisfies it.

With a static Gateway model, `agent.ts` needs no code at runtime. A dynamic model or a model instance keeps `agent.ts` loaded at runtime, because eve resolves it while the agent runs. See [Authored module lifecycle](./reference/typescript-api#authored-module-lifecycle).

Use eve's helpers for direct OpenAI or Anthropic access without installing another provider package:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

export default defineAgent({
  model: anthropic(), // claude-sonnet-5
});
```

`openai()` from `eve/models/openai` defaults to `gpt-6-luna-fast`. Both helpers accept an optional native provider model ID and read `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. In local development they can also use credentials saved through `/login`; deployments need the API key in the server environment.

For a local ChatGPT subscription, use `chatgpt()` from `eve/models/openai` and sign in with `/login`. It defaults to `gpt-6-luna-fast` and can't run in a deployment.

`/login` can switch a static Gateway string to an eve helper and manage its import, and `/model` changes the selected model and settings immediately. Edit custom provider SDK calls and dynamic expressions by hand. For provider-specific configuration, install an AI SDK provider package and pass its language model.

Model use is subject to the terms, data-processing commitments, retention behavior, and available controls of the selected provider and routing path. Review the [AI Gateway model catalog](https://vercel.com/ai-gateway/models) for gateway-routed models, and review the provider's terms when you configure a direct model instance.

eve fills some provider options by default. On model turns, a value you set at
the same path wins unchanged; a compaction summary call strips inherited caching options and forces `gateway.sessionAffinity: false`. OpenAI's native compaction request keeps them, so it reads the cache the turn built.

| Option                                                                                 | Calls                                           | Default value                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providerOptions.openai.safetyIdentifier`, `providerOptions.anthropic.metadata.userId` | OpenAI and Anthropic model and compaction calls | SHA-256 fingerprint of the turn's [`auth.current`](./guides/auth-and-route-protection#what-reaches-ctxsessionauth) authenticator, issuer, type, id, and subject. Unset when `auth.current` is `null`. |
| `providerOptions.gateway.sessionId`                                                    | AI Gateway calls                                | The Agent Runs `gen_ai.conversation.id`, shared by every turn, delegated subagent, and compaction call in the conversation.                                                                           |
| `providerOptions.openai.promptCacheKey`                                                | Direct OpenAI and `chatgpt()` turn calls        | SHA-256 hash of the session ID, unique per subagent session. Omitted on compaction summary calls, set on OpenAI's native compaction request.                                                          |

The safety identifier never contains the caller's raw identity fields or attributes. It
follows the current caller when a later turn changes users. AI Gateway hashes
session IDs longer than 256 characters.

The Gateway session ID groups the conversation's generations into one session in
the AI Gateway logs Sessions view. It also drives
[session affinity](https://vercel.com/docs/ai-gateway/models-and-providers/session-affinity):
AI Gateway tries the provider that served the previous call first so it can read
its cache, which can move a provider ahead of your `order`. Compaction summary calls
always set `sessionAffinity: false` while keeping `sessionId`; OpenAI's native compaction
request keeps affinity so it reaches the provider that holds the cache. To keep `order`
on turns too, set `sessionAffinity: false`:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  modelOptions: {
    providerOptions: {
      gateway: { order: ["bedrock", "anthropic"], sessionAffinity: false },
    },
  },
});
```

### Attribute AI Gateway spend per agent

When several agents share one Vercel project, AI Gateway can split their spend only by tag. Set `modelOptions.gatewayAgentTag` to add `agent:<name>` to `providerOptions.gateway.tags` on the agent's AI Gateway calls, including compaction. The name is the one eve sends as the `x-title` header:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  modelOptions: { gatewayAgentTag: true },
});
```

The tag is opt-in because AI Gateway [bills each tag](https://vercel.com/docs/ai-gateway/observability-and-spend/custom-reporting) and accepts at most 10 per request, each up to 64 characters. eve adds it after your own `tags`, and skips it when they already include it, already hold 10, or the tag would be too long. A dynamic model returns `gatewayAgentTag` in each selection's `modelOptions`. To share these options across a workspace's agents, export them from a module each `agent.ts` imports.

### Use a local model

To test against a model on your own machine, use the AI SDK
[OpenAI-compatible provider](https://ai-sdk.dev/providers/openai-compatible-providers).
It works with any local server that implements the OpenAI Chat Completions API,
such as Ollama, LM Studio, llama.cpp, or vLLM. With
[Ollama](https://docs.ollama.com/api/openai-compatibility):

```bash
pnpm add @ai-sdk/openai-compatible
ollama pull gpt-oss:20b
OLLAMA_CONTEXT_LENGTH=64000 ollama serve
```

```ts title="agent/agent.ts"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";

const ollama = createOpenAICompatible({
  name: "ollama",
  baseURL: "http://localhost:11434/v1",
  includeUsage: true, // report token usage while streaming
});

export default defineAgent({
  model: ollama("gpt-oss:20b"),
  modelContextWindowTokens: 64_000,
});
```

- **Context window.** AI Gateway has no metadata for local models, so set
  `modelContextWindowTokens` to the context length your server allocates, not
  the model's maximum. eve uses it to decide when to compact. Ollama allocates
  as little as 4K tokens by default; raise it to at least 64K for agents, as
  above.
- **Tool calling.** eve agents call tools on most turns, so pick a model with
  native tool-calling support. `gpt-oss:20b`, `qwen3`, and `gemma4` are good
  starting points on Ollama.
- **Usage.** `includeUsage: true` lets token usage reach eve's
  [session limits](#runtime-limits). Local models report no cost, so
  `costUsd` stays unset in a `sessionUsage` check.
- **Other servers.** Change `baseURL`, for example to
  `http://localhost:1234/v1` for LM Studio. Pass `apiKey` for a remote
  OpenAI-compatible server that requires one.

A deployment cannot reach a server on your machine, so use a Gateway or hosted
provider model when you deploy.

### Choose the model dynamically

To select a model from the incoming prompt with an AI SDK decision model, use
[`auto` from `eve/models`](./guides/decide).

`model` also accepts `defineDynamic(fn)` from `eve/models` or `eve`. The function returns the
model, and a dynamic model has no compiled default.

```ts title="agent/agent.ts"
import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

export default defineAgent({
  model: defineDynamic((ctx) =>
    ctx.session.auth.initiator?.attributes.plan === "enterprise"
      ? "anthropic/claude-opus-5.5"
      : "anthropic/claude-sonnet-5",
  ),
});
```

The function returns a Gateway model ID, a model instance such as an AI SDK language model, or a selection object. See
[Dynamic capabilities](./guides/dynamic-capabilities) for the context and memo rules.

- **When it changes.** eve runs the function before each ordinary model call. A memo keyed by
  `ctx.turn?.id ?? null` keeps a choice for the turn; `ctx.session.id` keeps it until a deployment
  change. Switching models can reduce prompt-cache reuse.
- **Failures stop the turn.** A thrown error or invalid selection fails the turn before the
  provider call. `null` is not a model. Missing credentials fail at request time.
- **Serialization.** Only memo results must be JSON. The function can return a live provider
  instance built from those results. `ctx.model` is unavailable during model selection.
- **Selection object.** `{ model, reasoning?, modelContextWindowTokens?, modelOptions? }`.
  Omit `modelContextWindowTokens` to read it from the AI Gateway model catalog that `eve build` or
  `eve dev` recorded, without a network request. A model that catalog doesn't list fails the turn. Set
  `modelContextWindowTokens` for an unlisted, custom, or newly published model, or rebuild. Dynamic agents cannot set sibling `modelContextWindowTokens` or
  `modelOptions` fields; return per-model values from the function.

The `session.started` runtime identity does not include a model ID for a dynamic agent. Each public
`model.started` event reports the concrete model selected for that model call.

### Run the model on each person's credential

Some agents call the model with a credential that belongs to the person using them, such as their own Vercel access token for AI Gateway. `defineModel` from `eve/models` puts a connection-style `auth` on a model. eve resolves the credential before each model call and passes it to `create`, which builds the provider model.

```ts title="agent/agent.ts"
import { connect } from "@vercel/connect/eve";
import { createGateway } from "ai";
import { defineAgent } from "eve";
import { defineDynamic, defineModel } from "eve/models";

const ownGateway = defineModel({
  id: "anthropic/claude-sonnet-5",
  auth: connect("vercel/myagent"), // your Vercel Connect connector for Sign in with Vercel
  create: ({ token }) =>
    createGateway({ apiKey: token, teamIdOrSlug: "acme" })("anthropic/claude-sonnet-5"),
});

export default defineAgent({
  model: defineDynamic((ctx) =>
    ctx.session.auth.current?.principalType === "user" ? ownGateway : "anthropic/claude-sonnet-5",
  ),
});
```

A signed-in person's calls reach AI Gateway with their own Vercel access token, and `teamIdOrSlug` scopes the call to the `acme` team. Every other session uses the project's credential.

| Field     | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`      | Identifies the model. eve reports it on `model.started` and as `ctx.model.id`, and looks it up in the AI Gateway model catalog for the context window. For an ID outside the catalog, set `modelContextWindowTokens` in the selection.                                                                                                                                                                                                                                                                                |
| `auth`    | The credential strategy: `connect(...)`, `defineInteractiveAuthorization(...)`, or `{ getToken }`, as on a connection. `connect(...)` and `defineInteractiveAuthorization(...)` resolve the credential of the person who sent the turn's message, so in a shared thread each person's turns run on their own credential. As on a connection, `{ getToken }` resolves the app's credential unless it sets `principalType: "user"`. To vary it per caller, return a different `defineModel` value from `defineDynamic`. |
| `authKey` | Keys the credential for the sign-in, the token cache, and the rule against asking twice in a turn. Required when `auth` has no Vercel Connect connector. Definitions with one key share one sign-in and one token.                                                                                                                                                                                                                                                                                                    |
| `create`  | Builds the provider model from the credential. It is synchronous; I/O belongs in `auth.getToken`.                                                                                                                                                                                                                                                                                                                                                                                                                     |

A `defineModel` value goes wherever a session's turn model goes: `defineAgent({ model })`, a dynamic model's result, and `auto()` and `agent({ models })` options. `compaction.model` and `auto()`'s decision model take a model ID or instance, because their calls can't hold the turn for a sign-in. A dynamic subagent's config takes a model ID, because eve saves it with the session.

When the caller has no credential, eve opens the same sign-in as a connection, with the turn as its subject, and continues the turn after the callback under the same `turnId`. The sign-in's name is `eve__model__` followed by `authKey`, or by the cleaned connector, so `connect("vercel/myagent")` signs in as `eve__model__vercel_myagent`. The card shows `auth.displayName`, then the challenge's `displayName`.

- A message during the sign-in withdraws it, and the step runs again with the message in the turn.
- When the provider answers a model call with `401`, eve drops the token, calls `auth.evict`, resolves the credential again, and retries the call once. After a second `401`, eve opens a new sign-in when `auth` has one, and fails the turn otherwise. When the provider rejects the credential right after that sign-in, the turn fails.
- A turn without a credential fails with `MODEL_AUTHORIZATION_FAILED`, and its `message` says why: the person declined, a message withdrew the sign-in, a scheduled turn can't ask, the session has no signed-in user, or the provider rejected the credential right after the sign-in. The sign-in card settles with the connection reason, such as `access_denied`. The session stays open, and the next turn asks again.
- When `auth` throws another error, such as an unreachable credential service, the turn fails with `MODEL_CREDENTIAL_FAILED`. That includes a `completeAuthorization` that throws anything but `ConnectionAuthorizationFailedError`, so throw that error to report a refused sign-in. When `create` throws or returns no language model, the turn fails with `MODEL_CREATE_FAILED`. The session stays open after both. A provider that refuses the request with another `4xx`, such as a `403` for a provider outside the team's AI Gateway allowlist, fails the turn with `MODEL_CALL_FAILED` and the provider's message, and the session stays open, so one person without access never ends a shared session. Other provider errors keep `MODEL_CALL_FAILED` and end the turn or the session as they do for any model, so monitoring can tell the causes apart.
- A declined sign-in settles its card before the dynamic functions run, so a dynamic `model` can read it from `ctx.view` with `interactions` from `eve/events` and answer with another model.

In a turn, compaction's summary call reuses the turn's model and credential. Compaction between turns resolves the credential itself and never opens a sign-in; without one, the compaction fails. The token passes from `auth` to `create` and lives in the step's token cache; the session records the model's `id`.

eve calls `auth.getToken` before each model call. `connect(...)` serves the token from Vercel Connect's in-process cache, so a warm process makes no network request until the token nears expiry; a custom `getToken` should cache its token the same way.

[Reasoning Effort, Prompt Caching, Compaction, and Runtime Limits](./_parts/agent-config/runtime-limits-and-caching.md "eve:include")

[Workflow World, Checkpoint Batching, Retention, and Other Fields](./_parts/agent-config/workflow-and-retention.md "eve:include")

## What to read next

- [Default harness](./concepts/default-harness) for compaction and model context, and [Built-in tools](./concepts/built-in-tools) for the framework-provided tool set
- [TypeScript API Reference](./reference/typescript-api) for every `defineAgent` field and type
- [Subagents](./subagents) for the `description` requirement and child-agent config

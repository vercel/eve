---
title: "TypeScript API Reference"
description: "The define* helpers, the runtime ctx, and where each one is imported from."
related:
  - /docs/agent-config
  - /docs/tools
  - /docs/reference/agent-files
---

The `eve` package's public surface is the `define*` helpers you author with, the `ctx` they receive at runtime, and the import path for each. The package's export map defines the full contract; anything not reachable through an exported subpath is internal.

To move an existing application from an earlier release, follow [Upgrade to 1.0](../guides/upgrade).

Identity comes from the filesystem, not a field you set. A tool at `agent/tools/get_weather.ts` is `get_weather`, and a connection at `agent/connections/linear.ts` is `linear`, so no definition carries a `name` or `id`.

Most files import a helper and default-export the result:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({ model: "anthropic/claude-opus-5.5" });
```

```ts title="agent/tools/get_weather.ts"
import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Get the weather for a city.",
  inputSchema: z.object({ city: z.string() }),
  async execute({ city }, ctx) {
    return { city, condition: "Sunny" };
  },
});
```

## Integration dependencies

Install the packages for each integration entry you import. Most are optional peers of eve, so other entries don't need them. `@vercel/connect` isn't a peer of eve, so your package manager won't flag an unsupported version. Install the version in the table below; `eve init` and eve's connection and channel setup add a supported one for you.

| Entry                                                         | Required integration packages                         |
| ------------------------------------------------------------- | ----------------------------------------------------- |
| `eve/react`                                                   | `react` 19 (and its React typings in TypeScript apps) |
| `eve/vue`                                                     | `vue` 3.5 or later in v3                              |
| `eve/svelte`                                                  | `svelte` 5                                            |
| `eve/solid`                                                   | `solid-js` 2                                          |
| `eve/next`                                                    | `next` 16 and `react` 19                              |
| `eve/sveltekit`, `eve/tanstack`                               | `vite` 8.3.1 or later in v8                           |
| `eve/nuxt`                                                    | `@nuxt/kit` 4 and `@nuxt/schema` 4                    |
| Chat SDK, Linq, and Photon channels                           | `chat` 4.42 or later in v4                            |
| `eve/channels/linq`                                           | Also `@linqapp/sdk` 0.47.1 or later in v0.47          |
| `eve/sandbox/just-bash`, `eve/experimental/sandbox/just-bash` | `just-bash` 3.6 or later in v3                        |
| `@vercel/connect/eve` with eve connections                    | `@vercel/connect` 2.7.0 or later in v2                |

Connections with `experimental.events` require a static Connect auth provider with its events bridge.
SDK-backed handles use the SDK classes installed in your app, not copies bundled with eve.

The AI SDK is a required peer and has its own Zod peer requirement. To type the results of
`client.info()` and `client.health()`, import `AgentInfoResult`, its entry types (such as
`AgentInfoToolEntry`), and `HealthResult` from `eve/client`.

## The define\* helpers

| Helper                                                | Import from                                                             | Authored at                                                                            | Guide                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `defineAgent`                                         | `eve`                                                                   | `agent/agent.ts`                                                                       | [agent.ts](../agent-config)                            |
| `defineTool`                                          | `eve/tools`                                                             | `agent/tools/<name>.ts`                                                                | [Tools](../tools)                                      |
| `defineWorkflowTool`                                  | `eve/tools`                                                             | `agent/tools/<name>.ts`                                                                | [Workflow tools](../tools/workflows)                   |
| `defineDynamic`                                       | `eve`, `eve/tools`, `eve/skills`, `eve/instructions`, `eve/connections` | dynamic model or subagent `agent.ts`; `agent/{tools,skills,instructions,connections}/` | [Dynamic capabilities](../guides/dynamic-capabilities) |
| `defineMcpClientConnection`                           | `eve/connections`                                                       | `agent/connections/<name>.ts`                                                          | [MCP connections](../connections/mcp)                  |
| `defineOpenAPIConnection`                             | `eve/connections`                                                       | `agent/connections/<name>.ts`                                                          | [OpenAPI connections](../connections/openapi)          |
| `defineChannel`                                       | `eve/channels`                                                          | `agent/channels/<name>.ts`                                                             | [Custom channels](../channels/custom)                  |
| `eveChannel`, `slackChannel`, and the other platforms | `eve/channels/<platform>`                                               | `agent/channels/<platform>.ts`                                                         | [Channels](/docs/channels)                             |
| `defineSkill`                                         | `eve/skills`                                                            | `agent/skills/<name>.ts`                                                               | [Skills](../skills)                                    |
| `defineInstructions`                                  | `eve/instructions`                                                      | `agent/instructions.ts`                                                                | [Instructions](../instructions)                        |
| `defineMemory`, `defineMemoryProvider`                | `eve/memory`                                                            | `agent/memory.ts` or `agent/memory/<slot>.ts`                                          | [Memory](../memory)                                    |
| `defineHook`                                          | `eve/hooks`                                                             | `agent/hooks/<slug>.ts`                                                                | [Hooks](../guides/hooks)                               |
| `defineSchedule`                                      | `eve/schedules`                                                         | `agent/schedules/<name>.ts`                                                            | [Schedules](../schedules)                              |
| `defineState`                                         | `eve/context`                                                           | tools, hooks, lifecycle                                                                | [Session context](../guides/session-context)           |
| `defineSandbox`                                       | `eve/sandbox`                                                           | `agent/sandbox.ts` or `agent/sandbox/sandbox.ts`                                       | [Sandbox](../sandbox)                                  |
| `defineParentSandbox`                                 | `eve/sandbox`                                                           | `agent/subagents/<name>/sandbox.ts`                                                    | [Sandbox](../sandbox#share-a-parent-sandbox)           |
| `defineSandboxProvider`                               | `eve/sandbox/provider`                                                  | custom sandbox provider modules                                                        | [Custom providers](../sandbox/custom-providers)        |
| `defineInstrumentation`                               | `eve/instrumentation`                                                   | `agent/instrumentation/<name>.ts`                                                      | [Instrumentation](../observability/instrumentation)    |
| `otel`, `otelIntegration`                             | `eve/instrumentation/otel`                                              | `agent/instrumentation/<destination>.ts`                                               | [OpenTelemetry](../observability/otel)                 |
| `defineRemoteAgent`                                   | `eve`                                                                   | `agent/subagents/<id>/agent.ts`                                                        | [Remote agents](../guides/remote-agents)               |
| `defineEval`                                          | `eve/evals`                                                             | `evals/*.eval.ts`                                                                      | [Evals](/docs/evals)                                   |
| `defineEvalConfig`                                    | `eve/evals`                                                             | `evals/evals.config.ts`                                                                | [Evals](/docs/evals)                                   |
| `mockModel`                                           | `eve/evals`                                                             | Deterministic fixture agent models                                                     | [Evals](/docs/evals)                                   |
| `useEveAgent`                                         | `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`                       | frontend                                                                               | [Frontend](/docs/guides/frontend)                      |

Tool-wide helpers and types such as `defineTool`, `defineWorkflowTool`, `defineDynamic`, `disableTool`, and `ToolLabelDefinition` come from `eve/tools`. Built-in tool definitions use their own subpaths; see [Built-in tools](../concepts/built-in-tools):

- Reusable definitions such as `bash` and `glob` from `eve/tools/<name>`.
- `webSearch` from `eve/tools/web_search`, `agentRouter` from `eve/tools/agent_router`, `sleep` from `eve/tools/sleep`, and `noReply` from `eve/tools/no_reply`.
- Approval policies and types from `eve/tools/approval`.

`compilePortableBundle`, `BUNDLE_FORMAT_VERSION`, and `IncompatibleBundleFormatError` come from `eve/bundle`; see [Portable bundles](../guides/portable-bundles).

The route verbs `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`/`OPTIONS`/`WS` and `disableRoute` come from `eve/channels`, and the channel auth helpers `localDev`/`vercelOidc`/`placeholderAuth` from `eve/channels/auth`.

`eve` exports `AgentReasoningDefinition` for `defineAgent({ reasoning })`, `AgentLimitsDefinition` for `defineAgent({ limits })`, and `AgentWorkflowDefinition`, `AgentWorkflowRetentionDefinition`, `AgentWorkflowVmDefinition`, and `AgentWorkflowWorldDefinition` for `defineAgent({ experimental: { workflow } })`. `WebSearchToolInput`, `WebSearchProvider`, and `WebSearchExaOptions` are exported from `eve/tools/web_search`.

`webSearch({ provider })` selects `"exa"`, `"parallel"`, `"browserbase"`, `"tako"`, or `"native"` for AI Gateway search using Gateway credentials. `"native"` uses the model vendor's own search for OpenAI, Anthropic, and Gemini 3 and later models. Other Gateway models get no search unless you set `fallback` to `"exa"`, `"parallel"`, `"browserbase"`, or `"tako"`. Pass `exa` when `provider` or `fallback` is `"exa"` to configure Exa options. Direct provider models keep their native search implementation when supported. See [Built-in tools](../concepts/built-in-tools#web_search) for setup and provider behavior.

`defineInstructions` accepts `{ content: string, role?: "system" | "user" }`; omit `role` for `"system"`. Dynamic instructions use `defineDynamic(ctx => defineInstructions(...))` or return `null`.

Dynamic connections use `defineDynamic(ctx => value)`, returning one MCP or OpenAPI connection definition, a map, or `null`. Functions read the saved session context and can load conversation history with `ctx.messages()`. Set `instanceKey` to a stable, non-secret account or tenant identifier. eve rejects a pending sign-in callback when its resolved connection instance changes. See [Dynamic capabilities](../guides/dynamic-capabilities).

## Authored module lifecycle

eve evaluates TypeScript definition modules at build time to validate the agent, at most once per agent. The resolved definition decides whether the module also loads at runtime:

| When it loads       | Authored definitions                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compile only        | Static instructions and skills, prompt-form TypeScript schedules, static Gateway or default agent config, provider-managed web search, Workflow SDK configuration, fully shadowed channels, and a child sandbox that selects its parent's sandbox |
| Compile and runtime | Dynamic instructions, skills, tools, models, and subagents; executable tools; effective channels; connections; hooks; memory; handler schedules; direct-provider models; independent sandboxes; and remote subagents                              |
| Runtime only        | Instrumentation modules and extension mount initialization                                                                                                                                                                                        |

The deployed runtime doesn't import a compile-only module; for example, a static `instructions.ts` runs only at build time. A compile-and-runtime module runs at build time and again in each runtime process. Keep module top-level work deterministic, and put request- or session-specific work in runtime callbacks.

These load rules apply to definition modules, not their ordinary imports. A helper that a tool imports stays runtime code even if static instructions also import it.

### Asset imports

Authored modules may import relative non-code assets from anywhere inside their project package, including outside `agent/`:

```ts title="agent/tools/read_template.ts"
import icon from "../../assets/icon.png";
import template from "../../prompts/template.txt?raw";
import readme from "../../README.md" with { type: "text" };
import photo from "../../assets/photo.png" with { type: "bytes" };
```

`?raw` and `with { type: "text" }` embed any file as UTF-8 text, including code files such as `.json` and files without an extension, such as a `Dockerfile`. `with { type: "bytes" }` embeds the file as a `Uint8Array`. Other non-code asset imports produce a data URL with an inferred media type. Compilation, local development, and production builds use the same resolution behavior.

To type `text` and `bytes` imports with TypeScript 7.1 or later, declare them in a `.d.ts` file in your project:

```ts title="asset-imports.d.ts"
declare module "*" with { type: "text" } {
  const content: string;
  export default content;
}
declare module "*" with { type: "bytes" } {
  const content: Uint8Array;
  export default content;
}
```

A workspace package bundled from TypeScript source can import its own assets the same way. Each import may reach files inside the project package or the importing module's package. eve rejects imports that escape both, so package those files with the application or the workspace package.

[Runtime Context (ctx) and Subpath Imports](./_parts/typescript-api/context-and-imports.md "eve:include")

## Embedded agents (experimental)

Use `createAgent(definition, options?)` to run an agent inside your application. The definition accepts inline instructions and tools. For `agent/agent.ts`, keep using `defineAgent` from `eve` and define tools on disk.

```ts
import { createAgent } from "eve/experimental/agent";

const agent = createAgent({ model: "anthropic/claude-opus-5.5" });
try {
  const result = await agent.run("Summarize the benefits of composting.");
  console.log(result.status, result.reply);
} finally {
  await agent.close();
}
```

Use `agent.session(sessionId).send(message)` for conversations (`stream()` / `result()` on the delivery), or pass `(sessionId) => definition` to select an agent per session. Sessions default to in-memory; pass `{ storage: vercel() | kv() | indexedDb() }` from `eve/experimental/agent/storage` (import `createAgent` from `eve/experimental/agent/browser` in browsers; keep credentials server-side). Mount channel routes with `channels: { chat: channel }` and `createChannelHandler(agent, "chat")`.

## Stability policy

eve follows [semantic versioning](https://semver.org/). A stable API changes incompatibly only in a major release, and a deprecated stable API keeps working until the next major release. Minor releases add backward-compatible features, and patch releases fix bugs.

The `exports` field in eve's `package.json` lists every entry point. `eve/experimental/*` and `eve/internal/*` have no compatibility promise. Neither do `experimental` fields in stable definitions, such as `defineAgent({ experimental })`, connection `experimental.events`, channel `experimental.subscriptions`, and `JustBashSandbox.environment({ experimental })`. The CLI setup wizard is not a public authoring API.

Event union types name today's values. A release can add event types, outcomes, and request kinds under the [stream evolution rules](../concepts/sessions-runs-and-streaming#what-a-later-release-can-add) without a breaking change, so keep a default branch when you switch on them.

Values eve passes into code you implement can also gain members in a minor release. Examples are a sandbox provider's `onSessionEnd()` `reason`, the provider context's `kind`, and `SandboxNetworkRule` variants. Handle unknown values with a default branch instead of switching exhaustively. Context objects eve passes to your handlers, such as `ChannelEventContext`, can gain required members the same way, so a test fixture that builds one by hand may need to add them.

`eve/channels/chat-sdk`, `eve/channels/linq`, and `eve/channels/photon` expose types from the `chat` package (Chat SDK v4) as part of their contract. A future breaking `chat` major can require a matching eve major release.

[Direct Provider and ChatGPT Subscription Models](./_parts/typescript-api/provider-models.md "eve:include")

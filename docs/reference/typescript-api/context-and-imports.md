---
title: "Runtime Context and Entry Points"
description: "Reference for runtime ctx accessors and eve package subpath imports."
---

Runtime context (`ctx`) and package import paths from the [TypeScript API reference](/docs/reference/typescript-api).

## Runtime context (`ctx`)

`ctx` is passed to your tool `execute`, hook handlers, channel event handlers, and connection auth/header resolvers. It exists only while authored code runs, so reading it at module top level throws. See [Session context](/docs/guides/session-context) for the full model.

| Member                      | Use                                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ctx.session`               | Current session, turn, auth, and optional parent lineage (read-only)                                                                                                                                                                                   |
| `ctx.getSandbox()`          | Live sandbox handle; `stop()` releases compute and keeps the sandbox's files                                                                                                                                                                           |
| `ctx.getToken(provider)`    | Resolve a bearer token for an inline auth provider such as `connect("...")`                                                                                                                                                                            |
| `ctx.requireAuth(provider)` | Evict and re-authorize an inline provider, commonly after a downstream `401`                                                                                                                                                                           |
| `ctx.approval`              | Present only while a call runs after a person approved it: `responder` is who approved it and `responder.getToken(provider)` resolves their token. The call still runs as `ctx.session.auth.current`; see [Human-in-the-loop](/docs/human-in-the-loop) |

Tool definitions accept these options:

- `availableInSubagents: false` restricts the tool to top-level root sessions.
- `deferred: true` keeps the tool out of the model's tool list. The model finds it with `eve__search` and calls it with `eve__tool`; see [Tools](/docs/tools/options#keep-a-tool-out-of-the-tool-list).

`defineTool` definitions accept `endsTurn: true`, or a function that receives the `execute` output, to end the turn without a reply after a successful call; see [Tools](/docs/tools/options#end-the-turn-after-a-tool-call). `defineWorkflowTool` definitions accept the same option on an `execute` entry point, not on `task` or `serve`; see [Workflows as tools](/docs/tools/workflows#end-the-turn-after-the-call).

Authored workflow bodies also receive `ctx.agents`, a map that describes the agents the workflow can call. It stays the same across workflow replays. `ctx.agent(name)` returns an `AgentSession` whose `send(message, options?)` resolves to a response with `result()`. The `agent` entry is a copy of the root agent, and its description is empty when the root omits `description`. See [Workflows as tools](/docs/tools/workflows/tasks-and-delegation#delegate-work-ctxagent) for the workflow-only context.

Type the context in a `"use step"` helper as `WorkflowStepToolContext`, which excludes `agents`, `agent`, and `ask`. Its `getSandbox()` opens the sandbox of the session that called the tool (see [Use the session sandbox in a step](/docs/tools/workflows/advanced#use-the-session-sandbox-in-a-step)).

## Imports at a glance

| Import                                                                               | Holds                                                                                                                                |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `eve`                                                                                | `defineAgent`, `defineRemoteAgent`, `defineDynamic`, agent config types, `TokenUsage`                                                |
| `eve/tools`                                                                          | `defineTool`, `defineWorkflowTool`, `defineDynamic`, `disableTool`, tool types                                                       |
| `eve/tools/{bash,read_file,write_file,edit_file,web_fetch,glob,grep}`                | Individual reusable tool definitions                                                                                                 |
| `eve/tools/approval`                                                                 | Approval types and `auto`, `always`, `once`, `never`                                                                                 |
| `eve/tools/ask_question`                                                             | Opt-in `askQuestion` tool definition                                                                                                 |
| `eve/tools/web_search`                                                               | Provider-managed `webSearch` configuration                                                                                           |
| `eve/tools/workflow`                                                                 | Runtime-generated `workflow` tool factory                                                                                            |
| `eve/tools/sleep`                                                                    | Opt-in durable `sleep` tool                                                                                                          |
| `eve/tools/no_reply`                                                                 | Opt-in `noReply` tool definition                                                                                                     |
| [`eve/workflow`](/docs/tools/workflows#workflow-imports)                             | Durable `createHook`, `createWebhook`, `sleep`, `FatalError`, `RetryableError`, `getWorkflowMetadata`, `getStepMetadata`, hook types |
| [`eve/experimental/workflow`](/docs/tools/workflows#workflow-imports)                | Experimental `rateLimit`, `RateLimitOptions`, and `RateLimitMaxWaitError` for shared cross-run rate limits                           |
| [`eve/workflow/api`](/docs/tools/workflows#workflow-imports)                         | `start`, `getRun`, `resumeHook`, `WorkflowRun`, and `WorkflowRunStatus` for routes and steps                                         |
| `eve/connections`                                                                    | `defineMcpClientConnection`, `defineOpenAPIConnection`, `defineDynamic`                                                              |
| `eve/channels`                                                                       | `defineChannel`, `disableRoute`, route verbs, `isChannel`, channel metadata types                                                    |
| `eve/channels/eve`                                                                   | `eveChannel`, `MAX_MESSAGE_PARTS`                                                                                                    |
| `eve/channels/auth`                                                                  | `localDev`, `vercelOidc`, `placeholderAuth`                                                                                          |
| `eve/channels/{slack,discord,teams,telegram,twilio,github}`                          | platform channel factories                                                                                                           |
| `eve/hooks`                                                                          | `defineHook`                                                                                                                         |
| `eve/schedules`                                                                      | `defineSchedule`, `isScheduleAuth`, and [`defineDynamicSchedules`, `schedules`, and `byPrincipal`](/docs/dynamic-schedules)          |
| `eve/schedules/testing`                                                              | `inMemoryScheduleProvider` for testing dynamic schedules                                                                             |
| `eve/schedules/vercel`                                                               | `vercelScheduleProvider` for running dynamic schedules on Vercel                                                                     |
| `eve/skills`                                                                         | `defineSkill`, `defineDynamic`                                                                                                       |
| `eve/instructions`                                                                   | `defineInstructions`, `defineDynamic`                                                                                                |
| `eve/memory`                                                                         | `defineMemory`, `defineMemoryProvider`, provider and lifecycle types                                                                 |
| `eve/memory/scope`                                                                   | `byPrincipal` and memory scope helpers                                                                                               |
| `eve/memory/file`                                                                    | `fileMemory`, `inMemory`, and the conditional document backend contract                                                              |
| `eve/memory/file/vercel`                                                             | `vercelBlob` and Vercel Blob backend options                                                                                         |
| `eve/context`                                                                        | `defineState`, session and state types                                                                                               |
| `eve/sandbox`                                                                        | `defineSandbox`, `defineParentSandbox`, `DefaultSandbox`, and sandbox session and network policy types                               |
| [`eve/sandbox/provider`](/docs/sandbox/custom-providers)                             | `defineSandboxProvider`, provider errors, `SANDBOX_AGENT_ENV`, and connection and lifecycle types                                    |
| [`eve/sandbox/docker`](/docs/sandbox/docker)                                         | `DockerSandbox` and Docker environment and session types                                                                             |
| [`eve/sandbox/host`](/docs/sandbox/host)                                             | `HostSandbox` and host environment and runtime options                                                                               |
| [`eve/sandbox/vercel`](/docs/sandbox/vercel)                                         | `VercelSandbox` and Vercel environment, session, and mount types                                                                     |
| [`eve/sandbox/just-bash`](/docs/sandbox/just-bash)                                   | `JustBashSandbox` and just-bash environment types                                                                                    |
| `eve/instrumentation`                                                                | `defineInstrumentation`, `disableInstrumentation`, `InstrumentationEvent<K>`, lifecycle provider types                               |
| `eve/instrumentation/otel`                                                           | `otel`, `otelIntegration`, `localTraces`, `agentRuns`, OpenTelemetry policy, span processor, and exporter types                      |
| `eve/local-dev`                                                                      | `getLocalDevCapability`, `LocalDevCapability`                                                                                        |
| [`eve/models`](/docs/guides/decide)                                                  | `auto`, `defineModel`, `DefinedModel`, `ModelDefinition`, `EveLanguageModel`                                                         |
| `eve/models/openai`                                                                  | `openai`, `chatgpt`                                                                                                                  |
| `eve/models/anthropic`                                                               | `anthropic`                                                                                                                          |
| [`eve/ai`](/docs/guides/decide#decide-inside-a-tool)                                 | Standalone `decide`                                                                                                                  |
| `eve/evals`                                                                          | `defineEval`, `defineEvalConfig`, `mockModel`, eval types                                                                            |
| `eve/evals/expect`                                                                   | `includes`, `equals`, `matches`, `similarity`                                                                                        |
| `eve/evals/reporters`                                                                | `braintrustReporter`, `junitReporter`, `EvalReporter`                                                                                |
| `eve/evals/loaders`                                                                  | `loadJson`, `loadYaml`                                                                                                               |
| `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`                                    | `useEveAgent`                                                                                                                        |
| `eve/next`, `eve/nuxt`, `eve/sveltekit`, `eve/tanstack`                              | framework bundler plugins                                                                                                            |
| [`eve/client`](/docs/guides/client)                                                  | `Client`, `ClientSession`, `MAX_MESSAGE_PARTS`, health and agent-info schemas, `EveError`, typed errors                              |
| [`eve/sessions`](/docs/guides/client/messages#reusable-delivery-reads)               | `Delivery`, `DeliveryResult`, read options, `SessionReader`, `Session`, `EveError`, and `SessionNotActiveError`                      |
| [`eve/events`](/docs/concepts/session-views-and-selectors)                           | Event types, opaque `SessionView`, immutable observations, and query/fold functions                                                  |
| [`eve/server`](/docs/concepts/sessions-runs-and-streaming#read-a-session-in-process) | `sessions` (`attach`, `end`, `prewarm`), `SessionEndOptions`, `PrewarmSessionResult` for in-process session control                  |

Exported types ship from the entry point that owns them, such as `ToolDefinition` and `ToolContext` from `eve/tools`. Import event and view types from `eve/events`, `SessionContext` and `HistoryMessage` from `eve/context`, and assertion types and `ToolStub` from `eve/evals`. Frontend hook entries also export the types their hooks return.

Types for reading sent messages and sessions live in `eve/sessions`; client factories and transport-specific types stay in `eve/client`. `SessionInfo` from `eve/context` is callback metadata, not a reader or an operable session. `ChannelContext` from `eve/channels` holds the session's `id` and `auth`, plus an optional `continuation` routing token that `alias()` can extend.

`HistoryMessage`, `EveLanguageModel`, `TokenUsage`, and the sandbox session, process, result, and method-option types are eve-owned. So are the `SpanProcessor`, `SpanProcessorOrName`, and `SpanExporter` types from `eve/instrumentation/otel`, and the Linq and Photon credential and webhook-verifier types. Their declarations don't change with your app's AI SDK, OpenTelemetry, or channel-adapter versions. Named judge, mock-model, approval, and disabled-marker types are public for reusable helpers and declaration emission.

## Runtime context (`ctx`)

`ctx` is passed to your tool `execute`, hook handlers, channel event handlers, and connection auth/header resolvers. It exists only while authored code runs, so reading it at module top level throws. See [Session context](/docs/guides/session-context) for the full model.

| Member                             | Scope | Use                                                                                                                                                                     |
| ---------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.session`                      | All   | Current session (`id`, `auth`, `turn`, optional `parent`, `schedule`, `predecessor`), read-only                                                                         |
| `ctx.conversation`                 | All   | Channel, audience, and optional `space` (such as a Slack channel); absent on older persisted sessions                                                                   |
| `ctx.getSandbox(env?)`             | All   | Live sandbox handle (optionally typed to `env`); `stop()` releases compute and keeps files                                                                              |
| `ctx.abortSignal`                  | Tool  | Aborts when the active turn (or durable workflow run) is cancelled                                                                                                      |
| `ctx.callId`                       | Tool  | Current tool call ID, matching stream events and `ApprovalContext`                                                                                                      |
| `ctx.toolName`                     | Tool  | Final runtime name of the current tool, including any namespace prefix                                                                                                  |
| `ctx.messages`                     | Tool  | Read-only `HistoryMessage[]` sent to the model for the step that requested this call                                                                                    |
| `ctx.getToken(provider, opts?)`    | Tool  | Resolve a bearer token for an inline auth provider such as `connect("...")`                                                                                             |
| `ctx.requireAuth(provider, opts?)` | Tool  | Evict and re-authorize an inline provider, commonly after a downstream `401`                                                                                            |
| `ctx.to(channel, target)`          | Tool  | Start or continue a session on another channel; throws in delegated sessions                                                                                            |
| `ctx.channel`                      | Tool  | Calling session's channel (`kind`, `continuationToken`, and projected `metadata`)                                                                                       |
| `ctx.approval`                     | Tool  | Present after approval: `responder` and `responder.getToken(provider)`. Call still runs as `ctx.session.auth.current`; see [Human-in-the-loop](/docs/human-in-the-loop) |
| `ctx.emitData(kind, value, opts?)` | Tool  | Stream custom data onto the session stream (`{ id }` to reconcile, `{ scope: "session" }` for session scope)                                                            |

Tool definitions accept these options:

- `availableInSubagents: false` restricts the tool to top-level root sessions.
- `deferred: true` keeps the tool out of the model's tool list. The model finds it with `eve__search` and calls it with `eve__tool`; see [Tools](/docs/tools#keep-a-tool-out-of-the-tool-list).

`defineTool` definitions accept `endsTurn: true`, or a function that receives the `execute` output, to end the turn without a reply after a successful call; see [Tools](/docs/tools#end-the-turn-after-a-tool-call). `defineWorkflowTool` definitions accept the same option on an `execute` entry point, not on `task` or `serve`; see [Workflows as tools](/docs/tools/workflows#end-the-turn-after-the-call).

Authored workflow bodies also receive `ctx.agents`, a map that describes the agents the workflow can call. It stays the same across workflow replays. `ctx.agent(name)` returns an `AgentSession` whose `send(message, options?)` resolves to a response with `result()`. The `agent` entry is a copy of the root agent, and its description is empty when the root omits `description`. See [Workflows as tools](/docs/tools/workflows#delegate-work-ctxagent) for the workflow-only context.

Type the context in a `"use step"` helper as `WorkflowStepToolContext`, which excludes `agents`, `agent`, and `ask`. Its `getSandbox()` opens the sandbox of the session that called the tool (see [Use the session sandbox in a step](/docs/tools/workflows#use-the-session-sandbox-in-a-step)).

## Imports at a glance

| Import                                                                               | Holds                                                                                                                                |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `eve`                                                                                | `defineAgent`, `defineRemoteAgent`, `defineDynamic`, config types (`AgentLimitsDefinition`, `SessionUsageLimit`), `TokenUsage`       |
| [`eve/agents/auth`](/docs/guides/remote-agents)                                      | Outbound remote-agent auth: `bearer`, `httpBasic`, `vercelOidc`, `OutboundAuthFn`, `VercelOidcOptions`                               |
| [`eve/bundle`](/docs/guides/portable-bundles)                                        | `compilePortableBundle`, `BUNDLE_FORMAT_VERSION`, `IncompatibleBundleFormatError`, `PortableBundle`                                  |
| [`eve/extension`](/docs/extensions)                                                  | `defineExtension`, `ExtensionHandle`, `MountedExtension`, `NoConfigExtensionHandle`, `StandardSchemaV1`                              |
| `eve/tools`                                                                          | `defineTool`, `defineWorkflowTool`, `defineDynamic`, `disableTool`, `toolOutput`, `offloadContent`, `toolResultFrom`, types          |
| `eve/tools/{bash,read_file,write_file,edit_file,glob,grep}`                          | Individual reusable filesystem and shell tool definitions                                                                            |
| `eve/tools/web_fetch`                                                                | `webFetch`, `createWebFetch`, `seenUrls`, Exa/custom-provider options, URL policy types (`WebFetchUrlPolicy`)                        |
| `eve/tools/web_search`                                                               | Provider-managed `webSearch` (`WebSearchToolInput`, `WebSearchProvider`, `WebSearchFallbackProvider`)                                |
| `eve/tools/agent`                                                                    | Root delegation tool `agent` (default export and `agent({ models })`) and model selection types                                      |
| `eve/tools/agent_router`                                                             | Opt-in `agentRouter` tool factory, `AgentRouterInput`, `AgentRouterTool`                                                             |
| `eve/tools/approval`                                                                 | Approval types and `auto`, `always`, `once`, `never`, `steered`                                                                      |
| `eve/tools/ask_question`                                                             | Opt-in `askQuestion` tool definition                                                                                                 |
| `eve/tools/workflow`                                                                 | Runtime-generated `workflow` tool factory                                                                                            |
| `eve/tools/sleep`                                                                    | Opt-in durable `sleep` tool                                                                                                          |
| `eve/tools/no_reply`                                                                 | Opt-in `noReply` tool definition                                                                                                     |
| [`eve/workflow`](/docs/tools/workflows#workflow-imports)                             | Durable `createHook`, `createWebhook`, `sleep`, `FatalError`, `RetryableError`, `getWorkflowMetadata`, `getStepMetadata`, hook types |
| [`eve/workflow/api`](/docs/tools/workflows#workflow-imports)                         | `start`, `getRun`, `resumeHook`, `WorkflowRun`, `WorkflowRunStatus` for routes and steps                                             |
| `eve/workflow-modules`                                                               | Legacy empty type-only entry kept for 1.x `tsconfig` compatibility; prefer `eve/workflow` and `eve/workflow/api`                     |
| `eve/connections`                                                                    | `defineMcpClientConnection`, `defineOpenAPIConnection`, `defineDynamic`, `defineInteractiveAuthorization`, auth errors               |
| `eve/hooks`                                                                          | `defineHook` and hook event/context types                                                                                            |
| `eve/schedules`                                                                      | `defineSchedule`, `isScheduleAuth`, and [`defineDynamicSchedules`, `schedules`, `byPrincipal`](/docs/dynamic-schedules)              |
| `eve/schedules/testing`                                                              | `inMemoryScheduleProvider` for testing dynamic schedules                                                                             |
| `eve/schedules/vercel`                                                               | `vercelScheduleProvider` for running dynamic schedules on Vercel                                                                     |
| `eve/skills`                                                                         | `defineSkill`, `defineDynamic`                                                                                                       |
| `eve/instructions`                                                                   | `defineInstructions`, `defineDynamic`                                                                                                |
| `eve/memory`                                                                         | `defineMemory`, `defineMemoryProvider`, provider and lifecycle types                                                                 |
| `eve/memory/scope`                                                                   | `byPrincipal` memory scope helper                                                                                                    |
| `eve/memory/file`                                                                    | `fileMemory`, `inMemory`, `MemoryDocumentConflictError`, document backend types                                                      |
| `eve/memory/file/vercel`                                                             | `vercelBlob` and `VercelBlobBackendOptions`                                                                                          |
| `eve/context`                                                                        | `defineState`, `getCurrentAuth`, `SessionContext`, `SessionInfo`, `ConversationContext`, `HistoryMessage`                            |
| `eve/sandbox`                                                                        | `defineSandbox`, `defineParentSandbox`, `DefaultSandbox`, sandbox session and network policy types                                   |
| [`eve/sandbox/provider`](/docs/sandbox/custom-providers)                             | `defineSandboxProvider`, provider errors, `SANDBOX_AGENT_ENV`, connection and lifecycle types                                        |
| [`eve/sandbox/docker`](/docs/sandbox/docker)                                         | `DockerSandbox`, `DEFAULT_EVE_GIT_SANDBOX_IMAGE`, Docker environment and session types                                               |
| [`eve/sandbox/host`](/docs/sandbox/host)                                             | `HostSandbox`, host environment and runtime options                                                                                  |
| [`eve/sandbox/vercel`](/docs/sandbox/vercel)                                         | `VercelSandbox`, `VERCEL_EVE_GIT_SANDBOX_IMAGE`, Vercel environment, session, and mount types                                        |
| [`eve/sandbox/just-bash`](/docs/sandbox/just-bash)                                   | `JustBashSandbox` and `JustBashEnvironmentOptions`                                                                                   |
| `eve/instrumentation`                                                                | `defineInstrumentation`, `disableInstrumentation`, `InstrumentationEvent<K>`, lifecycle provider types                               |
| `eve/instrumentation/otel`                                                           | `otel`, `otelIntegration`, `localTraces`, `agentRuns`, OpenTelemetry policy, span processor, and exporter types                      |
| `eve/local-dev`                                                                      | `getLocalDevCapability`, `LocalDevCapability`                                                                                        |
| [`eve/models`](/docs/guides/decide)                                                  | `auto`, `defineModel`, `defineDynamic`, `DefinedModel`, `ModelDefinition`, `EveLanguageModel`                                        |
| `eve/models/openai`                                                                  | `openai`, `chatgpt`                                                                                                                  |
| `eve/models/anthropic`                                                               | `anthropic`                                                                                                                          |
| [`eve/ai`](/docs/guides/decide#decide-inside-a-tool)                                 | Standalone `decide`                                                                                                                  |
| `eve/evals`                                                                          | `defineEval`, `defineEvalConfig`, `mockModel`, eval types                                                                            |
| `eve/evals/expect`                                                                   | `includes`, `equals`, `matches`, `satisfies`, `similarity`                                                                           |
| `eve/evals/reporters`                                                                | `consoleReporter`, `braintrustReporter`, `datadogReporter`, `junitReporter`, `EvalReporter`                                          |
| `eve/evals/loaders`                                                                  | `loadJson`, `loadYaml`                                                                                                               |
| `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`                                    | `useEveAgent`, `signInEnding`, and hook return/message types                                                                         |
| `eve/next`, `eve/nuxt`, `eve/sveltekit`, `eve/tanstack`                              | Framework bundler plugins                                                                                                            |
| [`eve/vite`](/docs/guides/frontend/vite)                                             | `eveVite`, `EveVitePluginOptions` for Vite apps                                                                                      |
| [`eve/vercel`](/docs/guides/deployment/vercel)                                       | `withEve`, `WithEveOptions`, and Vercel service/route config types for `vercel.ts`                                                   |
| [`eve/client`](/docs/guides/client)                                                  | `Client`, `ClientSession`, `SessionStore`, `conversationOf`, `transcriptOf`, `MAX_MESSAGE_PARTS`, info types, `EveError`             |
| `eve/client/errors`                                                                  | `ClientError`, `ClientSessionStrandedError`, `SessionNotActiveError`, `TurnFailedError`, `SessionFailedError`, `EveError`            |
| [`eve/sessions`](/docs/guides/client/messages#reusable-delivery-reads)               | `Delivery`, `DeliveryResult`, `SessionReader`, `Session`, `ActiveTurnSnapshot`, `EveError`, `SessionNotActiveError`, read options    |
| [`eve/events`](/docs/concepts/session-views-and-selectors)                           | Event types, opaque `SessionView`, observations, `createStreamChecker`, query/fold functions                                         |
| [`eve/server`](/docs/concepts/sessions-runs-and-streaming#read-a-session-in-process) | `sessions` (`attach`, `end`, `prewarm`, `emitData`), `SessionEndOptions`, `SessionEmitDataOptions`, `ActiveTurnSnapshot` types       |

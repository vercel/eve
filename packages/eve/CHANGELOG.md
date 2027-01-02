# eve

## 1.34.2

Released 2027-01-02 · [Compare with 1.34.1](https://github.com/vercel/eve/compare/eve%401.34.1...eve%401.34.2)

### Bug Fixes

- Code Mode programs get the tool's own result when a call such as `bash` is promoted to a background task (`status: "running"`) or settles after the program yields to a new message, instead of failing with `InvalidToolOutput` on the model-facing text. ([#8473](https://github.com/vercel/eve/pull/8473))
- Keep the extension namespace on connections returned by a mapped `defineDynamic()` connection mounted through an inline extension, so their tools are named `<namespace>__<connection>__<tool>`. ([#8463](https://github.com/vercel/eve/pull/8463))
- Fix `"use step"` helpers called from a `serve` workflow tool under `eve dev` and in-process evals, so `ctx.getSandbox()`, `ctx.getToken()`, and `ctx.to()` work for each call the task receives, as they do after `eve build`.
  Thanks @tejaskash for the report and plan in [#8491](https://github.com/vercel/eve/issues/8491). ([#8492](https://github.com/vercel/eve/pull/8492))
- Settle a turn as cancelled when the cancel lands while its dynamic definitions load in a fresh process, instead of failing the step on every retry and ending the session. ([#8447](https://github.com/vercel/eve/pull/8447))

## 1.34.1

Released 2027-01-01 · [Compare with 1.34.0](https://github.com/vercel/eve/compare/eve%401.34.0...eve%401.34.1)

### Bug Fixes

- Continue scanning `git` subcommand flags past `--` in authenticated GitHub shell validation. ([#8485](https://github.com/vercel/eve/pull/8485))
- Require an absolute local `ComSpec` or `%SystemRoot%\System32\cmd.exe` path when refreshing Vercel CLI credentials on Windows. ([#8484](https://github.com/vercel/eve/pull/8484))

## 1.34.0

Released 2027-01-01 · [Compare with 1.33.0](https://github.com/vercel/eve/compare/eve%401.33.0...eve%401.34.0)

### Bug Fixes

- Tighten request path normalization, route handling, and outbound destination validation across framework adapters, connections, channels, and remote agent sessions. ([#8482](https://github.com/vercel/eve/pull/8482))
- Tighten compiled artifact loading, durable context key serialization, sandbox session state validation, sign-in callback matching, and local CLI environment and binary resolution. ([#8482](https://github.com/vercel/eve/pull/8482))
- Apply configured span attribute redactors in the logging telemetry sink, restrict local trace directory permissions, and tighten GitHub shell command validation in the built-in git extension. ([#8482](https://github.com/vercel/eve/pull/8482))

## 1.33.0

Released 2027-01-01 · [Compare with 1.32.0](https://github.com/vercel/eve/compare/eve%401.32.0...eve%401.33.0)

### Features

- Use `scheduleToolCalls` in `defineHarness()` to serialize tool calls that share a resource or defer calls until the model stream ends, without changing tool approval policies. ([#8351](https://github.com/vercel/eve/pull/8351))
- Include the eve coding agent skill in the npm package so pnpm can link it after you approve it. ([#8443](https://github.com/vercel/eve/pull/8443))
- Export `createSlackThreadFacade` from `eve/channels/slack` so external integrations can compose Slack thread delivery, Block Kit interactions, file uploads, edits, deletes, reactions, assistant status updates, and inbound action parsing through one thread-scoped facade. ([#8356](https://github.com/vercel/eve/pull/8356))
- Allow channel subscription `onEvent` callbacks to return `{ message, metadata }` to attach structured JSON metadata to queued subscription deliveries and turns. ([#8445](https://github.com/vercel/eve/pull/8445))
- Overlap independent Board wake reads and typing updates with turn dispatch and emit distinct OpenTelemetry spans for Board pre-send stages versus session enqueue. ([#8412](https://github.com/vercel/eve/pull/8412))

### Bug Fixes

- Allow local subagents to `web_fetch` URLs that reached the parent session from trusted human input or trusted tool results while continuing to block model-invented delegation URLs and keeping remote subagents fail-closed. ([#8471](https://github.com/vercel/eve/pull/8471))
- Mark delegated subagent messages with `eve.origin: "delegated"` so `web_fetch` `seenUrls` treats model-authored delegation prompts as untrusted text across local and remote subagents, and skip structured tool result URLs on records carrying a non-empty `error` field. ([#8470](https://github.com/vercel/eve/pull/8470))
- Read `agent/sandbox/` (including its `Dockerfile`) when `eve dev` and `eve eval` prepare an inline sandbox, instead of `<cwd>/sandbox`, so `DockerSandbox.dockerfile()` builds the authored image in development as it does after `eve build`. ([#8449](https://github.com/vercel/eve/pull/8449))
- Align answer admission and turn principal handling across durable session runtimes so unknown interaction answers are dropped, stale-only answers do not clear steering attribution, unauthenticated steps always preserve explicit null auth context, and session auth summaries preserve explicit null initiators and turn metadata. ([#8301](https://github.com/vercel/eve/pull/8301))
- Externalize CommonJS dependencies, native `.node` addons, and `build.externalDependencies` from `agent.ts` during compile-time agent manifest bundling so packages with optional native bindings (such as `mongodb`) load without bundler errors. ([#8444](https://github.com/vercel/eve/pull/8444))
- Apply session-scoped host telemetry settings, including error content redaction, when logging without an explicit context argument. ([#8292](https://github.com/vercel/eve/pull/8292))
- Fix a request-shaping bug where re-announcing context after mid-turn compaction on turns with file or image attachments could split a trailing assistant tool call from its tool result and fail with a missing tool result error. ([#8411](https://github.com/vercel/eve/pull/8411))
- Preserve session context detection and steered-response approval tracking across bundled or duplicated copies of `eve`. ([#8292](https://github.com/vercel/eve/pull/8292))
- Enforce forwarded trace content ceilings, persisted session trace decisions, and active trace suppression on direct tool invocations. ([#8292](https://github.com/vercel/eve/pull/8292))
- Honor `label: false` (hidden) and custom `label` functions on tool-call events scheduled by a harness `next` hook. ([#8292](https://github.com/vercel/eve/pull/8292))
- Resolve in-process subscription actions, event emission, and session cleanup consistently from the same active subscription registry. ([#8292](https://github.com/vercel/eve/pull/8292))
- Skip wrapping lazily resolved provider-handled tools with agent-level approval policies, matching eager tool registration. ([#8292](https://github.com/vercel/eve/pull/8292))
- Evaluate agent-level approval request and response policies once for subscription tools instead of running them twice in server-assembled agents. ([#8307](https://github.com/vercel/eve/pull/8307))
- Repair saved sessions whose local tool results landed after a user boundary or inline inside an assistant message so follow-up turns no longer fail repeatedly before reaching the model provider. ([#8408](https://github.com/vercel/eve/pull/8408))
- Record auxiliary token usage reliably when `recordUsage` runs inside child execution contexts or across bundled copies of `eve`. ([#8292](https://github.com/vercel/eve/pull/8292))
- Fix Gemini rejecting tools that accept recursive JSON records, including when using AI Gateway. ([#8414](https://github.com/vercel/eve/pull/8414))
- Guide users through organization single sign-on and a fresh GitHub sign-in when GitHub confirms that SAML blocks repository access. ([#8437](https://github.com/vercel/eve/pull/8437))

## 1.32.0

Released 2026-12-30 · [Compare with 1.31.0](https://github.com/vercel/eve/compare/eve%401.31.0...eve%401.32.0)

### Features

- Support `defineDynamic()` tools with session-scoped `ctx.memo()` in `createAgent()` from `eve/experimental/agent/browser`. ([#8346](https://github.com/vercel/eve/pull/8346))
- Flush pending session events in a single batch on storage adapters that implement the optional `SessionStorage.casMany()` method. ([#8344](https://github.com/vercel/eve/pull/8344))
- Reduce storage reads for new turns with caller-supplied delivery IDs in long sessions while preserving the original results for retries. ([#8343](https://github.com/vercel/eve/pull/8343))
- Reduce storage reads and repeated work when sessions reload long conversation histories. ([#8342](https://github.com/vercel/eve/pull/8342))
- Lazily construct `Intl.Segmenter` in `text-boundaries` on first helper call instead of at module load time. ([#8341](https://github.com/vercel/eve/pull/8341))

### Bug Fixes

- Bound cumulative JSON Schema regex compilation across a schema so schemas with many repeated-group patterns fail closed with a complexity-budget error instead of exhausting memory. ([#8429](https://github.com/vercel/eve/pull/8429))
- Allow new channel event subscriptions and resubscriptions on active pre-1.28 sessions after upgrading workspace and custom-prefix deployments onto `eve` 1.28+.
  When a pre-1.28 session whose persisted bundle source lacks an `agentId` resumes on an upgraded hosted build, the runtime now hydrates the deployment's derived hosted agent ID (and legacy agent names for `ctx.to()` fallback) so newly created subscriptions scope to the same keys incoming channel events emit to. This hydration can be removed alongside `pre-1-28-hosted-agent/` once all pre-1.28 Workflow sessions have ended or expired. ([#8431](https://github.com/vercel/eve/pull/8431))
- Upgrade Nitro to 3.0.26123000 so Vercel builds serve triggered queue functions privately without emitting public routes for them in `config.json`, and pick up upstream route-rule matching, task runner, and Vite watch fixes. ([#8434](https://github.com/vercel/eve/pull/8434))

## 1.31.0

Released 2026-12-30 · [Compare with 1.30.0](https://github.com/vercel/eve/compare/eve%401.30.0...eve%401.31.0)

### Features

- Support `agent({ models })` inside `defineDynamic()` and unify `agent()`, `agent({ models })`, and `agentRouter()` as resumable delegation tools across static exports, dynamic definitions, embedded `createAgent()` runtimes, and Workflow deployments.
  Compatibility shims for in-flight Workflow runs started on earlier releases of `agent({ models })` and `agentRouter()` remain active during rolling upgrades and can be removed one release after this change ships. ([#8290](https://github.com/vercel/eve/pull/8290))
- Add `renderInteractionControls` and `SlackInteractionCard.route` to `eve/channels/slack` so custom `interactionCard` layouts can embed and customize eve's approval, select, and freeform controls without traversing the default card blocks.
  Thanks @spesnova (#8377). ([#8380](https://github.com/vercel/eve/pull/8380))
- Mark failed or cancelled multi-turn delegated tasks as ended instead of leaving them stuck in a running state. ([#8290](https://github.com/vercel/eve/pull/8290))

### Bug Fixes

- Return a dedicated error when `eve__search` queries start with a reserved `eve__` built-in tool name, noting that `eve__*` names are not searchable catalog entries and pointing to direct calls or plain-word searches for any remaining terms. ([#8422](https://github.com/vercel/eve/pull/8422))
- Defer `useEveAgent()` session attachment and resume out of synchronous Vue setup so scope disposal, `newSession()`, and `replaceSession()` cancel pending mount resumes without opening a stream. ([#8297](https://github.com/vercel/eve/pull/8297))
- Hydrate `contextWindowTokens` and `maxOutputTokens` from compiled model metadata for harness `model` overrides, `call`-stage fallback models, direct compaction model overrides, and `defineModel()` selections. ([#8396](https://github.com/vercel/eve/pull/8396))
- Exclude all wire provider metadata from prompt token estimates so provider-specific annotations and future opaque payloads cannot inflate estimates or trigger premature compaction. ([#8398](https://github.com/vercel/eve/pull/8398))
- Keep active pre-1.28 sessions, invocation runs, and channel continuations reachable when upgrading workspace and custom-prefix deployments onto `eve` 1.28+ instead of terminating in-flight chats.
  New sessions continue to use per-agent scoped identities and hooks, while hosted builds fall back to matching pre-1.28 unstamped sessions and unscoped continuation hooks verified against each session's recorded runtime agent identity so multi-agent deployments remain isolated. Experimental pre-1.28 channel event subscriptions remain scoped per agent. This compatibility shim can be removed once all pre-1.28 Workflow sessions have ended or expired. ([#8425](https://github.com/vercel/eve/pull/8425))

## 1.30.0

Released 2026-12-28 · [Compare with 1.29.0](https://github.com/vercel/eve/compare/eve%401.29.0...eve%401.30.0)

### Features

- Switch experimental harness context snapshots (`getHistory`, `getTasks`, `getModel`, `getTools`, `getNamespaces`, `getToolDirectory`, `getInstructions`, `getPromptMessages`, and `getEstimatedInputTokens`) to lazy async getters, narrow `HarnessTurnContext` and `HarnessRequestContext` to their minimal inputs, and evaluate model selection, tools, instructions, announcements, and turn context concurrently from step start. ([#8332](https://github.com/vercel/eve/pull/8332))
- Reduce per-step CPU overhead for agents with many dynamic tools and instructions by batching dynamic slot state updates, reusing per-step frame and digest caches, and eliminating quadratic collection copying. ([#8378](https://github.com/vercel/eve/pull/8378))
- Reduce turn and tool-discovery latency by running catalog search sources, inbound history and message attachment staging, and denied-approval output projection concurrently, and by coalescing background tool detachment into a single session commit. ([#8333](https://github.com/vercel/eve/pull/8333))
- Eliminate redundant harness tool, instruction, and request preparation passes per model step, overlap model credential resolution with step evaluation, unify intra-stage concurrency with step-level abort propagation, and cache per-message codec conversions. ([#8331](https://github.com/vercel/eve/pull/8331))
- Reduce cold session restore, hook installation, and post-commit observer latency by running independent definition restores, install hooks, and read-only event observers concurrently. ([#8334](https://github.com/vercel/eve/pull/8334))

## 1.29.0

Released 2026-12-27 · [Compare with 1.28.0](https://github.com/vercel/eve/compare/eve%401.28.0...eve%401.29.0)

### Features

- Include `scheduleOccurrenceId` on instrumentation `turn.settled` events for root turns started by a dynamic schedule firing, so instrumentation providers can match turn completion to the schedule occurrence. ([#8361](https://github.com/vercel/eve/pull/8361))

### Bug Fixes

- Preserve the original `provider/model` ID without a duplicate `gateway/` prefix on compaction model events and telemetry when using resolved AI Gateway models. ([#8340](https://github.com/vercel/eve/pull/8340))
- Fix `eve__search` rejecting queries written only in non-Latin scripts (Korean, Japanese, Cyrillic, ...); words in those scripts now count for queries and tool descriptions. ([#8330](https://github.com/vercel/eve/pull/8330))

## 1.28.0

Released 2026-12-25 · [Compare with 1.27.0](https://github.com/vercel/eve/compare/eve%401.27.0...eve%401.28.0)

### Features

- Add `allowEmptyStop` to `HarnessModelOptions` and `HarnessRequest` so root sessions can opt into empty-`stop` recovery retries through `defineHarness({ request })` or `defineHarness({ call })`.
  Thanks @zackleman for reporting and proposing this in #5914. ([#8288](https://github.com/vercel/eve/pull/8288))
- Add a `sessionKey` resolver option to `telegramChannel()`, `slackChannel()`, and `teamsChannel()`, add a `continuationToken` override to `chatSdkChannel()`, carry resolved continuation tokens on HITL cards within Slack's 255-character `action_id` budget, and pass Slack's receiving `appId` into `botToken` resolution, channel state, and internal cache and deduplication keys.
  Thanks @ishaan812 (#671) and @mmahalwy (#4658). ([#8259](https://github.com/vercel/eve/pull/8259))
- Export `otel()` and its `OtelDeclaration` and `OtelOptions` types from `eve/instrumentation` so agents can declare process-wide OpenTelemetry settings without loading `@vercel/otel`. ([#8269](https://github.com/vercel/eve/pull/8269))
- Extract OpenRouter USD cost alongside AI Gateway cost for model calls and preserve optional `marketCostUsd` next to `costUsd` in durable usage records for BYOK calls. ([#8270](https://github.com/vercel/eve/pull/8270))
- MCP connections can now discover SEP-2640 skills with `skills: true` and load their instructions and related text files on demand with `eve__skill`. ([#8254](https://github.com/vercel/eve/pull/8254))
- Add proxy `response` rules to `SandboxNetworkRule` and export `SandboxNetworkResponse` from `eve/sandbox` so firewall network policies can answer matched or unclaimed requests on an allowed domain directly from the proxy without contacting the destination. ([#8229](https://github.com/vercel/eve/pull/8229))
- Upgrade vendored runtime dependencies (`@vercel/sandbox` 5.4.1, `@vercel/connect` 3.0.8, `@vercel/oidc` 6.0.8, `@vercel/queue` 0.12.1, `@modelcontextprotocol/server` 2.6.0, `chat` 4.49.0, and `ai` 7.1.20) to shrink duplicate runtime bundles, adopt native `McpServer.registerResource()` registration (including the `skill://{+path}` resource template) and structured MCP SDK logging, support named Vercel Drive snapshot mounts (`VercelSandboxMount`), add `CardText` `color` support, and align `@eve/self-improvement` and `@eve/video` with the updated SDKs. ([#8322](https://github.com/vercel/eve/pull/8322))
- MCP connections reuse unexpired skill manifests for the same caller and credentials, so loading a discovered skill or its references needs fewer requests.
  File contents still come from the server on each read. ([#8256](https://github.com/vercel/eve/pull/8256))
- Lower default model stream timeouts to 4 minutes for the first chunk and 6 minutes between chunks, and cap `ModelStreamStalledError` retries at 2 attempts so stalled streams settle within an 800-second serverless function budget.
  Thanks @xiaok, @zackleman, and @Syed-Ahmed02 for the reports and analysis in #5896. ([#8288](https://github.com/vercel/eve/pull/8288))
- Use a shallow session-view copy during channel batch dispatch so unchanged rows keep their object identity and hit the snapshot cache.
  Thanks @ahmedessouaied for benchmarking and proposing this in #8125. ([#8288](https://github.com/vercel/eve/pull/8288))
- Keep sessions open when a model call fails (including provider authentication, billing, or 4xx errors), failing only the turn so subsequent turns can recover once credentials or the provider recover.
  Thanks @ycarmel and @zackleman for reporting this in #2320. ([#8288](https://github.com/vercel/eve/pull/8288))
- Run memory recall concurrently with dynamic instructions once tools are ready, removing the per-turn latency regression where recall waited for instructions to finish. ([#8323](https://github.com/vercel/eve/pull/8323))
- Upgrade the production server host to Nitro 3.0.26122300 (with H3 2.1 and srvx 1.0.11) and Rolldown 1.6.0 for faster request handling, lower build memory usage, native WebSocket upgrade rejection on non-WebSocket routes, and graceful scheduled-task shutdown.
  Plain HTTP requests to WebSocket-only channel routes now return `404` in production, matching `eve dev`. ([#8311](https://github.com/vercel/eve/pull/8311))

### Bug Fixes

- Keep an announcement before the turn's recalled memory in the request that brings it, matching the stored history, so later requests keep the same prompt prefix. ([#8284](https://github.com/vercel/eve/pull/8284))
- Set `ctx.approval.responder` for approved tool calls whose `approval` has no `response` policy.
  Previously only tools with an `approval.response` policy could see who approved the call. ([#8317](https://github.com/vercel/eve/pull/8317))
- Retry Chat SDK initialization on the next `chatSdkChannel` webhook after an adapter's `initialize()` fails, instead of rejecting every later webhook with the cached failure. ([#8247](https://github.com/vercel/eve/pull/8247))
- Restore the mount-namespaced name (for example `alpha__agent`) on extension subagents, so hooks see it again in `ctx.agent.name`. ([#8283](https://github.com/vercel/eve/pull/8283))
- Isolate channel continuation sessions and event subscriptions per agent in workspace and custom-prefix deployments so agents sharing a Workflow store do not collide on the same conversation or event binding.
  Default-route standalone single-agent deployments (`/` or `/eve`, including single-agent `withEve({})`) are unchanged. For workspace members and any deployment configured with a custom `publicRoutePrefix` (such as `/agent`) upgrading onto this release, the runtime agent ID becomes `route:<prefix>` or `workspace:<name>`; because session access fails closed on agent identity to prevent cross-agent legacy session access, existing unstamped sessions, continuations, and event subscriptions from before the upgrade will not be reachable under the newly scoped identity.
  Thanks @mrud (#6032) and @utsav-somnia (#7432). ([#8258](https://github.com/vercel/eve/pull/8258))
- Fix premature context compaction for static models by hydrating model context windows from compiled model metadata, excluding opaque provider thought signatures from token estimates, and raising the unknown-window compaction fallback threshold from 100k to 200k tokens. ([#8337](https://github.com/vercel/eve/pull/8337))
- MCP connections now let in-flight calls finish when another request needs sign-in or its session expires. ([#8320](https://github.com/vercel/eve/pull/8320))
- The agent summary no longer lists tools disabled with `disableTool()`. ([#8319](https://github.com/vercel/eve/pull/8319))
- Raise the default model-facing tool-output budget to 100,000 UTF-8 bytes and exempt `eve__skill` outputs from truncation. ([#8289](https://github.com/vercel/eve/pull/8289))
- Restore `toolResultFrom()` matching for statically authored `defineTool()` and `defineWorkflowTool()` tools. ([#8289](https://github.com/vercel/eve/pull/8289))
- Stage inbound attachments with fewer whole-file copies: downloads with a declared length fill one buffer instead of concatenating chunks, `writeBinaryFile` hands its bytes to the sandbox without copying them, and PDFs too large to send inline are no longer decoded to count their pages. ([#8296](https://github.com/vercel/eve/pull/8296))
- Stop logging an adapter error when a child subagent forwards a settled interaction or response to a parent hook that no longer exists (e.g. after the parent aborted it).
  Genuine delivery errors still propagate. ([#8241](https://github.com/vercel/eve/pull/8241))
- Copy the complete package of each `build.externalDependencies` entry into hosted output, so files no module imports (such as `.wasm` assets) are available to `eve start` and deployments as they are in `eve dev`. ([#8316](https://github.com/vercel/eve/pull/8316))

## 1.27.0

Released 2026-12-23 · [Compare with 1.26.0](https://github.com/vercel/eve/compare/eve%401.26.0...eve%401.27.0)

### Features

- Add `createSleep({ maxSeconds })` to `eve/tools/sleep` so agents can cap per-call durable sleep durations without overriding the built-in tool's schema locally. ([#8262](https://github.com/vercel/eve/pull/8262))

### Bug Fixes

- Omit disabled tools (`disableTool()`) and provider-managed `webSearch()` tools from `eve info --json` `toolInputSchemas`, and exclude disabled and dynamic tools from `eve info` tool lists. ([#8267](https://github.com/vercel/eve/pull/8267))
- Skip Slack code-channel origin context messages (`agent_channel_origin_context`) before authored `onMessage`, `onAppMention`, `onDirectMessage`, and `onMessageEdited` handlers when `codeChannels: true`. ([#8263](https://github.com/vercel/eve/pull/8263))

## 1.26.0

Released 2026-12-23 · [Compare with 1.25.0](https://github.com/vercel/eve/compare/eve%401.25.0...eve%401.26.0)

### Features

- Add read-only, server-side `ActiveTurnSnapshot` inspection via `Session.getTurnState()` and `ctx.activeTurn()` so channel hooks can check whether a turn is active, who started or steered it, and what waits or background tasks are open without waking the session. ([#8184](https://github.com/vercel/eve/pull/8184))
- Preserve Anthropic conversation cache breakpoints on `promptCache: "turn"` compaction calls, expose `promptMessages` on `HarnessCompactContext`, and add `thresholdTokens` and `keepRecentTokens` options to `textCompaction()` and `createCompactionHarness()`. ([#8244](https://github.com/vercel/eve/pull/8244))
- Expose `steerWork` on `defineHarness()` (`eve/experimental/harness`) and enable default non-destructive background-on-steer via `defaultSteeringHarness` so backgroundable foreground work (`bash`, `defineWorkflowTool({ execute })`, and Code Mode) moves to a background task when a steering message arrives. ([#8216](https://github.com/vercel/eve/pull/8216))
- Add `defaultToolOutputBudgetHarness` and `createToolOutputBudgetHarness()` (`eve/experimental/harness`) to enforce a default 48,000-byte UTF-8 model-facing budget on tool outputs in `defaultCoreHarness`, with opt-in overrides or `{ maxBytes: Infinity }` to disable.
  Thanks @zackleman for reporting this in #5924. ([#8253](https://github.com/vercel/eve/pull/8253))
- Support returning `agent()` and `agentRouter()` from `defineDynamic()`, and reject static-only `agent({ models })` at typecheck time in addition to runtime. ([#8255](https://github.com/vercel/eve/pull/8255))
- Add `listLazy()` on `HarnessToolsContext`, async byte-reading `RenderAttachment` with opt-in `force` inline rendering (native Gemini video/audio defaults and text-note fallback for PDFs on OpenAI-compatible transports), `HarnessCallTimeout.totalMs`, and `toolInput`/`error` on `HarnessToolResultContext` in `eve/experimental/harness`.
  Thanks @ryanntannn for reporting the OpenAI-compatible PDF issue in #6268. ([#8242](https://github.com/vercel/eve/pull/8242))
- Let inbound `httpBasic()` from `eve/channels/auth` take a password function that is read on each request, like outbound `httpBasic()`.
  A function that throws, rejects, or returns an empty value refuses the request and logs the misconfiguration once. ([#8222](https://github.com/vercel/eve/pull/8222))
- Keep dynamically returned built-in resumable tools (`askQuestion`, `sleep`, `bash`, and Code Mode `workflow()`) resuming, cancelling, and formatting output cleanly when `defineDynamic()` stops returning them or cannot rebuild across a cold wake. ([#8255](https://github.com/vercel/eve/pull/8255))
- Preserve agent-level approval exemptions on static and dynamically returned `askQuestion`, `sleep`, and `noReply` tools, and enforce static workflow-tool name collision checks for dynamic tools. ([#8255](https://github.com/vercel/eve/pull/8255))

### Bug Fixes

- Update vendored `parse5` to `8.1.1` to resolve CVE-2026-133245 in the published package and its SBOM.
  Thanks @GeorgiosDrivas for reporting this in #8199. ([#8223](https://github.com/vercel/eve/pull/8223))
- Preserve background task promotion and steering detachment when overriding or wrapping the built-in `bash` tool with `defineTool({ ...bash, ... })`, and restore calling `bash.execute(input, ctx)` directly.
  Thanks @Syed-Ahmed02 for reporting this in #7840. ([#8251](https://github.com/vercel/eve/pull/8251))
- Fix built-in text compaction to preserve the current turn verbatim when it fits under the threshold, recover from oversized previous checkpoints with next-turn headroom, keep the recent tail on manual compaction and all trailing unanswered user messages on forced compaction, fix low-threshold target budgeting, reject truncated summaries, and extend dense token estimation to user messages. ([#8245](https://github.com/vercel/eve/pull/8245))
- Fix `createMaxStepsHarness` double-counting harness tool-call steps when resuming after a tool call and ensure outer max-steps layers cleanly override inner limits and preserve underlying actions. ([#8220](https://github.com/vercel/eve/pull/8220))
- Say a person declined the call in the tool result when someone denies or cancels an approval, so the model can tell it apart from a policy or system denial. ([#8218](https://github.com/vercel/eve/pull/8218))
- Apply a session's resolved workflow data retention to its workflow tool runs (including subagent and background task runs) and session timeout runs.
  Thanks @gmgngmgn for reporting this in #6992. ([#8225](https://github.com/vercel/eve/pull/8225))
- Remove `defaultMaxStepsHarness` from `defaultCoreHarness` and remove the default durable-continuation step fallback so turns have no default per-turn step limit unless callers opt in with `createMaxStepsHarness()` or `defaultMaxStepsHarness`. ([#8220](https://github.com/vercel/eve/pull/8220))

## 1.25.0

Released 2026-12-22 · [Compare with 1.24.0](https://github.com/vercel/eve/compare/eve%401.24.0...eve%401.25.0)

### Features

- Add `slackAttachFilesTool` and `attachSlackFiles` to `eve/channels/slack` so agents can attach sandbox workspace files to the active Slack thread or code channel using the channel's own credentials, transport, upload limits, and delivery confirmation. ([#8193](https://github.com/vercel/eve/pull/8193))

### Bug Fixes

- Evaluate JSON Schema `pattern` and `patternProperties` regular expressions in bounded linear time so complex patterns finish quickly without backtracking stalls. ([#8150](https://github.com/vercel/eve/pull/8150))
- Post approval and question cards on Telegram through `chatSdkChannel` by encoding short card button keys that fit within Telegram's 64-byte callback data limit.
  Button presses now resolve against the posted card in channel state instead of embedding full UUID interaction IDs in callback data. Thanks @Mahmoud-Qassem for reporting this in #8139. ([#8140](https://github.com/vercel/eve/pull/8140))
- Resume a code-mode program when every pending approval in its batch is denied, so the call rejects with a catchable `ToolError` instead of leaving the turn parked. ([#8212](https://github.com/vercel/eve/pull/8212))
- Build Docker sandbox templates with resources when the Docker daemon cannot see the agent's local filesystem, such as an agent running inside a container against the host Docker socket.
  The template build container now receives resources through `docker cp` instead of a bind mount. Thanks @justAnArthur for reporting this in #8195. ([#8197](https://github.com/vercel/eve/pull/8197))
- Stop reading typed numbers as option positions when any option is itself named by a number, and accept only plain digits as positions.
  Number-named option lists now render with bullets and non-positional reply hints instead of numbered lists. Thanks @rajdeepkhandelwal for reporting this in #8133. ([#8134](https://github.com/vercel/eve/pull/8134))
- Record cross-principal responders in `steeredBy` when another authenticated user answers an open `ctx.ask()` or `ask_question` prompt, and refuse unauthenticated answers to questions on authenticated turns so `turn_steered` guards remain enforced without blocking collaborative answers. ([#8210](https://github.com/vercel/eve/pull/8210))
- Share Slack Web API HTTP 429 cooldowns per method and installation across `slackChannel()` traffic, and fail fast without retrying throttled status writes (`assistant.threads.setStatus`, `agents.sessions.setStatus`). ([#8082](https://github.com/vercel/eve/pull/8082))
- Show a tool approval's call input under the prompt in Telegram, as Slack does: the first 10 fields as `name: value` lines, a `+N more fields` line, and a non-object input as pretty JSON, within the 4,000-character prompt limit. ([#8196](https://github.com/vercel/eve/pull/8196))

## 1.24.0

Released 2026-12-22 · [Compare with 1.23.0](https://github.com/vercel/eve/compare/eve%401.23.0...eve%401.24.0)

### Features

- Support returning `workflow()` from `eve/tools/workflow` (`mode: "execute"` with or without `tools: true`, and `mode: "task"`) inside `defineDynamic()` so agents can gate runtime workflow programs per turn or surface, deferring the isolated QuickJS workflow sandbox in Nitro builds through the lazy sandbox loader when dynamic tools are declared. ([#8129](https://github.com/vercel/eve/pull/8129))

### Bug Fixes

- Send the native compaction block first for Anthropic and OpenAI: recalled memory and other client context placed ahead of it now follow it, so Anthropic requests after a native compaction no longer fail with "`compaction` block must be sent first". ([#8185](https://github.com/vercel/eve/pull/8185))
- Fix builds failing with a missing export error when an extension imports `getCurrentAuth` from `eve/context`. ([#8190](https://github.com/vercel/eve/pull/8190))
- MCP `tools/list` pagination now follows an empty-string `nextCursor` instead of stopping early and dropping tools on later pages.
  Only an omitted or `null` `nextCursor` ends pagination, as the MCP specification requires. ([#8089](https://github.com/vercel/eve/pull/8089))
- Raise the default per-turn step limit from 50 to 200 steps so long multi-step turns do not fail prematurely with `TURN_STEP_LIMIT`. ([#8191](https://github.com/vercel/eve/pull/8191))
- Linear and Chat SDK channels now post an approval or question again at the next commit when the platform did not accept it, instead of treating it as shown and leaving the session waiting on a prompt nobody can see. ([#8126](https://github.com/vercel/eve/pull/8126))
- Strip `**bold**` and `*italic*` markers from reasoning status text when the emphasized span contains an underscore, such as a snake_case tool name. ([#8091](https://github.com/vercel/eve/pull/8091))

## 1.23.0

Released 2026-12-21 · [Compare with 1.22.0](https://github.com/vercel/eve/compare/eve%401.22.0...eve%401.23.0)

### Features

- Configure MCP server instructions per channel or authenticated caller, with the option to replace the built-in agent tool guidance. ([#8175](https://github.com/vercel/eve/pull/8175))
- The MCP channel can now limit which agent tools clients can list and call using a static allowlist, a per-caller filter, or both. ([#8176](https://github.com/vercel/eve/pull/8176))
- Authored tools can declare a display title and boolean MCP annotations that appear in `mcpChannel` tool listings without changing tool execution or approval. ([#8174](https://github.com/vercel/eve/pull/8174))
- Add `replaceSession(snapshot, options)` on `SessionStore` and `useEveAgent` (React, Vue, Svelte, Solid) to switch between persisted sessions in place without remounting components. ([#8049](https://github.com/vercel/eve/pull/8049))
- Keep Slack's assistant thread status indicator visible while turns are suspended waiting on subagent tasks or durable workflow tools by waking on bounded durable timers to refresh the status. ([#7959](https://github.com/vercel/eve/pull/7959))

### Bug Fixes

- Preserve custom `toModelOutput` formatting when durable tools settle with an error outcome. ([#8164](https://github.com/vercel/eve/pull/8164))
- Allow incoming steering messages to interrupt later model steps before they emit output, even when an earlier step in the same turn already streamed narration text. ([#8164](https://github.com/vercel/eve/pull/8164))
- Combine follow-ups that one person sends while a turn is running into one turn again when they differ only in attributes listed in `preserveAuthAttributes`, such as Slack's per-message `action_token`. ([#8173](https://github.com/vercel/eve/pull/8173))
- Restore the Slack thread status after a renderer posts in the thread while the turn is still working. ([#8179](https://github.com/vercel/eve/pull/8179))
- Run a Slack renderer's `status` hook again each time eve refreshes the thread status, so a hook that waits before it opens an Agent Session is respected while a turn is suspended and can open the session during one long tool call. ([#8179](https://github.com/vercel/eve/pull/8179))
- Send fewer Slack thread status updates by not repeating unchanged text at every model step and by keeping each tool label for at least three seconds before the next step's label replaces it. ([#8179](https://github.com/vercel/eve/pull/8179))
- Avoid repeating already-delivered messages in Slack thread context when follow-up messages arrive before the agent replies under `threadContext: { since: "last-agent-reply" }`. ([#8164](https://github.com/vercel/eve/pull/8164))
- Let a steering message that waited for another turn to end join its sender's next turn, instead of waiting behind that turn while it runs or is paused on an approval, question, or sign-in. ([#8173](https://github.com/vercel/eve/pull/8173))

## 1.22.0

Released 2026-12-21 · [Compare with 1.21.0](https://github.com/vercel/eve/compare/eve%401.21.0...eve%401.22.0)

### Features

- Add a custom `fetch` option to `ClientOptions`, `SessionStoreInit`, and `useEveAgent` across React, Solid, Svelte, and Vue so callers can route HTTP requests and streams through in-process or browser-embedded handlers without patching `globalThis.fetch`. ([#8057](https://github.com/vercel/eve/pull/8057))
- Export transcript block reducer and selectors (`createTranscriptBlockState`, `reduceTranscriptBlocks`, `reduceTranscriptBlockEvents`, `selectTurnTranscriptBlocks`, `selectPendingApprovals`, and their types) from `eve/events`. ([#8024](https://github.com/vercel/eve/pull/8024))
- Publish `eve/experimental/harness` and add `defineAgent({ experimental: { harness } })` for composing experimental harness layers. ([#8027](https://github.com/vercel/eve/pull/8027))
- Embed an agent in a server or browser application with `createAgent()` from `eve/experimental/agent` or `eve/experimental/agent/browser`.
  Pass an inline definition or a session ID resolver. The server entry also accepts agents loaded from disk with `loadAgent()`. Use `eve/experimental/agent/storage` for in-memory storage, IndexedDB, custom key-value stores, or Vercel World on the server. Filesystem definitions still use `defineAgent()` from `eve`. ([#7734](https://github.com/vercel/eve/pull/7734))
- Expose `channelName` on `DeliverySource` and export `isSubscriptionDelivery()` and `isConnectionEventDelivery()` from `eve/events`. ([#8116](https://github.com/vercel/eve/pull/8116))
- Persist optional structured `metadata` on admitted deliveries and expose it on `DeliveryObservation`. ([#8116](https://github.com/vercel/eve/pull/8116))
- Allow `eveChannel({ onMessage })` handlers to return replacement `message` content. ([#8116](https://github.com/vercel/eve/pull/8116))
- Request summarized adaptive thinking by default for Claude 4.6+ models on AI Gateway when reasoning is enabled. ([#8116](https://github.com/vercel/eve/pull/8116))
- Add `toolChoice` and `timeout` (`{ firstChunkMs, chunkMs }`) to `HarnessModelOptions` / `HarnessRequest`, add `providerOptions`, `reasoning`, and `maxOutputTokens` to `TextCompactionOptions`, and expose durable per-turn metadata on `TurnObservation` and `EveMessageMetadata`. ([#8119](https://github.com/vercel/eve/pull/8119))
- Re-export Linear Agent Session API, webhook verification, and inbound parsing helpers from `eve/channels/linear`. ([#8116](https://github.com/vercel/eve/pull/8116))
- Expose `timeToFirstResponseMs` on model call completion instrumentation events. ([#8116](https://github.com/vercel/eve/pull/8116))
- Auto-configure an HTTP OTLP trace exporter from standard `OTEL_EXPORTER_OTLP_*` environment variables when `otelIntegration()` is declared without an explicit exporter. ([#8116](https://github.com/vercel/eve/pull/8116))
- Record content-free provider-executed tool call metadata on model completion events and OpenTelemetry spans even when output capture is disabled. ([#8116](https://github.com/vercel/eve/pull/8116))
- Expose the zero-based `step` index on `RunObservation`. ([#8116](https://github.com/vercel/eve/pull/8116))
- Expose `installationTeamId` on `SlackHandle` and `SlackWorkspaceHandle`. ([#8116](https://github.com/vercel/eve/pull/8116))
- Record step and tool-call counts on turn settlement events and `invoke_agent` OpenTelemetry spans. ([#8116](https://github.com/vercel/eve/pull/8116))
- Make channel text splitting and sandbox line truncation grapheme-safe and code-fence-aware, enforce Chat SDK attachment size limits before downloading, forward `fetchFile` and `uploadPolicy` through `chatSdkChannel` and `messageContentOf`, and bound Twilio webhook body reads to 1 MiB. ([#8107](https://github.com/vercel/eve/pull/8107))
- Fix `SessionStore` detach, stream-index, and `onError` races, and expose `redirect`, `operationId`, `idempotencyKey`, `metadata`, `headersTimeoutMs`, and `maxConsecutiveDisconnects` across `eve/client` and framework bindings. ([#8106](https://github.com/vercel/eve/pull/8106))
- Add `WorkflowToolOptions.toModelOutput` and browser-safe exports for `eve/tools/ask_question` and `eve/tools/sleep`, and fix `defineHarness` state-scope leaks into `defineDynamic` tools, compaction folding of client context, Bun `--trim` compatibility, approval prompts on dynamic `noReply` tools, and `agent({ models })` task kinds. ([#8118](https://github.com/vercel/eve/pull/8118))
- Extend `mcpChannel` (`eve/channels/mcp`) with `tools: { meta }`, `agent: { meta }`, and custom `resources` so agents can attach per-tool MCP `_meta` (including `_meta.ui.resourceUri`, `_meta.ui.visibility`, and client hints on `agent_*` tools), serve `ui://` and other custom resources with `_meta` (such as `_meta.ui.csp`) alongside `skills: true`, and advertise `capabilities.resources` and `io.modelcontextprotocol/ui` on `initialize` and `server/discover`. ([#8162](https://github.com/vercel/eve/pull/8162))
- Add `slackModelTurn()` to `eve/channels/slack` to build the message and history the Slack channel gives the model for an inbound Slack message, so evals and tests can send an agent the same input over another channel. ([#8073](https://github.com/vercel/eve/pull/8073))
- Add a composable `status(ctx, next)` hook to `SlackRenderer` so apps can control thread typing indicators (`assistant.threads.setStatus`) and Agent Session lifecycle status (`agents.sessions.setStatus`) independently per turn. ([#8101](https://github.com/vercel/eve/pull/8101))
- Replace the `#compiled/*` shadow vendoring pipeline with a declarative `vendor.policy.mjs` two-pass `dist/vendor/` build, promote `zod` and `@opentelemetry/api` to direct runtime dependencies, and eliminate Zod from browser client bundles and declarations.
  Browser entrypoints (`eve/client`, `eve/client/errors`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) now carry zero Zod runtime or declaration dependencies, resolving double-Zod browser bundle bloat (#7292) and CSP `unsafe-eval` issues (#5365). `@opentelemetry/api` moves from optional `peerDependencies` to direct `dependencies` alongside `zod` so a single copy is shared across app and vendored code. Replaced `@vercel/sdk`, `@shadcn/registry`, `@ai-sdk/google` provider tool descriptors, and `@standard-schema/spec` in-tree, and generated `dist/vendor/sbom.cdx.json` and `dist/THIRD_PARTY_NOTICES.txt` from the rendered vendor graph.
  Sunset: `packages/eve/src/backcompat/bundle-v1/` (supporting legacy `eve/internal/compiled/*` specifiers for `BUNDLE_FORMAT_VERSION = 1` portable bundles) will be removed when `BUNDLE_FORMAT_VERSION` increments (in `eve` 2.0). ([#8104](https://github.com/vercel/eve/pull/8104))
- Add an optional `providerOptions` map (`providerOptions.exa`) to `webSearch()` from `eve/tools/web_search` so agents using `provider: "exa"` or `fallback: "exa"` can configure AI Gateway Exa Search options (`contents`, `numResults`, `type`, `category`, `userLocation`, domain filters, and published date filters) instead of fixed defaults. ([#8151](https://github.com/vercel/eve/pull/8151))
- Add `defineDynamic()` support for `webSearch()`, a URL admission and seen-URL exfiltration guard (`urlPolicy` / `seenUrls()`) aware of `eve.imported` and `<slack_thread_context>`, and optional provider-backed `createWebFetch()` (`"exa"` and custom providers with multi-URL batching and prompt-focused summaries). ([#8122](https://github.com/vercel/eve/pull/8122))
- Update eve's bundled Workflow SDK to `@workflow/core` 5.13.1, add experimental QuickJS VM opt-in via `WORKFLOW_VM=quickjs` or `experimental.workflow.vm: "quickjs"`, and export `lock` and its error classes from `eve/experimental/workflow`.
  Enabling QuickJS bundles the verified `quickjs-wasi` engine assets and prebuilt baseline heap with the workflow route while leaving default Node builds free of QuickJS JS and WASM assets, preserves deeply frozen session state by reference across QuickJS steps, and lets `WORKFLOW_VM=node` roll back a QuickJS build at runtime (opting in with `WORKFLOW_VM=quickjs` requires setting it at both build time and runtime for deployed builds). Also updates `@workflow/errors` to 5.3.2, `@workflow/world` to 5.5.2, `@workflow/world-local` to 5.7.2, `@workflow/world-postgres` to 5.8.1 (within the existing `>=5.5.0 <5.9.0` peer range), and `@workflow/world-vercel` to 5.13.1. ([#8080](https://github.com/vercel/eve/pull/8080))
- Update `@vercel/blob` to `3.0.1` so vendored and bundled Blob SDK builds drop `undici` and other removed runtime dependencies.
  Also removes the obsolete `undici` replacement rule and `scripts/shims/fetch.mjs` from `eve`'s vendor policy, along with the removed transitive license notices from `@eve/self-improvement`. ([#8138](https://github.com/vercel/eve/pull/8138))

### Bug Fixes

- Support optional stable `id` values on `ask_question` options separate from display labels. ([#8115](https://github.com/vercel/eve/pull/8115))
- Allow running `eve build` and `eve start` under Bun while continuing to require Node.js for `eve dev`. ([#8115](https://github.com/vercel/eve/pull/8115))
- Run channel deliver handlers inside the active eve context so session state handles work during delivery. ([#8113](https://github.com/vercel/eve/pull/8113))
- Preserve thrown errors in Code Mode programs when sibling tool calls are still in flight. ([#8115](https://github.com/vercel/eve/pull/8115))
- Harden OpenAPI and MCP connection security and concurrency, send eve `clientInfo` on MCP initialization, and forward MCP progress notifications as `call.progress` events. ([#8105](https://github.com/vercel/eve/pull/8105))
- Redact error messages and details from server logs when telemetry output recording is disabled. ([#8113](https://github.com/vercel/eve/pull/8113))
- Require matching auth context attributes and subjects when coalescing queued or steering deliveries. ([#8113](https://github.com/vercel/eve/pull/8113))
- Stop retrying sends to already ended or stranded subagent sessions. ([#8113](https://github.com/vercel/eve/pull/8113))
- Automatically end eval-created sessions when an eval case finishes, fails, or times out. ([#8115](https://github.com/vercel/eve/pull/8115))
- Mark `input` as required in the `eve__tool` schema so models reliably supply arguments. ([#8115](https://github.com/vercel/eve/pull/8115))
- Require definitive eve agent markers in `eve init` so repositories with an unrelated `hooks/` directory initialize cleanly. ([#8115](https://github.com/vercel/eve/pull/8115))
- Improve recovery from output-length truncation with targeted tool-call and reasoning guidance and capped retries. ([#8113](https://github.com/vercel/eve/pull/8113))
- Serve extension skills on MCP channels by mapping double-underscore extension prefixes to valid skill names. ([#8114](https://github.com/vercel/eve/pull/8114))
- Preserve `URL`, `Uint8Array`, and `ArrayBuffer` file parts when building `modelInput` for OpenTelemetry `runtimeContext` resolvers. ([#8115](https://github.com/vercel/eve/pull/8115))
- Preserve delivery `metadata` and `source.channelName` when admitting relayed interaction answers. ([#8167](https://github.com/vercel/eve/pull/8167))
- Allow deployment handoffs to proceed across sandbox provider changes by recreating the sandbox cleanly. ([#8113](https://github.com/vercel/eve/pull/8113))
- Log unhandled rejections and drain nested background tasks passed to waitUntil in Slack event handlers. ([#8114](https://github.com/vercel/eve/pull/8114))
- Format bold Markdown in Slack approval and question prompts as Slack mrkdwn. ([#8114](https://github.com/vercel/eve/pull/8114))
- Notify unauthorized clickers when they respond to relayed Slack approval cards. ([#8114](https://github.com/vercel/eve/pull/8114))
- Skip stale cached session inbox owners from earlier deployments during handoff. ([#8113](https://github.com/vercel/eve/pull/8113))
- Force-stop the production server child process when a second shutdown signal is received during `eve start`. ([#8115](https://github.com/vercel/eve/pull/8115))
- Support Office document uploads and generic media types in Teams channels, deferring upload policy checks to staging. ([#8114](https://github.com/vercel/eve/pull/8114))
- Omit the Approve button and display a truncation notice on Telegram approval cards whose prompt exceeds the 4,000-character limit. ([#8114](https://github.com/vercel/eve/pull/8114))
- Parse inbound Telegram video and video note attachments. ([#8114](https://github.com/vercel/eve/pull/8114))
- Settle the active turn as failed before ending the session on terminal errors without posting duplicate channel failure notices. ([#8113](https://github.com/vercel/eve/pull/8113))
- Preserve named-agent mount path prefixes in Twilio voice Gather action URLs. ([#8114](https://github.com/vercel/eve/pull/8114))
- Reject unknown hook, channel, and Slack renderer event keys during authoring validation. ([#8115](https://github.com/vercel/eve/pull/8115))
- Treat non-executable `vercel` CLI binaries like a missing CLI during project setup. ([#8115](https://github.com/vercel/eve/pull/8115))
- Prevent provider-executed web search steps from inflating prompt token measurements and triggering premature compaction. ([#8113](https://github.com/vercel/eve/pull/8113))
- Keep the in-process runtime and subscription owners registered until local session disposal finishes, and skip the Workflow anchor-key check for sessions backed by an in-process line store so `eve eval` and `eve dev` teardown no longer fail with `@workflow/core createWorld()`. ([#8132](https://github.com/vercel/eve/pull/8132))
- Fix packed self-modification bundle deduplication, atomic `eve add` rollback across transitive registry dependencies, and direct dependency floors (`@opentelemetry/api` `^1.3.0`, `zod` `^4.6.7`).
  Preserved package-private `#` imports under `dist/src/self-modification/` so packed apps mounting `eve/extensions/self-modification/{local,remote}` keep `eve` internals external without colliding with Nuxt's `#shared/*` alias and retain portable-bundle `#` validation. Planned and conflict-checked the full transitive dependency graph inside `eve add`'s install transaction so failed installs emit structured headless failure events and roll back dependency and `.env*` files safely with preserved permissions. Lowered `@opentelemetry/api` from `^1.9.0` to `^1.3.0` for singleton deduplication and raised `zod` from `^4.6.6` to `^4.6.7` for clean npm provenance. ([#8141](https://github.com/vercel/eve/pull/8141))

## 1.21.0

Released 2026-12-19 · [Compare with 1.20.0](https://github.com/vercel/eve/compare/eve%401.20.0...eve%401.21.0)

### Features

- Use `exclude` on `workflow({ mode: "execute", tools: true })` to keep named tools and subagents out of Code Mode programs while preserving direct calls and `taskId` follow-ups.
  Thanks @Patrick3131 for suggesting this in #7860. ([#7869](https://github.com/vercel/eve/pull/7869))
- Authored modules can import files with the standard `with { type: "text" }` and `with { type: "bytes" }` import attributes, which embed the file as a UTF-8 string or a `Uint8Array` across compilation, `eve dev`, production builds, and extension distributions.
  Existing `?raw` and data URL asset imports keep working unchanged. The TypeScript API reference shows the TypeScript 7.1 declarations that type these imports. ([#8006](https://github.com/vercel/eve/pull/8006))
- Add fail-mode `limits.sessionUsage` configuration and OTel span attribute redaction hooks. ([#8023](https://github.com/vercel/eve/pull/8023))
- eve now defaults to `google/gemini-helium` with medium reasoning when no model is configured, including newly initialized agents; explicit model and reasoning selections remain unchanged. ([#8065](https://github.com/vercel/eve/pull/8065))
- Remove `undici` from `eve`'s production dependencies by using Node's built-in `node:http` and `node:https` transports for SSRF-guarded outbound requests and native `fetch` in the vendored `@vercel/blob` client, shrinking the install footprint by ~2.2 MB. ([#8068](https://github.com/vercel/eve/pull/8068))
- Upgrade the bundled rolldown from 1.3.2 to 1.5.1, which builds faster with less memory. ([#8013](https://github.com/vercel/eve/pull/8013))
- Convert bare Slack user and channel IDs outside code blocks, inline code, and links into Slack mentions when delivering Slack replies. ([#7856](https://github.com/vercel/eve/pull/7856))
- `eve init`, `eve extension init` and the Next.js Web Chat channel now scaffold projects with TypeScript 7.1.2. ([#8006](https://github.com/vercel/eve/pull/8006))
- Update `@vercel/blob` to `3.0.0` and `@vercel/oidc` to `6.0.5` for DPoP local OIDC token refresh support and aligned vendored OIDC copies. ([#8068](https://github.com/vercel/eve/pull/8068))

### Bug Fixes

- Bind mounted extension handles in generated runtime entry chunks so root channels that import extension helpers or subpaths read the mounted config on cold ingress before the agent entry loads. ([#8071](https://github.com/vercel/eve/pull/8071))
- Stream `chatSdkChannel` replies through Chat SDK's `thread.post(stream)` when the adapter implements native streaming, so adapters such as `@chat-adapter/slack` use native streaming instead of posting a first-token message and editing it. ([#7497](https://github.com/vercel/eve/pull/7497))
- Compile and load several apps that share a package root in one process.
  Authored module bundles are now written under names unique to each app's module list, so one app no longer evaluates another's cached module. A schedule collection definition that several apps import from an installed package records one source identity per app, so the second app no longer fails with "Schedule collection source identity does not match its compiled module." Exporting the same collection from two modules of one app still fails. ([#8004](https://github.com/vercel/eve/pull/8004))

## 1.20.0

Released 2026-12-18 · [Compare with 1.19.0](https://github.com/vercel/eve/compare/eve%401.19.0...eve%401.20.0)

### Features

- Add `preserveAuthAttributes` to `defineChannel()` and `slackChannel()` so channels can opt specific ephemeral `SessionAuthContext.attributes` keys into carrying forward across same-principal steering and coalesced deliveries, defaulting `slackChannel()` to `["action_token"]` and populating `action_token` on Slack's inbound default auth. ([#8018](https://github.com/vercel/eve/pull/8018))

## 1.19.0

Released 2026-12-17 · [Compare with 1.18.0](https://github.com/vercel/eve/compare/eve%401.18.0...eve%401.19.0)

### Features

- Add an `eve/client/errors` subpath export with the client error classes (`ClientError`, `ClientSessionStrandedError`, `SessionNotActiveError`, `TurnFailedError`, `SessionFailedError`, `AgentInfoResponseError`, `HealthResponseError`, and `EveError`) without pulling in the client runtime or vendored Zod. ([#8008](https://github.com/vercel/eve/pull/8008))
- The `eve/extensions/git` `gh` tool can end comments, reviews, and review replies with an attribution footer.
  Return `commentFooter` from `github.attribution` to set it. With a footer set, a command that would post a comment the footer cannot be added to is refused, and the error names the REST form to use. Body flags are now read front to back, so a body that starts with a dash is no longer read as a flag. ([#6572](https://github.com/vercel/eve/pull/6572))
- Support the `@workflow/world-postgres` Helm chart for self-hosted agents on Kubernetes.
  The built server serves the chart's backlog endpoints on `WORKFLOW_ROLE=service` pods, skips authored schedules on `WORKFLOW_ROLE=worker` pods, and refuses `WORKFLOW_ROLE=prune` with the bundled pruner command to use instead. `WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS` extends how long `eve start` waits for the server process and the World to close. It doesn't change the 5-second limits after which the HTTP server closes connections and `@workflow/world-postgres` 5.7.0 and earlier abort running deliveries. ([#7867](https://github.com/vercel/eve/pull/7867))
- Pass the channel address a session was created with to `sessionAccess` as `channelAddress`.
  eve records the address a channel creates a session with, once, and never updates it. It does not follow a later `continuation.alias()`, and a scheduled send carries a placeholder address, so a rule must deny any address it does not recognise. Sessions created before this change, sessions created without an address, and sessions whose address is not in the form `<channel>:<address>` have no `channelAddress`. ([#7940](https://github.com/vercel/eve/pull/7940))
- Evals can now stub the built-in `web_search` tool, so the model provider never runs a live search.
  A `web_search` rule can't set `match` conditions. ([#8003](https://github.com/vercel/eve/pull/8003))
- `surfaceEvents` now takes an `omitReply` option, so a channel whose agents reply through tools can stop eve from posting the agent's final reply.
  Failure notices still post, and the default is `false`. ([#7979](https://github.com/vercel/eve/pull/7979))
- Start and stop event subscriptions inside `workflow({ mode: "execute", tools: true })` programs with `tools.eve__subscribe` and `tools.eve__subscription_stop`.
  The root agent must have access to the tools, and the same approval and authorization checks apply as for direct calls. ([#7997](https://github.com/vercel/eve/pull/7997))
- Export the 3-second status hold (`heldWithin` and `STATUS_HOLD_MS`) that Slack uses from `eve/internal/channels`, so other channels can hold a progress label the same way. ([#7938](https://github.com/vercel/eve/pull/7938))

### Bug Fixes

- Move `modelOptions.promptCache.experimentalCacheAwareWaits` to `modelOptions.experimentalCacheAwareWaits` so it works on every model, including Gemini and OpenAI on AI Gateway.
  eve rejected the whole `promptCache` object on a non-Anthropic Gateway model, so an agent that enabled the flag failed to compile, or threw from a dynamic model selection, on those models. `promptCache` still applies only to direct and Anthropic Gateway models. The flag is experimental, so the old nested spelling is no longer accepted: change `modelOptions: { promptCache: { experimentalCacheAwareWaits: true } }` to `modelOptions: { experimentalCacheAwareWaits: true }`. ([#7984](https://github.com/vercel/eve/pull/7984))
- Answer a Slack @mention from its `message` event when Slack never delivers the matching `app_mention`.
  Slack sends both a `message` and an `app_mention` event for a message that mentions the bot, but not always both. Until now the channel skipped the `message` event and waited for the `app_mention`, so a missing `app_mention` dropped the mention with no reply. Both events now reach the mention hook (`onAppMention`, or `onMessage` with `isBotMentioned()` true), and their deliveries share one idempotency key built from the channel and message `ts`, so only the first starts a turn. An instance that already took one of the two skips the other before the hook runs. Only the message's own text counts as a mention, so sharing or unfurling an older mention doesn't trigger one, and a DM's `message` event never does, so bot DMs stay filtered. When an idle session ignores a delivery, such as a duplicate that arrives after the turn ended, eve now hides the `Thinking...` status that `received` set. ([#7817](https://github.com/vercel/eve/pull/7817))

## 1.18.0

Released 2026-12-17 · [Compare with 1.17.0](https://github.com/vercel/eve/compare/eve%401.17.0...eve%401.18.0)

### Features

- Dynamic schedules now return the editable input payload from `get` so callers and agents can inspect and edit saved schedules. ([#7975](https://github.com/vercel/eve/pull/7975))
- Keep Slack's assistant thread status indicator visible during long active turns by refreshing it every 75 seconds until the status is cleared, hidden, or the step closes. ([#7958](https://github.com/vercel/eve/pull/7958))

### Bug Fixes

- Release the GitHub sandbox lock when a tool call is cancelled so later commands don't time out waiting for it. ([#7973](https://github.com/vercel/eve/pull/7973))
- Slack tool-approval cards now share a 3,000-character preview budget across input fields instead of cutting each value at 500 characters. ([#7326](https://github.com/vercel/eve/pull/7326))

## 1.17.0

Released 2026-12-16 · [Compare with 1.16.0](https://github.com/vercel/eve/compare/eve%401.16.0...eve%401.17.0)

### Features

- Add per-turn `filter` to `SkillScope` and withhold non-shared scopes from dynamic prompt and skill projection during steered turns in `eve/experimental/extensions/custom-skills`. ([#7903](https://github.com/vercel/eve/pull/7903))
- Add a `credentials` option to `Client`, `SessionStore`, and `useEveAgent` for cross-origin cookie authentication. ([#1022](https://github.com/vercel/eve/pull/1022))
- Subscribe to GitHub commit statuses for a single pull request by setting `owner`, `repo`, and `number` on a `status` subscription.
  eve shares one bounded commit lookup across subscribers and skips it when no one watches a PR in that repository. Only open PRs with a matching head receive the status. Grant the App `Pull requests: Read-only` and enable `pull_request` webhooks to retire subscriptions on merge.
  Return `{ retire: true }` from `onEvent` to end a channel subscription without sending a message.
  Thanks @mishdotdev for highlighting the gap in commit status support in #6935. ([#7852](https://github.com/vercel/eve/pull/7852))
- `eve/nuxt` adds a `remote` option to connect a Nuxt app to a separately deployed eve agent without a local `agent/` directory.
  On Vercel, the module rewrites `/eve/v1/**` at the edge so streams do not keep a Nuxt function open. ([#4103](https://github.com/vercel/eve/pull/4103))

### Bug Fixes

- Compact dense tool output earlier by estimating numeric, structured, and opaque text separately from ordinary prose.
  Thanks @Syed-Ahmed02 for reporting [#7285](https://github.com/vercel/eve/issues/7285) and suggesting a content-sensitive estimate. ([#7848](https://github.com/vercel/eve/pull/7848))
- Answer a request with the status and body of an `HttpError` that a compiled-artifacts override's `resolve` or `materialize` throws, so a host can refuse a request with a 4xx such as 422 instead of every failure becoming a structured 500.
  Any other error still answers a structured 500 that hides the cause. Import `HttpError` from `eve/channels/auth`. ([#7913](https://github.com/vercel/eve/pull/7913))
- Reject `experimental`, `build`, `defaultTools`, `approval`, and `limits.sessionUsage` in dynamic subagent return types to match runtime validation.
  Thanks @Patrick3131 for reporting this in #7861. ([#7868](https://github.com/vercel/eve/pull/7868))
- Stop following Workflow session streams whose underlying run has already ended (`completed`, `failed`, or `cancelled`) so clients terminate cleanly instead of hanging or looping on lease reconnects when a stream was never closed. ([#7935](https://github.com/vercel/eve/pull/7935))
- Retry a model call that drops web search with earlier search results as plain text, so another provider can serve it. ([#6632](https://github.com/vercel/eve/pull/6632))
- Credit the `github.attribution` co-author on comments and reviews the `gh` tool posts, not only on commits and pull request bodies. ([#7923](https://github.com/vercel/eve/pull/7923))
- Accept `check_suite` and `check_run` subscriptions for GitHub Apps with write access to Checks, which GitHub subscribes to those webhooks without listing them in the App's events. ([#7921](https://github.com/vercel/eve/pull/7921))
- Report clipped `bash` lines as truncated and retain the full output when job files are available.
  Thanks @dasmer for the reproduction and proposed fix in #7842. ([#7864](https://github.com/vercel/eve/pull/7864))
- Defer sandbox preparation in `eve dev` until first use or prewarming so sessions that never open a sandbox don't install `just-bash`.
  Thanks @mrm007 for reporting this in [#7575](https://github.com/vercel/eve/issues/7575) and @mrm8n for tracing the `withEve` case in [#7870](https://github.com/vercel/eve/issues/7870). ([#7874](https://github.com/vercel/eve/pull/7874))
- Fix session startup on Vercel for agents that select `JustBashSandbox`.
  Thanks @brett713 for reporting this in #7946. ([#7950](https://github.com/vercel/eve/pull/7950))
- Recover direct calls to known deferred tools through the catalog, preserving their input validation and approval requirements.
  Thanks @Syed-Ahmed02 for reporting [#7283](https://github.com/vercel/eve/issues/7283) and proposing catalog-based recovery. ([#7851](https://github.com/vercel/eve/pull/7851))
- Keep all parallel relayed approvals visible in client conversations, and deliver captionless Twilio MMS instead of dropping them as status callbacks.
  Thanks @Syed-Ahmed02 for reporting [#7644](https://github.com/vercel/eve/issues/7644) and [#7586](https://github.com/vercel/eve/issues/7586). ([#7843](https://github.com/vercel/eve/pull/7843))
- Retry a model call instead of ending the session when AI Gateway's fallback providers reject a provider-specific tool or history block while the primary provider is unavailable. ([#6633](https://github.com/vercel/eve/pull/6633))
- Prevent Slack task cards and other replies from appearing at the top of the channel when someone deletes the original message before eve replies. ([#7925](https://github.com/vercel/eve/pull/7925))
- Post a Slack reply as plain Markdown when Slack fails its Block Kit blocks with `fatal_error`, instead of dropping the reply.
  Slack says a `fatal_error` call may have partly succeeded, so in rare cases the reply can appear twice. ([#6237](https://github.com/vercel/eve/pull/6237))
- Withhold oversized inline values on `call.settled` and `content.completed` facts and drop oversized progress lines instead of failing commits with `SessionLineTooLargeError`. ([#5655](https://github.com/vercel/eve/pull/5655))

## 1.16.0

Released 2026-12-15 · [Compare with 1.15.0](https://github.com/vercel/eve/compare/eve%401.15.0...eve%401.16.0)

### Features

- Teach the `eve/extensions/git` pull request skill to share commit-specific review evidence automatically when GitHub supports pull request artifacts. ([#7895](https://github.com/vercel/eve/pull/7895))
- Add `modelOptions.promptCache.experimentalCacheAwareWaits` to announce Anthropic prompt-cache wait semantics in user-role context messages coupled to model state changes. ([#7809](https://github.com/vercel/eve/pull/7809))
- Support Slack's native Stop button (`agent_session_stopped`) and Agent Session lifecycle status (`agents.sessions.setStatus`) across threads and DMs in `slackChannel()`, with a new `onStop` hook to authorize or reject stop clicks.
  By default, when `onStop` and `onEvent` are omitted, only the person who started the active turn can stop it; author `onStop` to allow teammates or custom roles to stop any turn.
  Thanks @mrud and @geoff-ux for reporting and testing this in #2885. ([#7883](https://github.com/vercel/eve/pull/7883))
- Add the Klaviyo MCP integration to the registry, so `eve add connection/klaviyo` connects Klaviyo profiles, lists, segments, campaigns, flows, templates, catalogs, and reporting through per-user Vercel Connect OAuth. ([#6085](https://github.com/vercel/eve/pull/6085))
- Evaluate dynamic tools, connections, subagents, skills, instructions, and memory recalls concurrently, pool dynamic MCP clients and cache hoisted schemas and definitions across steps, and avoid rebuilding live dynamic definitions during `next`-stage checks. ([#7904](https://github.com/vercel/eve/pull/7904))
- Eliminate redundant recursive trace snapshot serialization and cache sanitized scope records to reduce multi-step tool turn overhead on built servers. ([#7705](https://github.com/vercel/eve/pull/7705))

### Bug Fixes

- Keep sessions open after Anthropic reports that its credit balance is too low, so users can retry after restoring credits.
  Thanks @ycarmel for reporting this in #2320. ([#7871](https://github.com/vercel/eve/pull/7871))
- Let evals stub a dynamic tool in an extension subagent using the tool's runtime name.
  Thanks @Syed-Ahmed02 for the report and suggested fix in [#7284](https://github.com/vercel/eve/issues/7284). ([#7845](https://github.com/vercel/eve/pull/7845))
- Fix `eve build` for flat layouts so it uses the app's own package instead of searching above it.
  Thanks @yurevichcv for reporting and diagnosing this in #7499. ([#7873](https://github.com/vercel/eve/pull/7873))
- Inline `ctx.getToken()` and `ctx.requireAuth()` calls no longer reuse a token or sign-in across providers or across `options.connection.url` values, so a token issued for one resource server is never sent to another. ([#7639](https://github.com/vercel/eve/pull/7639))
- Fix `eve build` failures on optional and transitive CommonJS dependencies when pnpm places its virtual store inside the app package.
  Thanks @cfleissner-evisions for reporting this in #7812. ([#7863](https://github.com/vercel/eve/pull/7863))
- Keep the existing conversation history when the provider filters a text compaction summary, even if partial text was streamed.
  Thanks @darlinton-augment for reporting [#7583](https://github.com/vercel/eve/issues/7583). ([#7859](https://github.com/vercel/eve/pull/7859))
- Keep recognized model error types on failed OpenTelemetry model-call spans when output capture is disabled, without exporting error details.
  Thanks @Syed-Ahmed02 for reporting [#7584](https://github.com/vercel/eve/issues/7584). ([#7849](https://github.com/vercel/eve/pull/7849))
- Paginate `SlackThread.refresh()` across up to 12 `conversations.replies` pages so `recentMessages`, `loadThreadContextMessages()`, and `threadContext` retain the newest 50 messages while preserving the thread starter in `listParticipants()` and caching the window-start cursor for single-call subsequent refreshes. ([#7855](https://github.com/vercel/eve/pull/7855))
- Evals now accept `agent/list_tasks` when `agent({ models })`, `agentRouter()`, or a custom workflow opens a copy of the root agent.
  Use the delegation target as the prefix, even when the model can’t call a tool with that name. ([#7901](https://github.com/vercel/eve/pull/7901))
- Match uploaded files by media type without parameters, so a charset on a text or CSV upload no longer causes an exact allowlist to reject it.
  Thanks @dretanacr for the report and proposed fix in #7244. ([#7872](https://github.com/vercel/eve/pull/7872))

## 1.15.0

Released 2026-12-15 · [Compare with 1.14.0](https://github.com/vercel/eve/compare/eve%401.14.0...eve%401.15.0)

### Features

- Trace `decide()` and `auto()` with `decision.started` and `decision.settled` in `defineInstrumentation()` without configuring OpenTelemetry.
  Each provider's `tracePolicy` controls which decision inputs and outputs it receives without changing AI SDK telemetry or AI Gateway transcript capture. ([#7878](https://github.com/vercel/eve/pull/7878))
- Defer route handler, workflow bundle, compiled agent entry, Vercel Workflow world, and optional OpenTelemetry imports until first use on Nitro production builds to reduce eager server module-init bytes and cold-start latency. ([#7631](https://github.com/vercel/eve/pull/7631))

### Bug Fixes

- Distinguish AI Gateway user, team, project, API key, and generic entity budget refusals in semantic error summaries instead of reporting all `quota_for_entity_exceeded` errors as a project budget failure. ([#7857](https://github.com/vercel/eve/pull/7857))

## 1.14.0

Released 2026-12-14 · [Compare with 1.13.0](https://github.com/vercel/eve/compare/eve%401.13.0...eve%401.14.0)

### Features

- Automatically suppress AI Gateway transcripts (`providerOptions.gateway.transcripts: false`) and align AI SDK telemetry content capture (`recordInputs` / `recordOutputs`) with the resolved `tracePolicy` decision across turns, compaction, `decide()` / `auto()`, local subagents, and remote `eve.audience` baggage, including when OpenTelemetry is disabled. ([#7850](https://github.com/vercel/eve/pull/7850))

### Bug Fixes

- Align AI SDK telemetry content capture (`recordInputs` / `recordOutputs`) with AI Gateway transcript suppression when authored `defineInstrumentation` providers record content, while delivering unfiltered model prompts and responses to custom instrumentation event handlers according to their own `tracePolicy`. ([#7854](https://github.com/vercel/eve/pull/7854))
- Update the generated Next.js Web Chat app to Next.js 16.5.1 and enable `experimental.turbopackDetectGlobalVirtualStore`. ([#7846](https://github.com/vercel/eve/pull/7846))

## 1.13.0

Released 2026-12-14 · [Compare with 1.12.0](https://github.com/vercel/eve/compare/eve%401.12.0...eve%401.13.0)

### Features

- Add `nativeCompaction()` and `referenceCompaction()` to `eve/experimental/compaction` and a `placement` option on `textCompaction()`.
  `nativeCompaction()` runs the model's own compaction and throws on a model that has none, and `defaultCompaction()` now runs it where it applies. `placement: "bottom"` puts the checkpoint after the kept messages and keeps the live user turn last; eve's checks and `extractPreviousCheckpoint` accept a checkpoint before that turn. `referenceCompaction()` saves what it compacts to the sandbox under `/tmp/.eve/compaction` and lists the paths in the summary, through `getSandbox` on `CompactionContext`. `getSandbox()` resolves the sandbox only when it is open, and `getSandbox({ start: true })` starts it. The shared sandbox file listing also works on the local just-bash sandbox now, so `offloadContent()` can evict old results there. ([#7261](https://github.com/vercel/eve/pull/7261))
- Record the model that answered each model run as `responseModelId` on `model.settled` and on `runs()` from `eve/events`.
  Through the AI Gateway it's the slug of the model that served the request, so a run the gateway answered with a fallback model names that model. Other providers report the AI SDK response model id. `modelId` still names the model the run requested. Compaction summary runs record it too. ([#7778](https://github.com/vercel/eve/pull/7778))
- Return the Slack channel id from `openCodeChannel()` and from `ctx.to(slack, target).send()`, so a tool that opens a code channel can store the new channel's id.
  `openCodeChannel()` now resolves `{ status: "opened", channelId, sessionId }`. A send to a Slack channel resolves to a `SlackDelivery`, which adds `channelId` to the `Delivery`: the target's channel for a thread, or the new code channel for a `codeChannel` target. `ctx.to()` types its result from the channel, so other channels still return a plain `Delivery`. ([#7264](https://github.com/vercel/eve/pull/7264))
- Add opt-in Slack link and media previews for session replies.
  Both stay off by default, and individual thread posts can override the channel settings. ([#7803](https://github.com/vercel/eve/pull/7803))
- Add `eve add connection/fly` to connect Fly.io's hosted MCP server with Vercel Connect user OAuth and user approval for tools outside the read-only allowlist, including Sprite mutations. ([#7308](https://github.com/vercel/eve/pull/7308))
- Add `eve add connection/keenable` to connect Keenable's hosted MCP server with Vercel Connect user OAuth scoped to `search_web_pages` and `fetch_page_content`. ([#7322](https://github.com/vercel/eve/pull/7322))
- Add `instrumentation/langfuse`, `instrumentation/langsmith`, and `instrumentation/laminar` OpenTelemetry registry items for exporting agent traces over OTLP. ([#7670](https://github.com/vercel/eve/pull/7670))
- Add `eve add connection/parallel` to connect Parallel's hosted MCP server for web search and page fetch, authenticated with an optional `PARALLEL_API_KEY`. ([#7752](https://github.com/vercel/eve/pull/7752))
- Add `eve add connection/search1api` to connect Search1API's hosted MCP server with Vercel Connect user OAuth and approval gating. ([#7324](https://github.com/vercel/eve/pull/7324))
- Add `eve add connection/specstream` to connect SpecStream's hosted MCP server with Vercel Connect user OAuth and approval gating. ([#7323](https://github.com/vercel/eve/pull/7323))
- Stream eligible JSON turns inline on `POST` in `eve/client`, reset stream reconnect backoff on progress records, retain the owning `Response` on `OpenedStream` so Node 26/Undici garbage collection does not cancel unread streams early, and scope `session.cancel({ turnId })` to a single turn. ([#7732](https://github.com/vercel/eve/pull/7732))

### Bug Fixes

- Preserve channel reply ownership across worker handoffs and share adapter dispatch and CORS helpers across channel routes used by `eve/next`. ([#7733](https://github.com/vercel/eve/pull/7733))
- Keep Workflow step IDs consistent between the workflow driver and Nitro when eve runs from compiled package files without a versioned module specifier.
  Unversioned local runs now use package-relative workflow IDs rather than `rootDir`-relative IDs, so runs persisted under old unversioned IDs will not match after upgrading. ([#7723](https://github.com/vercel/eve/pull/7723))
- Preserve spilled attachment classification when session history reloads and return a `202` receipt instead of an inline history stream for send-only callers negotiating `Accept: application/x-ndjson`. ([#7789](https://github.com/vercel/eve/pull/7789))

## 1.12.0

Released 2026-12-13 · [Compare with 1.11.0](https://github.com/vercel/eve/compare/eve%401.11.0...eve%401.12.0)

### Features

- Add `eve/internal/compiled-artifacts-override`, a hook that lets one deployment serve several compiled agents.
  `resolve(request)` picks the compiled artifacts a request runs, and `materialize(source)` writes them back before a Workflow step resumes on an instance whose disk no longer has them, so the step no longer fails with `LoadCompiledManifestError`. Each runtime session calls `materialize` once per source, so it must restore files in place only when they are missing and may run again on a new instance.
  `resolve` runs before channel authentication, for every channel request, CORS preflight and websocket upgrade, because the channels and their auth belong to the agent it picks. It must authenticate the request itself, or pick only agents that are safe to load for an anonymous caller, since a pick can trigger `materialize`. Return `undefined` to use the deployment's own agent. When `resolve`, `materialize` or loading the picked agent throws, the request fails with a structured 500 that carries an `errorId` and not the cause. ([#7571](https://github.com/vercel/eve/pull/7571))
- Add `getCurrentAuth()` to `eve/context`.
  It returns the caller of the session the running code belongs to, or `undefined` outside eve-run code, so a library that serves several callers from one process can tell which one it is serving without being handed the context. ([#7571](https://github.com/vercel/eve/pull/7571))
- Add `experimental.eagerToolExecution` on `defineAgent()` to opt into starting auto-approved inline tool calls eagerly as each `tool-call` arrives in the model stream instead of waiting for stream completion.
  Off by default. When enabled, tools that require human approval, are denied by policy, declare `endsTurn`, or run as workflow tools continue waiting for stream completion, while inline tools that can promote to background tasks (such as `bash`) also run eagerly and hand off after stream completion. Because execution begins before the provider's finish reason arrives, auto-approved inline tools emitted before a response ends early (`length`, `content-filter`, or a mid-stream failure) may already have run; on a mid-stream failure after eager work started, eve settles in-flight calls (cancelling any promoted tasks) and appends an interrupted-attempt note listing the executed calls and their status (without raw tool outputs) to session history so retries do not repeat completed side effects. ([#7056](https://github.com/vercel/eve/pull/7056))
- Add the `eve/bundle` entry point, whose `compilePortableBundle({ startPath, outDir })` compiles an app into a bundle with no host-local paths that runs from any directory.
  A portable bundle loads under any eve release with the same `BUNDLE_FORMAT_VERSION` and fails with `IncompatibleBundleFormatError` otherwise. It imports the compiled `zod` copy through the new `eve/internal/compiled/*` export, and rejects extensions that import other eve-internal `#` modules, such as `eve/extensions/self-modification/local`, with an explicit error. Paths outside the app root, such as an extension installed in a hoisted `node_modules`, are written as `eve-package:` paths relative to their package, never as host paths.
  Every compiled `agent-entry.mjs` now exports `bundleFormatVersion`, `agentEntryData` (paths relative to the app) and `createAgentEntry(data)` instead of a default `agentEntry`, and every `compile-metadata.json` records `bundleFormatVersion`. ([#7570](https://github.com/vercel/eve/pull/7570))
- Add an optional `session` field (`id` and `auth`) to `SpanExportContext` so trace destination export policies can filter spans using the active session's auth state. ([#7764](https://github.com/vercel/eve/pull/7764))
- Add `eve add connection/attio` to connect Attio's hosted MCP server with Vercel Connect user OAuth, requiring approval for CRM writes. ([#7669](https://github.com/vercel/eve/pull/7669))
- Add `eve add connection/brightdata` to connect Bright Data's hosted MCP server with Vercel Connect user OAuth, scoped to `search_engine` and `web_fetch`. ([#7711](https://github.com/vercel/eve/pull/7711))
- Add `eve add connection/cloudflare` to connect Cloudflare's API MCP server with Vercel Connect user OAuth, requiring approval for every `execute` call. ([#7713](https://github.com/vercel/eve/pull/7713))
- Allow concurrent same-session `eve/extensions/git` (`git__gh`) GitHub API commands with matching credential scope to share one sandbox credential lease and run in parallel instead of serializing behind one another. ([#7307](https://github.com/vercel/eve/pull/7307))
- Add `eve add connection/fireflies` to connect Fireflies' hosted MCP server with Vercel Connect user OAuth, requiring approval for meeting changes, uploads, and Fred sessions. ([#7672](https://github.com/vercel/eve/pull/7672))
- Add `eve add connection/gitlab` to connect GitLab's MCP server with Vercel Connect user OAuth, requiring approval for every tool that GitLab does not mark read-only. ([#7714](https://github.com/vercel/eve/pull/7714))
- Arm the schedules of a bundle the deployment serves for another agent under the deployment's own.
  A request that the compiled-artifacts override sends to another agent's bundle now resolves that bundle's schedule collections from the deployment's own artifacts, matched by name, so the `schedule__*` tools arm timers whose deliveries the deployment receives. Before, they armed timers on a queue only the other agent's own deployment reads, and every delivery was dropped. A collection the deployment does not mount is left out of the bundle.
  The compiled-artifacts cache key now includes the host's version, a collection takes its named scope from the host's definition, and deleting a one-time Vercel schedule that is being dispatched (409 `schedule_single_at_passed`) counts as already deleted. ([#7571](https://github.com/vercel/eve/pull/7571))
- Add `eve add connection/incident-io` to connect incident.io's remote MCP server with Vercel Connect user OAuth, requiring approval for incident, on-call, status page, and workflow changes. ([#7715](https://github.com/vercel/eve/pull/7715))
- Add `eve add connection/jira` to connect Jira and Confluence through Atlassian's remote MCP server with Vercel Connect user OAuth, requiring approval for writes and Rovo-credit tools. ([#7668](https://github.com/vercel/eve/pull/7668))
- Overlap instrumentation flushing with post-step teardown and run provider and OpenTelemetry flushes concurrently, flushing once per durable turn step instead of blocking after every model call. ([#7312](https://github.com/vercel/eve/pull/7312))
- Reduce per-turn runtime overhead by advancing session delivery stream cursors, caching lowered tool model schemas and envelope measurements, using Node native UTF-8/base64/SHA-256 fast paths when available, and avoiding redundant projection, dynamic-slot, and Immer proxy work across turns and tool steps. ([#7634](https://github.com/vercel/eve/pull/7634))
- Add `eve add connection/resend` to connect Resend's hosted MCP server with Vercel Connect user OAuth, requiring approval for sends and account changes. ([#7671](https://github.com/vercel/eve/pull/7671))
- Keep the agents one deployment serves apart.
  A session now belongs to the agent that started it, so a request that selects another agent cannot read, message or end it, and channel continuation tokens are scoped per served agent. The selected agent's own CORS policy is applied to its channel responses and preflights, and `/eve/v1/info` describes the selected agent instead of the deployment's own.
  A source can set `agentId` to name the agent it runs, so sessions and threads keep belonging to it when its files are republished under a new `materializationRef`. Child sessions carry the same agent as their parent. ([#7571](https://github.com/vercel/eve/pull/7571))
- Resume a session that a deployment serves for another agent on the files and schedule collections of the deployment that resumes it.
  The compiled-artifacts override's `materialize` may now return the source to load, and a recorded source with a materialization reference arms its schedules under the deployment's own collections when the deployment has a build of its own. Before, a session recorded under an earlier deployment could not hand off to a newer one, or kept arming its timers on a queue nothing reads. ([#7571](https://github.com/vercel/eve/pull/7571))
- Update the bundled Workflow runtime and worlds to Workflow 5.10.1 and enable speculative decisions by default.
  Updates `@workflow/core` to 5.10.1, `@workflow/errors` to 5.2.5, `@workflow/world` to 5.4.5, `@workflow/world-local` to 5.6.6, and `@workflow/world-vercel` to 5.10.1. Workflow runs started through `eve` now default to `allowSpeculativeDecisions: true` so sequential steps run ahead across open hooks instead of waiting for every intermediate event write; set `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` (or `"false"`) to disable speculative decisions.
  **Upgrade notes for self-hosted Postgres:** Upgrade `@workflow/world-postgres` to 5.6.3 and run `bootstrap` before deploying so migrations `0035` and `0036` apply and speculative decisions take effect on Postgres. For rolling deployments sharing a Postgres queue with older `eve` processes, deploy with `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` until every worker is running the new version. ([#7643](https://github.com/vercel/eve/pull/7643))

### Bug Fixes

- `read_file` and `edit_file` now stop reading files larger than 20 MiB and return an error that points to working on the file in the sandbox, instead of loading the whole file into memory.
  Attachment re-reads stop at the recorded size, the host sandbox streams file reads, and cancelling a Docker sandbox read stops `cat` inside the container. ([#7629](https://github.com/vercel/eve/pull/7629))
- Fix locked `ReadableStream` cancel errors and abort teardown races in `eve/client` message sends and event streams. ([#7679](https://github.com/vercel/eve/pull/7679))
- Avoid unnecessary GitHub sign-in prompts when a sandbox command fails but GitHub has not rejected the caller's credential. ([#7755](https://github.com/vercel/eve/pull/7755))
- Use POSIX `set -C` (`O_CREAT|O_EXCL`) instead of `mkdir` for `eve/extensions/git`'s sandbox credential lease lock so concurrent subagents sharing an Ubuntu 26.04 (`uutils/coreutils`) sandbox cannot both acquire the lock and clobber each other's GitHub network policy. ([#7746](https://github.com/vercel/eve/pull/7746))
- Isolate child `ctx.agent()` sessions and started local workflows from the parent in-process workflow step scope so child tools and hooks can use `defineState()`. ([#7786](https://github.com/vercel/eve/pull/7786))
- Preserve `defineState` updates written before a turn is cancelled mid-step so `turn.settled` hooks and subsequent turns observe them. ([#7780](https://github.com/vercel/eve/pull/7780))
- Stop compacting before every model call when a large system prompt and tool set leave little room for tool results.
  Automatic text compaction now clips the summary so the next tool step of the same size fits below the threshold, and it does not summarize a checkpoint again when that cannot shrink the history. When a single tool step is bigger than the room left for history, eve compacts as before instead of failing the turn.
  Thanks @justcarlson for reporting this in #6810. ([#6878](https://github.com/vercel/eve/pull/6878))
- The parent model now sees a task paused on a person's approval, question, sign-in or session-limit prompt as `waiting_on_person` in the `[Tasks]` note and in `eve__task_wait` results, and an interrupted wait no longer tells it to keep such a task. ([#7476](https://github.com/vercel/eve/pull/7476))
- Reloading a watched agent in `eve dev` now cancels any pending debounced reload timer before compiling so an explicit reload does not trigger a duplicate second compile. ([#7765](https://github.com/vercel/eve/pull/7765))
- Harden `eve` channels, CLI/setup/TUI, eval runners, OpenTelemetry tracing, framework adapters, and runtime channel resolution with bounded webhook/media reads, Slack retry and timeout fixes, atomic `.env` updates, unified non-interactive contracts, isolated eval reporters and deduplicated usage aggregation, browser-safe SvelteKit handles, and cloned resolved channels. ([#7696](https://github.com/vercel/eve/pull/7696))
- Harden sandbox network policy leases, pre-read size limits, and command timeouts in `@eve/self-improvement` and `@eve/agent-browser`, pin `@eve/video` manifest protocols and catalog-driven capabilities, replace unsafe casts and regex claim settlement in `@eve/board`, and embed built-in computer-use and git scripts as raw asset imports. ([#7695](https://github.com/vercel/eve/pull/7695))
- Forward `"background"` priority from `WorldActor` wake paths into `runCoreStep()` so foreground sends preempt queued background wakes without native async context. ([#7700](https://github.com/vercel/eve/pull/7700))

## 1.11.0

Released 2026-12-10 · [Compare with 1.10.0](https://github.com/vercel/eve/compare/eve%401.10.0...eve%401.11.0)

### Features

- Add open-ended AI Gateway model and reasoning selection to `agent({ models })` via `models: "*"` and callback resolvers `(selection, ctx) => ...`, plus standalone `reasoning` overrides on `ctx.agent()`. ([#7479](https://github.com/vercel/eve/pull/7479))
- Add app-defined custom data events (`data.emitted`) with `ctx.emitData()` in hooks and tools, server-side `Session.emitData()` and `sessions.emitData()`, live `onData` callbacks in `useEveAgent` and `SessionStore`, inline turn-scoped `data` message parts, and `data` / `latestData` selectors in `eve/events`. ([#7340](https://github.com/vercel/eve/pull/7340))
- When a dynamic resolver adds a deferred tool or subagent mid-session, eve now appends a short context message naming it so the model can search its exact name with `eve__search`. ([#7436](https://github.com/vercel/eve/pull/7436))
- Export `callGitHubApi` and its `GitHubApiRequest` input type from `eve/channels/github`, so tools, schedules, and routes can call the GitHub REST API with the channel's installation-token auth outside a channel handler.
  Thanks @iroiro147 for the original implementation in #621, and @natemcgrady and @nicholasio for the request in #351. ([#7299](https://github.com/vercel/eve/pull/7299))
- Set `modelOptions.gatewayAgentTag` to tag an agent's AI Gateway calls with `agent:<name>`, so AI Gateway can report spend per agent when several agents share a project.
  eve adds the tag after any `providerOptions.gateway.tags` you set, never duplicates it, and skips it when your tags already fill AI Gateway's limit of 10. It's off by default because AI Gateway bills each tag. ([#6600](https://github.com/vercel/eve/pull/6600))
- Set how long eve waits for an MCP connection to list its tools or events with the new `listingTimeoutMs` option on `defineMcpClientConnection`.
  The default stays 10 seconds, and values up to 120 seconds are accepted, so a server that cold-starts can finish answering `tools/list` or `events/list`. ([#7220](https://github.com/vercel/eve/pull/7220))
- Retire idle resumable tasks (declared subagents, built-in `agent` copies, and `serve` workflow tools) when a Workflow session moves to a new deployment, emitting `task.ended` with `reason: "deployment-handoff"`, ending the previous deployment's idle task runs, and preserving unread results and late usage accounting while keeping idle tasks alive across same-deployment compaction handoffs.
  Thanks @zackleman for reporting this and proposing the implementation plan in #5926. ([#7529](https://github.com/vercel/eve/pull/7529))
- Add `Session.reply()` to post literal text as the agent's reply on a session's channel without calling the model, recorded in session history so later turns see it. ([#7374](https://github.com/vercel/eve/pull/7374))
- Skip Workflow hook lookups for subscription events that no session is waiting for, and resume a matched hook with a single lookup.
  Call `setSubscriptionKeyIndex()` from `eve/experimental/workflow` with a shared store of the live subscription keys, such as a Redis set, so each container can drop an event for an unsubscribed key without a Workflow lookup. An index that is not ready, or that throws, falls back to the lookup. `emit` also accepts an array of inputs, and the index is asked about all of their keys in one call. The GitHub channel now ignores webhook event types it does not declare before parsing the body, and `experimental.subscriptions.requireRepo` skips the account-wide `{ owner }` scope when `onSubscribe` refuses subscriptions without a `repo`. ([#7532](https://github.com/vercel/eve/pull/7532))
- `eve add channel/web` no longer asks how to host Web Chat: it always deploys the app and agents as Vercel services.
  Rerunning the installer keeps an app that an earlier release set up to embed the agent. To run the generated app outside Vercel, follow the Next.js or TanStack Start guide. The `web-hosting` answer is no longer read. ([#6222](https://github.com/vercel/eve/pull/6222))
- Add the internal `@eve/core` session runner. ([#7407](https://github.com/vercel/eve/pull/7407))
- The private `@eve/core` runner now relays subagent approvals and questions to the parent session, adds `ctx.ask()` to builtin durable tools, and runs subagents in the background with `task_wait` and `task_cancel`.
  A child that pauses on an approval or a question no longer fails closed: the parent opens a matching request, `pending()` lists it, and `answer()` forwards the answer to the child and resumes the parent, including after the storage is reopened. A background task's requests also appear in `pending()`, and `cancel()` and `end()` stop the session's background tasks. ([#7452](https://github.com/vercel/eve/pull/7452))
- Speed up `eve dev` startup and hot-reload latency and prevent early requests made during startup from hanging. ([#7259](https://github.com/vercel/eve/pull/7259))
- Allow dynamic skill resolvers (`defineDynamic`) in `AgentSkillSpec` when compiling in-memory agents with `createAgent()`. ([#7547](https://github.com/vercel/eve/pull/7547))
- Update `eve/extensions/git` instructions to default repository clones to shallow single-branch checkouts (`--depth=1 --single-branch`), fetch additional branches on demand with `git fetch origin <branch>`, refresh existing checkouts with `git fetch`, and prefer `gh api` / `gh search code` for small read-only lookups. ([#7420](https://github.com/vercel/eve/pull/7420))
- Reduce `gh-signed-commit` network round trips by resolving branch and base refs in a single GraphQL query and passing `--no-tags` when syncing the local checkout. ([#7429](https://github.com/vercel/eve/pull/7429))
- Singleflight concurrent in-flight Connect GitHub App installation token requests for identical `(connector, owner, repository, permissions)` scopes in `eve/extensions/git`. ([#7421](https://github.com/vercel/eve/pull/7421))
- Recover embedded session streams after worker crashes while streaming model progress live to followers, expose the pre-commit view to fenced actor observers, and honor cancellation and steering across replicas. ([#7462](https://github.com/vercel/eve/pull/7462))
- Apply nested blockquote and list indentation prefixes in a single top-down pass inside `convertHtmlToMarkdown`, eliminating repeated multi-megabyte line splits on deeply nested HTML. ([#7523](https://github.com/vercel/eve/pull/7523))
- The private `@eve/core` runner no longer imports Node built-ins, so it bundles for browsers, Web Workers, and Cloudflare Workers without Node polyfills.
  On Node, Bun, Deno, Vercel Edge, and Cloudflare Workers (`nodejs_compat`), context isolation uses native `AsyncLocalStorage` (or TC39 `AsyncContext` when present). In browsers without native `AsyncContext`, overlapping async context scopes are not isolated; concurrent browser usage requires `AsyncContext` support. SQLite storage moved to `@eve/core/sqlite`. ([#7448](https://github.com/vercel/eve/pull/7448))
- Reduce `eve dev` first-turn latency by resuming the live stream immediately after history catch-up, while retaining backoff for unexpected disconnects. ([#7438](https://github.com/vercel/eve/pull/7438))
- Remove unused internal helper modules and relocate internal TUI and workflow test utilities out of production source. ([#7546](https://github.com/vercel/eve/pull/7546))
- Run intermediate Slack thread status updates in the background with latest-wins coalescing so rapid tool calls and reasoning updates no longer block stream processing or queue redundant `assistant.threads.setStatus` requests. ([#7454](https://github.com/vercel/eve/pull/7454))
- Skip the redundant `realpath` command in `write_file` on Vercel sandboxes by resolving the canonical path in the existing pre-write probe and uploading directly via an internal canonical-path write fast path. ([#7379](https://github.com/vercel/eve/pull/7379))

### Bug Fixes

- Preserve scoped context values across `contextStorage.run()` and reuse a shared empty `HostPorts` sentinel in `runCoreStep()` so browser-bundled `@eve/core` sessions execute cleanly without native `AsyncLocalStorage`. ([#7502](https://github.com/vercel/eve/pull/7502))
- Suspend outer fallback context scopes during awaited `@eve/core` subagent delivery so synchronous subagents execute cleanly in browser runtimes without native `AsyncLocalStorage`, and accept an injectable `now` clock on `LocalRuntimeOptions`. ([#7507](https://github.com/vercel/eve/pull/7507))
- Record the usage a provider reports when a turn is cancelled mid-generation, so `usage.recorded` and the cancelled turn's usage include the interrupted model call.
  Thanks @0xbhvn for reporting this in #952. ([#7478](https://github.com/vercel/eve/pull/7478))
- Close a provider-executed tool call that never got a result even when no local tool call shares its assistant response, so a session whose gateway `web_search` call lost its result recovers on the next message instead of failing every later turn with `tool_use ids were found without tool_result blocks`. ([#7457](https://github.com/vercel/eve/pull/7457))
- Keep the session usage limit, the output-token cap, and durable sleeps correct when a number is `NaN`, infinite, or negative.
  A provider that reported a `NaN`, infinite, or negative token count or cost could lower or blank the usage ledger, so `limits.sessionUsage` stopped firing; eve now counts such a reading as unreported and treats a ledger it cannot read as over the limit. The same reading no longer triggers a compaction or sends a `NaN` output-token cap, `ctx.sleep()` in a durable tool rejects a non-finite duration instead of arming an alarm that is always due, and a continuation whose wake time is `NaN` resumes instead of waiting forever. ([#7450](https://github.com/vercel/eve/pull/7450))
- Claim channel aliases before the stable session inbox during handoffs, keep deferred timeout startup failures from aborting an in-flight prewarm handoff, and handle force-claimed aliases without failing the session with `HookConflictError`. ([#7472](https://github.com/vercel/eve/pull/7472))
- One-time schedules in `eve dev` and `inMemoryScheduleProvider` now read `at` in the schedule's timezone, so short delays no longer complete immediately on machines ahead of UTC.
  The in-memory provider used to parse `at` in the process's local timezone and ignore `timezone`, which marked a schedule due in a minute as already completed and made invoking it fail. ([#6861](https://github.com/vercel/eve/pull/6861))
- Record tool calls the AI SDK rejects, such as calls to an unknown tool or with input that fails the tool's schema, as `call.requested` with an `inputError` followed by a failed `call.settled`, instead of leaving them out of the session stream.
  Malformed JSON gets a fixed error message without the parser's input excerpt. Schema errors report validation issues' paths and messages, capped at 500 characters. Eval `toolCalls` and tool-call assertions exclude calls rejected for invalid input; those calls remain visible in the session stream.
  Sources: #665 and #542. ([#7300](https://github.com/vercel/eve/pull/7300))
- `eve/server` session access now works under `eve dev` and in standalone Workflow deployments: `sessions.attach().stream()`, `sessions.end()`, and `sessions.prewarm()` use the local host when installed and otherwise load the Workflow runtime on demand.
  Following a live stream includes older session events, in-process shutdown purges zero-retention transcripts, SQLite matches session prefixes case-sensitively, and sandbox output names a full-output file only when that file is retained. ([#7404](https://github.com/vercel/eve/pull/7404))
- Wrap recalled memory messages in `<recalled_memory slot="…">…</recalled_memory>` tags and return structured confirmation results from `fileMemory()`'s `save_memory` and `remove_memory` tools.
  Recalled memory is placed directly before the turn's user message, so providers that merge consecutive user messages could blend recalled entries into the user's message when a provider emitted no closing marker; closing `</recalled_memory` sequences inside recalled text are escaped. `save_memory` now returns `{ status: "saved" | "already_saved", index, text }` and `remove_memory` returns `{ status: "removed", index, text }` or `{ status: "not_found", index }` instead of returning nothing. ([#7530](https://github.com/vercel/eve/pull/7530))
- Enforce `recordInputs` in memory tracing, validate Next.js `EVE_BASE_URL` consistently, and exclude test-only `*.fixtures.ts` files from published `dist/` artifacts. ([#7588](https://github.com/vercel/eve/pull/7588))
- Start the `withEve` dev server on Node.js when Next.js runs under `bun --bun`, so `bun --bun next dev` serves the agent instead of the dev server exiting at startup.
  The eve CLI now also fails with a clear message when Bun runs it directly. Thanks @haydenbleasel for reporting this in #101. ([#7477](https://github.com/vercel/eve/pull/7477))
- Restore Corepack in the default Node.js 26 sandbox image so `prepare` callbacks and registry-add can install dependencies with a repository's pinned pnpm version.
  Thanks @leo-bask for reporting this in #6591. ([#7255](https://github.com/vercel/eve/pull/7255))
- Preserve terminal `SessionNotActiveError` states across subsequent stream disconnects and recognize Chromium's `TypeError: network error` as a retryable stream disconnect so web-chat prompts stay disabled after a session ends outside eve. ([#7611](https://github.com/vercel/eve/pull/7611))
- Retry transient Vercel deployment lookup failures during remote auth verification and warn in `eve eval --url` when verification fails instead of falling back silently. ([#7481](https://github.com/vercel/eve/pull/7481))
- A session started by a schedule can now wait for approval or input after a person sends it a message.
  Such a turn failed with "This session cannot request human input". Only the turn that a dynamic schedule occurrence starts is unattended. ([#7417](https://github.com/vercel/eve/pull/7417))
- Share the app's installed `@opentelemetry/api` package across eve's tracing runtime and OpenTelemetry pipeline instead of colliding with eve's vendored copy, so apps using `@opentelemetry/api` 1.10 (OpenTelemetry JS SDK 3) start and record telemetry cleanly.
  Thanks @ahcarpenter for reporting this in #6934. ([#7175](https://github.com/vercel/eve/pull/7175))
- Read attachments in Slack Connect channels by filling Slack's file stubs with `files.info` before downloading them.
  Thanks @br-schneider for reporting the stub behaviour in #7149. ([#7315](https://github.com/vercel/eve/pull/7315))
- Stop subagent tasks that are waiting on an unanswered approval, question, sign-in, or budget prompt when the turn's person sends a non-matching follow-up message, withdrawing the prompt (`superseded-by-message`) so the parent turn can settle, hand off across deployments, and expire normally. ([#7456](https://github.com/vercel/eve/pull/7456))
- Retry short Vercel Sandbox `429` vCPU allocation rate-limit bursts inline (parsing `Retry: wait about N second(s)` hints when `Retry-After` headers are absent) before escalating to `RetryableError`, and retry transient `EPERM`/`EBUSY` rename collisions in the authored-module cache. ([#7569](https://github.com/vercel/eve/pull/7569))

## 1.10.0

Released 2026-12-07 · [Compare with 1.9.0](https://github.com/vercel/eve/compare/eve%401.9.0...eve%401.10.0)

### Features

- Name the finish reason when the compaction model returns an empty summary, and say when it ran out of output tokens before writing any text. `ctx.call()` in a compaction strategy now also returns `finishReason`. ([#7410](https://github.com/vercel/eve/pull/7410))
- Add `--session <id>` to `eve remote connect`, return `404` for unknown in-process session streams, remove the no-op `--resume` flag from `eve dev`, and restore `eve dev` default port resolution (`$PORT`, then `2000`).
  Since `eve dev` runs sessions in memory, use `eve build` and `eve start` (with `eve remote connect --url <url> --session <id>`) for local durable session recovery. Thanks @ruizemanuel for reporting #7282 and #7293. ([#7355](https://github.com/vercel/eve/pull/7355))
- `JustBashSandbox.environment()` now accepts `python: true` and `javascript: true` to enable just-bash's bundled `python3` and `js-exec` commands in template preparation and live sessions.
  Thanks @arimxyer for the original implementation in #607 and the upstream fix in vercel-labs/just-bash#284, @komly for asking that preparation get the same interpreters, and @KingAmo for the diagnosis and workaround in #431. ([#7289](https://github.com/vercel/eve/pull/7289))
- Mount the `eve dev` terminal UI immediately while local discovery and compilation run in the background, and defer heavy `ai`, `zod`, and harness imports until needed. ([#7320](https://github.com/vercel/eve/pull/7320))
- Cache discovered MCP tool schemas in memory and in durable session state so `eve__search` avoids re-listing unchanged servers and MCP tool calls skip `tools/list` when the tool schema is already known. ([#7068](https://github.com/vercel/eve/pull/7068))
- List `connection/dataforseo` in the integrations gallery with its HTTP Basic authentication setup and mark. ([#7309](https://github.com/vercel/eve/pull/7309))
- Add `eve add connection/exa` to connect Exa's hosted MCP server with Vercel Connect user OAuth scoped to `web_search_exa` and `web_fetch_exa`. ([#7311](https://github.com/vercel/eve/pull/7311))
- Add `eve add channel/chat-sdk-inkbox` to receive and reply to Inkbox email, SMS/MMS, iMessage, Slack, and post-call follow-up conversations through the Chat SDK channel. ([#7304](https://github.com/vercel/eve/pull/7304))
- Add `eve add connection/inkbox` to connect Inkbox's hosted MCP server with Vercel Connect user OAuth and an approval boundary for outbound tools. ([#7303](https://github.com/vercel/eve/pull/7303))
- Pool warm MCP clients and sandbox connections across steps and turns by `(sessionId, auth)` with idle eviction, so follow-up steps and turns skip repeated MCP handshakes and sandbox resume lookups on warm workers. ([#7072](https://github.com/vercel/eve/pull/7072))
- Speculatively pre-warm session sandboxes, connection clients, and OAuth tokens as soon as a tool call begins streaming (`tool-input-start` or the `"name"` delta of `eve__tool`).
  Built-in sandbox tools (`bash`, `read_file`, `edit_file`, `write_file`, `glob`, `grep`), `@eve/git`'s `gh` tool, and MCP and OpenAPI connection tools overlap resource initialization with model argument streaming without executing any tool early or changing any public API. ([#7071](https://github.com/vercel/eve/pull/7071))

### Bug Fixes

- Limit every eve channel session route to the session's members, and add `eveChannel({ sessionAccess })` to admit other callers.
  A session's members are the principals recorded when it was created (the route-auth caller, the principal `onMessage` chose, and any forwarded principal from a trusted forwarder). Stream, descendant stream, subagent stream, send, answer, prepare, cancel, compact, clear, end, reset, and stub routes now answer any other caller the way they answer a session that doesn't exist. Callers `localDev()` admits and the deployment's own `vercelOidc()` `runtime` principal still use every session.
  Migration: sending a message no longer lets a caller use a session it did not create. If people answer approvals or share sessions across teammates, or tooling such as `eve eval --url` (which authenticates with a development `service` token) watches sessions that other channels or schedules start, return `true` for those callers from `sessionAccess`. Sessions created before this release stay open to every authenticated caller until they age out. ([#7345](https://github.com/vercel/eve/pull/7345))
- Redact the AI SDK's `ai.prompt.messages`, `ai.request.text`, and `ai.decision.*` span attributes from destinations that declined inputs or outputs, instead of exporting them. ([#7210](https://github.com/vercel/eve/pull/7210))
- Clarify that subscribing to the same event with the same input reuses an existing subscription only within the same session.
  Thanks @ruiconti for reporting this in #4911. ([#7257](https://github.com/vercel/eve/pull/7257))
- Turn model reasoning off for compaction summary calls, which no longer run with the provider's default thinking and spend far fewer output tokens. ([#7381](https://github.com/vercel/eve/pull/7381))
- Fall back to directly cancelling a workflow run when replay cannot release its command inbox for session reset. ([#2878](https://github.com/vercel/eve/pull/2878))
- Stop brokered `gh` and `git` commands in `eve/extensions/git` from exposing their credential placeholder through the sandbox's lease lock file or temporary path names.
  Each command now generates separate random values for its placeholder token, lease lock owner, `GH_CONFIG_DIR`, and PR body file, and creates `GH_CONFIG_DIR` with `mkdir -m 0700` so an existing path is not reused. The placeholder is still present in the process environment, and the `api.github.com` lease rule has no path restriction, so anyone running as the sandbox user who reads the placeholder gets the token's full scope for the duration of the lease. ([#7344](https://github.com/vercel/eve/pull/7344))
- Ignore repeated answers to an already-settled interaction while another approval or sign-in is open instead of converting them into a steering message that withdraws the open request.
  Thanks @gshost1 for reporting this in #6267. ([#7377](https://github.com/vercel/eve/pull/7377))
- Fix Claude requests through AI Gateway that fail when a local tool call is followed by provider-executed tool results and later output in the same step. ([#7412](https://github.com/vercel/eve/pull/7412))
- `localDev()` on `eve dev` now refuses callers on other machines that reach it through the development proxy of `withEve` or the eve Vite, Nuxt, TanStack Start, and SvelteKit integrations, including when `EVE_BASE_URL` points an integration at an `eve dev` you started.
  The eve Vite, TanStack Start, SvelteKit, and Nuxt dev servers also stop serving the project's `.eve` directory, which holds local session history, logs, traces, and uploaded attachments, while keeping Vite's default denied files. ([#7343](https://github.com/vercel/eve/pull/7343))
- Retry turns with `outputSchema` up to two times when the model responds in prose without calling `eve__reply`, instead of failing immediately with `OUTPUT_SCHEMA_NOT_FULFILLED`.
  Thanks @dohooo for reporting this in #6013. ([#7376](https://github.com/vercel/eve/pull/7376))
- Reopen a running step's abort stream with backoff after a transport EOF or error so later cancellations still reach long-running tool calls and model streams.
  Thanks @soria-clawd-bot for reporting this in #6707. ([#7305](https://github.com/vercel/eve/pull/7305))
- Sessions no longer end permanently when a model provider rejects an image, such as Anthropic's 3000-pixel limit on requests with more than 20 images.
  eve retries the step once with each image already in the conversation replaced by a text note that names it, and keeps those notes in history so later turns don't repeat the rejection. Images attached afterwards still reach the model, and compaction calls retry the same way. ([#6494](https://github.com/vercel/eve/pull/6494))
- Fix `respond()` hanging on already-settled relayed or budget interactions (including channel payloads carrying extra metadata such as Slack button state) and prevent `turn.paused` from settling a delivery early while a task-owned relayed response is still awaiting child admission.
  Thanks @gmstevenson for reporting this in #6523. ([#7382](https://github.com/vercel/eve/pull/7382))
- Relay a subagent's prompts about the call that resumed its task, so a task resumed by `taskId` in a later turn no longer fails the session under `eve dev`.
  Thanks @ffbdm for reporting this in #5736. ([#7247](https://github.com/vercel/eve/pull/7247))
- Fix deployed turns failing when `eve/extensions/self-modification/remote` is mounted, because its `modify` subagent set an `approval` that dynamic subagents cannot select.
  The subagent now withholds itself while other people's messages steer the turn (`steeredBy` is set), and `publish` and `registry_add` keep their own `steered()` approval. Thanks @nicklausroach for reporting this and proposing the fix in #7215. ([#7223](https://github.com/vercel/eve/pull/7223))
- Teams cards with more than six options now show a choice set instead of dropping the extra buttons. ([#7213](https://github.com/vercel/eve/pull/7213))
- Log a warning when `teamsChannel` drops a card submission because `onMessage` is customized and `onAnswers` is not, instead of dropping it silently. ([#7211](https://github.com/vercel/eve/pull/7211))
- Telegram group mentions, replies, and button presses now share one session per chat or forum topic.
  Each sign-in is private to its requester, and replies and button presses on proactive messages can still reach an explicitly targeted session. Existing message-anchored group sessions are not resumed automatically.
  Thanks @Lukavyi for reporting this in #874 and proposing the original implementation in #3020. ([#7258](https://github.com/vercel/eve/pull/7258))

## 1.9.0

Released 2026-12-04 · [Compare with 1.8.0](https://github.com/vercel/eve/compare/eve%401.8.0...eve%401.9.0)

### Features

- `gh-signed-commit` in `eve/extensions/git` can now merge branches with verified commits, through GitHub with `--merge <ref>` or by publishing a merge you resolved locally.
  `--merge <ref>` merges on GitHub, even without a clone or in a shallow one. After `git merge` and conflict resolution, `gh-signed-commit` publishes a real two-parent merge for app and user tokens alike, and moves the branch only to the finished, verified resolution. ([#7279](https://github.com/vercel/eve/pull/7279))
- Cold starts no longer load the Vercel CLI credential reader that the bundled OIDC client only needs when refreshing a local development token. ([#6710](https://github.com/vercel/eve/pull/6710))

## 1.8.0

Released 2026-12-03 · [Compare with 1.7.0](https://github.com/vercel/eve/compare/eve%401.7.0...eve%401.8.0)

### Features

- Add `state` and `adapter` options to `linqChannel` and `photonIMessageChannel`, so a channel can use a durable Chat SDK state adapter and wrap or replace the adapter eve builds. ([#6859](https://github.com/vercel/eve/pull/6859))
- Add `createEveHandle()` to proxy eve requests through a SvelteKit app's own origin in non-Vercel production.
  The hook supports a single `agent/` at `/eve/v1/**` and named `agents/` workspace routes at `/eve/<name>/v1/**`. Configure `agents` to forward each named route to a separate server, or use `origin` or `EVE_SVELTEKIT_PRODUCTION_ORIGIN` for a shared upstream host. The default server is `http://127.0.0.1:4274`, configurable with `EVE_SVELTEKIT_PRODUCTION_PORT`.
  Streaming, cancellation, redirects, and cookies are preserved, while hop-by-hop and stale decoded-response headers are removed. Start and manage the eve servers separately; Vercel service routing does not need this hook. ([#5327](https://github.com/vercel/eve/pull/5327))
- `teamsChannel` `onMessage` hooks can now call `ctx.send()`, `ctx.respond()`, `ctx.cancel()`, `ctx.compact()`, `ctx.clear()`, `ctx.end()`, and `ctx.resolveSession()` on the message's chat or thread, matching Slack message hooks.
  This lets a Teams app handle reset commands such as `/new` or `/clear` directly from `onMessage`, including in personal chats, which keep one long-lived session. ([#7222](https://github.com/vercel/eve/pull/7222))
- Keep eve error codes such as `MODEL_CALL_FAILED` on failed turn and model attempt spans even when error details are redacted.
  Instrumentation providers can read `errorCode` on `turn.settled`, `session.ended`, `model.settled`, and `model.retried` events without recording outputs. Agent Runs also passes a failed parent's error code to the open spans it closes. ([#6643](https://github.com/vercel/eve/pull/6643))
- `VercelSandbox.environment()` and `open()` accept `credentials`, Vercel Sandbox's managed credentials.
  Set `credentials: { npm: true }` on the environment so `prepare` and every session can install the team's private npm packages without the token entering the sandbox. ([#7240](https://github.com/vercel/eve/pull/7240))
- Add an optional `{ persist?: boolean }` option to `VercelSandboxSession.setNetworkPolicy()` so short-lived credential leases can update only the running VM without issuing a persistent sandbox metadata update. ([#7030](https://github.com/vercel/eve/pull/7030))
- Reduce per-step CPU and allocation by passing frozen session state and context by reference instead of deep-cloning them on every step, while keeping channel state, `defineState()` values, and resumed tool inputs editable. ([#7254](https://github.com/vercel/eve/pull/7254))
- Parallelize dynamic skill sandbox removals and batch skill file writes into one `writeFiles()` call. ([#6929](https://github.com/vercel/eve/pull/6929))
- Reduce sandbox RPC overhead in `eve/extensions/git` by overlapping sandbox lookup with Connect token resolution, collapsing repository-root validation into one command, and folding temporary directory cleanup into lease release. ([#7029](https://github.com/vercel/eve/pull/7029))
- Include experimental connection event receivers in the agent build summary, with their HTTP method and public path.
  Dashboards can identify event-enabled connections without inspecting runtime subscriptions. ([#4500](https://github.com/vercel/eve/pull/4500))
- Reduce per-step CPU and allocation on long sessions by caching token estimates for frozen messages, copying history for compaction only when a strategy reads it, and reusing frozen session state when computing step deltas. ([#7241](https://github.com/vercel/eve/pull/7241))
- Deduplicate concurrent `ctx.getToken()` calls for the same auth scope and principal within a step. ([#6924](https://github.com/vercel/eve/pull/6924))
- Local subagents start with fewer workflow steps, sessions arm their idle timeout once they first park, and completed subagents notify their caller alongside closing the stream. ([#6883](https://github.com/vercel/eve/pull/6883))
- Subagent and workflow tool runs create fewer durable hooks and reuse one local reply hook across sequential turns. ([#6882](https://github.com/vercel/eve/pull/6882))
- Add `eve add connection/upstash` to connect Upstash's hosted MCP server to your agent with Vercel Connect user OAuth. ([#4082](https://github.com/vercel/eve/pull/4082))

### Bug Fixes

- Fix `computer_use` scrolling, which always failed because the desktop driver didn't get the pointer position, accept key names such as `Page_Down`, `page_down`, and `ArrowDown`, and wait up to 30 seconds for the desktop to start in a new sandbox.
  The fix also exports `COMPUTER_USE_REVALIDATION_KEY` from `eve/extensions/computer-use/sandbox`, as its README documents, and changes it, so prepared sandbox templates that include it rebuild with the fixed driver. ([#6379](https://github.com/vercel/eve/pull/6379))
- Anthropic model calls whose history ends on an assistant message, for example after answering an approval, now send a transient `Continue.` user message so Anthropic no longer rejects the turn for lacking assistant prefill support. ([#4802](https://github.com/vercel/eve/pull/4802))
- Tool and schedule schemas now accept callable Standard Schema implementations such as ArkType types. ([#4800](https://github.com/vercel/eve/pull/4800))
- Preserve the actionable Streamable HTTP initialization error when an MCP server rejects the legacy SSE fallback. ([#2047](https://github.com/vercel/eve/pull/2047))
- Show a neutral sign-in callback receipt page instead of claiming authorization succeeded before the connection provider checks the result. ([#4993](https://github.com/vercel/eve/pull/4993))
- Channel routes and WebSocket upgrades now return HTTP 400 for malformed percent escapes in path parameters. ([#5531](https://github.com/vercel/eve/pull/5531))
- Skill discovery now follows symlinks for flat Markdown skills, skill package directories, package `SKILL.md` files, and package resource directories. ([#1147](https://github.com/vercel/eve/pull/1147))
- Use the workspace skills directory instead of `/.agents/skills` when the sandbox reports `$HOME` as `/`. ([#2841](https://github.com/vercel/eve/pull/2841))
- Include a runnable `eve init my-agent` command and cap listed entries when `eve init` targets a non-empty directory. ([#1104](https://github.com/vercel/eve/pull/1104))
- A GitHub quote reply to an approval or question prompt, followed by `@botName Approve` or an option, now answers it using the typed text outside the quote, and mentions only inside a quote no longer start a turn. ([#4601](https://github.com/vercel/eve/pull/4601))
- MCP tool calls now report the connection name and URL origin when the server response can't be parsed, instead of surfacing an opaque "Failed to parse server response" transport error. ([#2728](https://github.com/vercel/eve/pull/2728))
- Vercel access-denied messages now name the team you can't access. ([#793](https://github.com/vercel/eve/pull/793))
- Match connection prompts, tool approvals, and attachments in the Next.js starter to the existing neutral chat styling.
  Long authorization labels and approval actions now wrap on narrow screens. ([#3140](https://github.com/vercel/eve/pull/3140))
- Advertise capability-word search for deferred catalog entries without a namespace. ([#4662](https://github.com/vercel/eve/pull/4662))
- Slack questions now render as radio buttons, or a select menu past six options, when their options don't fit card buttons: more than three options, labels longer than a button shows, or option descriptions. ([#5134](https://github.com/vercel/eve/pull/5134))
- Slack now removes the private sign-in prompt when you click its Connect button, so it no longer lingers after you sign in.
  Prompts that show a confirmation code or instructions stay visible so you can still read them. ([#4914](https://github.com/vercel/eve/pull/4914))
- Style the built-in Approve and Deny options as primary and danger, so Slack, Teams, Discord, and custom channels render Deny as a destructive action. ([#7221](https://github.com/vercel/eve/pull/7221))
- Teams' default auth now includes the conversation's `service_url` attribute, the Bot Framework service URL of the conversation the message came from. ([#5379](https://github.com/vercel/eve/pull/5379))
- Avoid caching token estimates for frozen values with functions, getters, or `toJSON` methods, respect `toJSON` on arrays, and preserve own `__proto__` keys when measuring token estimates for plain records. ([#7252](https://github.com/vercel/eve/pull/7252))
- Clarify that tasks should wait for requested results rather than sending an interim confirmation. ([#4664](https://github.com/vercel/eve/pull/4664))
- Show the curated message and remedy for recognized model-call failures in the web chat template instead of always displaying the generic unavailability fallback. ([#4958](https://github.com/vercel/eve/pull/4958))
- Prevent generated web chats from replacing the same session URL on every cursor update, avoiding browser History API rate limits during streaming. ([#5448](https://github.com/vercel/eve/pull/5448))
- `withEve` now writes `.vercel/output/config.json` only during `next build`, with only eve's own routes.
  Routes from Next.js or an earlier build are no longer carried forward and appended a second time, and loading `next.config` outside the build (such as `next start` before `vercel deploy --prebuilt`) leaves the finished output untouched. ([#4751](https://github.com/vercel/eve/pull/4751))
- Update the bundled Workflow runtime and worlds to the Workflow 5.9.0 release.
  Workflow 5.9.0 retains the workflow VM across steps taking custom-serialized arguments, reduces replay memory for frozen state, reuses Vercel World stream WebSockets across consecutive steps, improves retry handling on transient World errors and spec 9+ in-band writes, and fixes hook force-claim replay divergence and non-serializable error failures. With `@workflow/world-postgres` 5.5.3, run `bootstrap` before deploying the upgrade if upgrading a database created before 5.0 so migration 0034 runs. ([#7256](https://github.com/vercel/eve/pull/7256))

## 1.7.0

Released 2026-12-03 · [Compare with 1.6.1](https://github.com/vercel/eve/compare/eve%401.6.1...eve%401.7.0)

### Features

- The Braintrust reporter now logs each eval's token usage and cost as Braintrust metrics.
  Rows include `prompt_tokens`, `completion_tokens`, `tokens`, `prompt_cached_tokens`, and `prompt_cache_creation_tokens` when the eval recorded usage, plus `estimated_cost` when every counted session reported a cost. Row metadata lists the eval's models under `eveModels` and each session's models and usage under `eveSessions`. `braintrustReporter` also accepts `metadata`, `tags`, `repoInfo`, and `cwd` options for the experiment. ([#6860](https://github.com/vercel/eve/pull/6860))
- Set `experimental.compaction` in `agent.ts` to replace how eve compacts the history.
  The API is experimental and can change in any release.
  `eve/experimental/compaction` exports `defaultCompaction()`, eve's default compaction, `textCompaction()` and `withoutInjected()`. A strategy is one function `(ctx, below)` that eve asks before every model call, and when a client calls `session.compact()`. It reads `ctx.history`, `ctx.tokens`, `ctx.requested` and `ctx.overflow`, decides whether the history is due, and returns the history to keep, or `undefined` to keep it. It can rewrite the history with `ctx.call()` model calls. `below()` runs eve's own compaction with the agent's `compaction` options, so a strategy can fall back to it when it fails. A request the provider rejects as too long compacts and retries once, with or without a strategy; a strategy sees it as `ctx.overflow`. ([#6806](https://github.com/vercel/eve/pull/6806))
- OpenAI Responses models, `openai/` on AI Gateway included, now compact on OpenAI.
  eve keeps OpenAI's encrypted record as the history, not a text summary, and falls back to a summary with a warning if the call fails. `defaultCompaction()` does this, so `below()` does too. Set `compaction.model`, or use `textCompaction()`, to keep text summaries.
  `ctx.call()` takes `tools` and `promptCache` options, so a strategy can send the turn's tools and reuse the turn's prompt cache. ([#6811](https://github.com/vercel/eve/pull/6811))
- Slack apps can now handle their own Block Kit modals with `onView`: a `"submit"` event carries the submitted values and can return field errors or a replacement view, and a `"close"` event reports a person closing the modal.
  Before this, `slackChannel` closed custom modals without delivering their data. Submission responses use Chat SDK's modal response actions. Existing `onInteraction` handlers and eve's **Type your answer** modal are unchanged.
  Thanks @benpankow for the interaction design in #2922 that this builds on. ([#6361](https://github.com/vercel/eve/pull/6361))
- Read a scope's `catalog.json` once per custom skills lookup, deduplicate version reads when listing summaries, and memoize turn skills across steps through `ctx.memo` so multi-step turns avoid redundant storage round-trips. ([#7093](https://github.com/vercel/eve/pull/7093))

### Bug Fixes

- Preserve Anthropic provider-executed tool calls and results in place when the same assistant response also invokes local tools, so signed thinking blocks stay valid and encrypted search results replay properly on the next step.
  Thanks @JeffreyLind3 for reporting this in #6428 and @wasimxyz for confirming the AI Gateway replay behavior. ([#7131](https://github.com/vercel/eve/pull/7131))
- Stop treating `clientContext` on an approval answer as queued turn input that schedules extra model steps or keeps parked turns spinning, while still applying it to later model calls in the same turn and clearing it when the turn settles.
  Thanks @warmwind for reporting this in #4507. ([#7155](https://github.com/vercel/eve/pull/7155))
- Ask for approval before running a call resumed after a connection sign-in when its approval policy now requires a person, instead of running it unapproved. ([#7022](https://github.com/vercel/eve/pull/7022))
- Write new authored-module cache files atomically via a temporary file and rename so parallel processes such as `eve eval` never import an empty or half-written bundle.
  Thanks @jtmthf for reporting this in #6566. ([#7103](https://github.com/vercel/eve/pull/7103))
- Support named and namespace imports from external CommonJS packages (such as `lodash`) whose exports Node cannot statically analyze when evaluating authored modules during `eve build` and `eve dev`.
  Thanks @mmahalwy for reporting this in #6143. ([#7130](https://github.com/vercel/eve/pull/7130))
- Detach local Workflow loopback queue deliveries from the caller's active OpenTelemetry span so instrumented `fetch` calls no longer emit `Operation attempted on ended Span` warnings after the enqueueing request ends.
  Thanks @tejasnafde for reporting this in #776. ([#7169](https://github.com/vercel/eve/pull/7169))
- Classify missing AI Gateway credentials in `eve dev` as `gateway-auth-missing-credentials` without retrying instead of reporting a generic `/login` reconnection error.
  Thanks @chrisohalloran for reporting this in #6574. ([#7113](https://github.com/vercel/eve/pull/7113))
- Client projections and session folds now discard content parts and replies from model runs settled as `abandoned`, so retried model attempts do not leave duplicate reasoning or stale text in messages or transcripts.
  Thanks @xiaok for reporting this in #5896. ([#7183](https://github.com/vercel/eve/pull/7183))
- Match settled calls to tools returned by `defineDynamic()` in `toolResultFrom()`.
  Thanks @carlosraphael for reporting this in #6970. ([#7098](https://github.com/vercel/eve/pull/7098))
- Improve `eve init` discoverability and reliability: direct new projects to run `eve init <name> --non-interactive` first in the package description, README, CLI help, and docs; allow `eve init` to run from directories whose `package.json` already depends on `eve` without agent files; and fall back to `npm` when `pnpm` is unavailable and no package manager is specified. ([#7034](https://github.com/vercel/eve/pull/7034))
- Bind mounted extension configuration for `"use step"` helpers even when `defineExtension` shares a module with other extension entries or is re-exported from a build chunk, instead of falling back to schema defaults.
  Thanks @carlosraphael for reporting this in #6943. ([#7124](https://github.com/vercel/eve/pull/7124))
- Keep installed ES module packages external during compile-time authored-module loading when they are imported through workspace source outside the entry package root, avoiding redundant bundling and re-evaluation across mounted extension modules.
  Thanks @dretanacr for reporting this in #6573. ([#7177](https://github.com/vercel/eve/pull/7177))
- Record `$eve.*` usage attributes when a model step fails or is interrupted after spending tokens, including when automatic compaction rejects a blank summary call.
  Thanks @benpankow for reporting this in #4548. ([#7150](https://github.com/vercel/eve/pull/7150))
- `installCodeTooling()` and the `eve-git` sandbox image now require GitHub CLI 2.82.1 or newer and install `gh` from GitHub's official apt repository instead of Ubuntu's outdated 2.46.0 package.
  Preparation now upgrades or rejects outdated `/usr/bin/gh` binaries so `gh pr edit` no longer fails on the deprecated Projects classic `projectCards` field. Thanks @hannojg for reporting this in #5856. ([#7159](https://github.com/vercel/eve/pull/7159))
- Authenticate GitHub repository lookups and checkouts with a configured `installationToken` when `installationId` is omitted, so proactive sends to private repositories succeed without supplying an installation ID.
  Thanks @coygeek for reporting this in #6128. ([#7139](https://github.com/vercel/eve/pull/7139))
- `httpBasic()` and `verifyHttpBasic()` reject requests when the configured username or password is unset, empty, whitespace-only, or not a string. `httpBasic()` logs the configuration error once on requests rather than throwing during app loading. ([#7018](https://github.com/vercel/eve/pull/7018))
- Inline CommonJS `require()` dependencies of inlined packages during hosted builds instead of emitting build-machine absolute paths that fail at runtime.
  Thanks @KingAmo for reporting this in #6035. ([#7156](https://github.com/vercel/eve/pull/7156))
- Staged sandbox attachments that are removed, overwritten, or belong to a deleted or replaced sandbox no longer reach the model from the in-memory hydration cache in warm processes.
  Thanks @gmgngmgn for reporting this in #6920. ([#7112](https://github.com/vercel/eve/pull/7112))
- Parallel `bash` calls and concurrent filesystem writes on `JustBashSandbox` now settle instead of hanging.
  Thanks @ycarmel for reporting this in #6589. ([#7109](https://github.com/vercel/eve/pull/7109))
- Stage prepared `just-bash` sandbox templates into Vercel function outputs during `eve build` and store live sessions in a writable temporary directory when the function filesystem is read-only, so `JustBashSandbox` starts on Vercel without `SandboxTemplateNotProvisionedError`.
  Thanks @kashifrayani for reporting this in #6479. ([#7181](https://github.com/vercel/eve/pull/7181))
- Scan Linear messages for uploaded file links in linear time, so messages with many unmatched brackets no longer block the event loop. ([#7021](https://github.com/vercel/eve/pull/7021))
- Retry transient BYOK model call failures when AI Gateway falls back to its system credential on the same provider, and report the BYOK attempt's error message instead of the system retry's error.
  Thanks @zackleman for reporting this in #5913. ([#7157](https://github.com/vercel/eve/pull/7157))
- Follow `nextCursor` across all `tools/list` pages during MCP connection discovery so tools after the first page remain discoverable and callable, while rejecting repeated cursors and unbounded pagination.
  Thanks @matusekma for reporting this in #6514. ([#7099](https://github.com/vercel/eve/pull/7099))
- Skip uninstalled optional dependencies and optional peer dependencies listed in a mounted extension's `externalDependencies` during discovery, so `eve eval`, `eve dev`, and `eve build` succeed when optional extension drivers such as `pg` are not installed while still tracing them when installed.
  Thanks @tayzlor for reporting this in #7091. ([#7106](https://github.com/vercel/eve/pull/7106))
- Coordinate concurrent interactive sign-in completions in a step so parallel tool calls sharing one sign-in reuse the completed authorization instead of opening a second sign-in.
  Thanks @eirikhaugstulen for reporting this and @dretanacr for the root-cause analysis and implementation plan in #6152. ([#7145](https://github.com/vercel/eve/pull/7145))
- On a per-user model, a provider's `4xx` other than `401` fails the turn with `MODEL_CALL_FAILED` and the provider's message, and the session stays open.
  An AI Gateway policy refusal, such as a provider outside the team's allowlist, also reports a `hint`. ([#7069](https://github.com/vercel/eve/pull/7069))
- Preserve accepted but unstarted tool approvals across step retries so approved workflow calls run without asking again, and close unstarted calls when recovery stops a step so later approvals pause properly.
  Thanks @gshost1 for reporting this in #6368. ([#7152](https://github.com/vercel/eve/pull/7152))
- Refresh the scaffolded Web Chat template dependencies and Chat SDK vendored adapters to match the latest compatible upstream releases. ([#7094](https://github.com/vercel/eve/pull/7094))
- Prompts refused by OpenAI (`invalid_prompt`) or Azure OpenAI (`content_filter`) now fail only their turn instead of ending the session.
  Thanks @abhiramshaji-cyber for reporting this in #6550. ([#7119](https://github.com/vercel/eve/pull/7119))
- Re-evaluate `defineDynamic()` definitions (instructions, tools, skills, connections, and subagents) after mid-turn compaction so the rebuilt model request carries fresh values instead of stale pre-compaction state.
  Thanks @xtmx7 for reporting this in #6974. ([#7107](https://github.com/vercel/eve/pull/7107))
- Reject extension mounts that import undeclared package subpaths with a `discover/extension-mount-subpath-unsupported` diagnostic instead of silently mounting the package root.
  Thanks @carlosraphael for reporting this in #6984. ([#7111](https://github.com/vercel/eve/pull/7111))
- Release cached live dynamic definition results when a session's turn settles, cancels, or ends instead of holding up to 1,024 idle sessions per process, and skip restore-mode re-evaluation at the start of a new turn.
  Thanks @kba977 for reporting this and providing the reproduction and fix in #7089. ([#7104](https://github.com/vercel/eve/pull/7104))
- Resolve the default `@vercel/connect` scaffold version from the workspace catalog (`2.9.2`) instead of hardcoding `2.7.0`, removing the `GHSA-mrhx-c7xc-m3w5` Zod audit chain from fresh `eve init` projects.
  Thanks @coygeek for reporting this in #6123. ([#7180](https://github.com/vercel/eve/pull/7180))
- Handler-form schedules now log and propagate rejected `waitUntil` promises after settling registered tasks instead of discarding them silently.
  Thanks @coygeek for reporting this in #6127. ([#7136](https://github.com/vercel/eve/pull/7136))
- Limit brokered GitHub credential leases: `git` no longer leases API access, and `git` and `gh-signed-commit` scope their `github.com` rules when a repository is declared. ([#7020](https://github.com/vercel/eve/pull/7020))
- Resolve the installed `eve` documentation path from the enclosing package tree in local `self__modify` instructions and trace analysis, so workspace-member agents without a local `node_modules` directory can read `eve` docs.
  Thanks @pedroalecto for reporting this in #6208. ([#7105](https://github.com/vercel/eve/pull/7105))
- Make `sessions.attach(id).stream()` from `eve/server` reject stranded, expired, and unknown sessions up front when following, matching `attachSession(id).stream()` while leaving `follow: false` reads unchanged.
  Thanks @carlosraphael for reporting this in #7013. ([#7116](https://github.com/vercel/eve/pull/7116))
- `gh-signed-commit` now publishes edits to existing executable files when the file mode stays the same, so agents can change scripts in repositories that require signed commits.
  It also fails, and leaves the checkout unchanged, when the commit GitHub created does not match the staged tree. ([#7138](https://github.com/vercel/eve/pull/7138))
- Drop Slackbot system notices from `USLACK` and `USLACKBOT` before Slack message hooks or built-in defaults run, preventing agents from starting turns in read-only Slackbot conversations.
  Thanks @erwinkn for reporting this in #6290. ([#7117](https://github.com/vercel/eve/pull/7117))
- Withdraw stale proxied subagent and workflow ask prompts when a late or duplicate answer arrives after the child has ended, instead of failing the parent session.
  Thanks @Thytu for reporting this and @wtfsayo for the updated reproduction in #1608. ([#7165](https://github.com/vercel/eve/pull/7165))
- Steering now stops a retried model call when the failed attempt it replaces had only streamed tool call input, instead of leaving the retry unsteerable until it finishes.
  Thanks @frostney for reporting this in #6869. ([#7148](https://github.com/vercel/eve/pull/7148))
- Continue retiring a stranded session when reading its history times out, skipping the best-effort `session.ended` event instead of aborting retirement and leaving the channel stuck.
  Thanks @raffaeletrevisan-ovc for reporting this in #6588. ([#7170](https://github.com/vercel/eve/pull/7170))
- Fail delegated subagent tasks when a child turn is cancelled on its own instead of reporting an empty completed result to the parent.
  Thanks @gshost1 for reporting this in #6265. ([#7123](https://github.com/vercel/eve/pull/7123))
- Fix generated Web Chat code blocks showing another snippet's highlighted text when two snippets have the same length and the same first and last 100 characters. ([#7016](https://github.com/vercel/eve/pull/7016))
- Use the box-drawing corner `└` instead of `⎿` for TUI sub-item elbows so the connector centers with text across terminal fonts and dims consistently in task and setup panels. ([#7154](https://github.com/vercel/eve/pull/7154))
- Preserve the turn caller and turn-boundary state when a retried turn step folds orphaned stream events from an interrupted attempt, preventing false cross-principal rejections and stale principal retention on reruns.
  Thanks @isaacharrisholt for reporting this in #6940. ([#7151](https://github.com/vercel/eve/pull/7151))
- Preserve `Retry-After` delays from HTTP 429 responses in the Vercel Sandbox provider by throwing Workflow's `RetryableError` with `retryAfter` set and the original error kept as `cause`.
  Thanks @soria-clawd-bot for reporting this in #6706. ([#7115](https://github.com/vercel/eve/pull/7115))
- Resolve AI Gateway context window metadata for Vertex AI and Bedrock provider models (including Claude on Vertex via `@ai-sdk/google-vertex/anthropic`) without requiring an explicit `modelContextWindowTokens` override.
  Thanks @yeeroen for reporting this in #6155. ([#7120](https://github.com/vercel/eve/pull/7120))

## 1.6.1

Released 2026-12-01 · [Compare with 1.6.0](https://github.com/vercel/eve/compare/eve%401.6.0...eve%401.6.1)

### Features

- Avoid redundant Workflow hook lookups when a channel resolves a session immediately before sending to it. ([#6922](https://github.com/vercel/eve/pull/6922))
- Deduplicate tail and stream-version lookups on bounded session stream reads and start pulling the historical stream in parallel with the tail lookup so snapshot reads overlap stream transfer and key resolution. ([#6986](https://github.com/vercel/eve/pull/6986))
- Evaluate independent dynamic instructions, context, and announcements concurrently after model selection and tool/skill registration while preserving deterministic definition-order error reporting. ([#6925](https://github.com/vercel/eve/pull/6925))
- Start writing workflow usage attributes before inline tool execution begins and skip the end-of-step write when usage did not change. ([#6928](https://github.com/vercel/eve/pull/6928))
- Skip the redundant sandbox pre-lookup and base-runtime check for new Vercel sandbox sessions with non-shadowing Drive mounts. ([#6923](https://github.com/vercel/eve/pull/6923))
- Skip the redundant base-runtime setup command when resuming a running prepared eve-base Vercel sandbox without shadowing Drive mounts. ([#6930](https://github.com/vercel/eve/pull/6930))

### Bug Fixes

- Disable prompt caching and session cache routing on standalone compaction summary calls. ([#6969](https://github.com/vercel/eve/pull/6969))
- Load eve's non-step runtime modules natively in `eve dev` hosts instead of bundling a duplicate copy alongside `node_modules/eve`, fixing `HostSandbox` template preparation failing when an agent has skills and restoring sandbox fast paths and connection disposal hooks in development.
  Thanks @muratsu for reporting this and diagnosing the duplicate module load in #6971. ([#6979](https://github.com/vercel/eve/pull/6979))
- Record `gen_ai.generation.id` on a step's model call span as well as on the `agent.step` span, so the ID that names a single model call is on that call's span.
  The step keeps its cost and generation attributes. ([#6998](https://github.com/vercel/eve/pull/6998))
- Retry transient registry and network errors when pulling Docker sandbox base images, skipping retries if another process has already pulled the image locally. ([#6993](https://github.com/vercel/eve/pull/6993))

## 1.6.0

Released 2026-11-28 · [Compare with 1.5.0](https://github.com/vercel/eve/compare/eve%401.5.0...eve%401.6.0)

### Features

- Add durable event subscriptions for channels, discovered with `eve__search`, and unify subscription tools across channels and MCP connections. ([#6638](https://github.com/vercel/eve/pull/6638))

  - Custom channels can define `experimental.subscriptions` on `defineChannel` to let sessions subscribe, with `catalog`, the events the channel emits (each with a `name`, `description`, and a Zod `inputSchema`) as a list or a sync or async function that returns one, as the required registry, `onEvent`, and call `experimental.subscriptions.emit(event, input, { id, data })` from route handlers. `onEvent` returns a message or `null`. `onSubscribe` can deny a subscription by throwing, or narrow its scope. The types are exported from `eve/experimental/channels`.
  - The root agent now uses one fixed `eve__subscribe` and `eve__subscription_stop` for both channels and MCP `experimental.events` connections, and finds the events with `eve__search`. `eve__subscribe` takes a flat `{ source, event, input, ttlMs }`, does not list sources or events in its description or schema, and rejects an unknown event with the closest names. Subagents do not get these tools.
  - **Breaking for MCP `experimental.events`.** `eve__subscription_get`, the per-connection `events_get_subscription` and `events_unsubscribe` tools, and the generated `events_subscribe_<hash>` tools are removed. A connection's events appear in `eve__search` results, and eve calls the server's `events/list` only when a search covers the connection or a subscribe runs. `tools.allow` and `tools.block` filter a connection's events by the name `events_subscribe_<event name>` or the hashed `events_subscribe_<hash>` name that earlier versions generated, so an allow list that names other tools offers no events. To migrate, call `eve__search` for the event and then `eve__subscribe` with `{ source, event, input, ttlMs }`.
  - `githubChannel({ experimental: { subscriptions: { onEvent, events } } })` enables subscriptions to GitHub webhook events, each scoped by the `owner`, `repo` and issue or pull request `number` that the event has, with `onEvent` filtering and formatting each delivery and the optional `events` narrowing which of GitHub's events `eve__search` offers and `eve__subscribe` accepts. `eve__subscribe` rejects an event whose webhook the GitHub App does not receive, naming the webhook. Pass `onComment: () => null` if you also want to disable default `@mention` comment sessions.
  - A session's subscriptions, for channels and MCP connections, retire when the session finishes, is ended, expires, or fails, instead of at `ttlMs` or on the next delivery. Each connection subscription is closed upstream.
- Add `TurnFailedError` and `SessionFailedError` to `eve/client`, so callers can distinguish recorded turn and session failures with `is()`.
  `SessionStore` and `useEveAgent` expose these failures through `error` and report live failures through `onError`. Both errors keep the recorded message and keep the recorded failure code in `name`. Both carry the full recorded `ErrorInfo` on `info`, and `TurnFailedError` also carries `turnId`. Fetch errors and retry behavior are unchanged. ([#6902](https://github.com/vercel/eve/pull/6902))
- Evals can start a session from fixed prior conversation with `t.session({ history })`, then send and grade the next turn without running earlier turns through a model.
  `history` accepts ordered user and assistant text (`SessionHistoryMessage`, exported from `eve/evals` alongside `EveEvalSessionOptions`) and joins model history with the first message without running earlier turns, tools, or hooks. It works out of the box with local `eve eval` through a dev-only route that is omitted from production builds, leaving `eve/client` and `POST /eve/v1/session` unchanged.
  Thanks @matchai for raising this eval gap and prototyping the initial proposal in #6854. ([#6891](https://github.com/vercel/eve/pull/6891))
- Export `MAX_MESSAGE_PARTS` from `eve/channels/eve` and `eve/client` so clients can cap attachments at the eve channel's 64-part message limit without hard-coding it.
  Thanks @muratsu for reporting this in #6650. ([#6825](https://github.com/vercel/eve/pull/6825))
- Support `"use workflow"` and `"use step"` directives in eve extensions, including `defineWorkflowTool` (`execute`, `task`, and `serve`) and mount-scoped workflow IDs, step IDs, and `extension.config`.
  Thanks @dretanacr for reporting the restriction in #4821. ([#6906](https://github.com/vercel/eve/pull/6906))
- Add `HostSandbox` (`eve/sandbox/host`) for running eve agents directly against a POSIX host directory and shell without container or VM isolation, with eve-private skill materialization under `$EVE_SKILLS_DIR` and current working directory context in base instructions when sandbox tools are present. ([#6942](https://github.com/vercel/eve/pull/6942))
- Run local self-modification directly in the project directory with `HostSandbox` and eve's default `edit_file` tool instead of a custom `just-bash` mountable filesystem, mounted in `eve dev` under `self` with subagent `modify` (`self__modify`).
  Local self-modification now requires a POSIX host (Linux, macOS, or WSL2 on Windows) and renames the subagent from `agent` to `modify` (`self__modify` for the default local mount, `self-modification-remote__modify` for the default remote mount). Existing authored `agent/extensions/self-modification/` mounts remain supported without duplicating the bundled `self` mount. ([#6945](https://github.com/vercel/eve/pull/6945))
- User entries in session `history` now accept `{ type: "file" }` parts alongside text, reusing eve's attachment resolution and sandbox staging.
  Supply `{ type: "file", mediaType, filename?, data }` (`SessionHistoryFilePart`, exported from `eve/channels` and `eve/evals`) inside a user message's `parts` on channel `create()`, `send()`, `onMessage.history`, or local eval `t.session({ history })`. Imported files resolve through the channel's `fetchFile` hook or SSRF-safe public HTTPS download under a shared 10-download cap, enforce `uploadPolicy`, stage into the sandbox during turn intake and interrupted-turn recovery, record safe metadata (`ImportedFilePart` from `eve/events`) on `delivery.consumed` without persisting inline bytes, and render as `{ type: "file" }` parts in frontend `EveMessage`.
  Thanks @FranciscoMoretti for the request and ChatJS fork reference in #5340. ([#6907](https://github.com/vercel/eve/pull/6907))
- Session `history` entries can carry ordered `parts` with text and completed tool exchanges, so sessions and local evals can start from conversations that used tools.
  Supply either `text` (unchanged shorthand) or `parts` (`{ type: "text", text }` and `{ type: "tool", name, input?, output | error }`) on `SessionHistoryMessage`. Consecutive tool parts lower into parallel calls and results in order without running tools, hooks, or `call.*` events, and frontend `EveMessage` renders them as completed or failed tool parts. `delivery.consumed` keeps `text` populated alongside the new `parts` field (`ImportedPart`, `ImportedTextPart`, `ImportedToolPart` from `eve/events`).
  Thanks @FranciscoMoretti for the request and prototype in #5340, and @matchai for the eval tool-history proposal in #6855. ([#6891](https://github.com/vercel/eve/pull/6891))
- Promote dynamic schedules to `eve/schedules`, with providers at `eve/schedules/vercel` and `eve/schedules/testing`.
  Existing imports from `eve/experimental/schedules` and its provider subpaths continue to work. ([#5348](https://github.com/vercel/eve/pull/5348))
- Determine a session's stream version from its workflow run attributes (`$eve.stream_version` and `$eve.version`) before falling back to reading line 0, avoiding full-history stream replays on cold instances. ([#6915](https://github.com/vercel/eve/pull/6915))
- Speed up sandbox shell, `glob`, and `grep` execution by running Vercel Sandbox `run()`, internal commands, and the bounded `bash` launcher over a single streaming request, folding `glob` and `grep` probes into one command, trimming the `bash` launcher, and running internal sandbox commands in a non-login shell. ([#6889](https://github.com/vercel/eve/pull/6889))
- Cache Slack `conversations.info` channel kind lookups per workspace and channel so warm `app_mention` webhooks skip a serial Slack API round trip before starting or resuming a turn. ([#6879](https://github.com/vercel/eve/pull/6879))
- Start Slack's first-reply `chat.getPermalink` thread-root check on the first streamed text delta or alongside any in-flight status write instead of awaiting it serially after status flushes. ([#6881](https://github.com/vercel/eve/pull/6881))
- Overlap independent Slack pre-turn lookups (`conversations.info`, `conversations.replies`, `users.info`, and session resolution) instead of awaiting them serially before starting or resuming a turn. ([#6880](https://github.com/vercel/eve/pull/6880))
- Promote long-running `bash` commands into durable background tasks via a generic inline-to-task handoff primitive, kill commands that exceed an explicit `timeout` up to 120s, offer `eve__task_wait` and `eve__task_cancel` from step 0 whenever `bash` is present, and defer task instructions into an append-only context message once a session starts its first task. ([#6890](https://github.com/vercel/eve/pull/6890))

### Bug Fixes

- `eve dev` and the framework hosts now reuse a recorded dev server only when the server answering on its port is the one that wrote the record, because each server stamps the record with a random id. ([#6833](https://github.com/vercel/eve/pull/6833))
- Preserve the target channel namespace on dynamic schedule continuation tokens so follow-up thread replies resolve and continue the scheduled session. ([#6910](https://github.com/vercel/eve/pull/6910))
- Preserve `stderr` on promoted and timed-out `bash` jobs, raise the default `bash` foreground wait from 60s to 120s before promoting, accept `path` as an alias for `filePath` in `read_file` and `write_file`, and tighten static agent, task, skill, and `eve/extensions/code` prompt copy. ([#6898](https://github.com/vercel/eve/pull/6898))
- Improve default model output budgets, length and context-overflow recovery, bash launcher reliability, plain-text file tool outputs, and prompt caching in the base coding harness. ([#6886](https://github.com/vercel/eve/pull/6886))
- `followAgents` and subagent stream reads now reach a remote child mounted at a named path such as `/eve/<name>`, instead of returning 404.
  Thanks @phoenixdahdev for the reproduction in #6295. ([#6823](https://github.com/vercel/eve/pull/6823))
- New projects from `eve init` no longer ignore `.env.example`, so the variable list a channel setup writes is committed with the project.
  Thanks @coygeek for reporting this in #6115. ([#6824](https://github.com/vercel/eve/pull/6824))
- Building agents for Vercel now fails when the agents in one deployment would run different eve versions.
  The agents share the deployment's Workflow runs, so a run started by one eve version and replayed by another failed with `CORRUPTED_EVENT_LOG`. Install a single eve version for the project, for example by declaring `eve` only in the root `package.json`. ([#6847](https://github.com/vercel/eve/pull/6847))
- Fix `eveSvelteKit` silently leaving the eve service out of Vercel builds of SvelteKit 3 apps, which build every Vite environment in one pass and run the adapter in a late `buildApp` hook. ([#6909](https://github.com/vercel/eve/pull/6909))
- Clarify the `read_file`, `edit_file`, and `agent` tool descriptions so models make exact edits and delegate only independent work, and tighten the `eve/extensions/code` editing and verification guidance. ([#6947](https://github.com/vercel/eve/pull/6947))
- Cancelling a turn no longer records the tools and model calls it stops as exceptions in traces.
  Tools and model calls stopped by a turn cancellation now end their spans as cancelled, so error tracking no longer counts each cancel as a failure. ([#6629](https://github.com/vercel/eve/pull/6629))

## 1.5.0

Released 2026-11-25 · [Compare with 1.4.0](https://github.com/vercel/eve/compare/eve%401.4.0...eve%401.5.0)

### Features

- Set `supersede: "append"` on a memory slot to append changed keyed recalls without rewriting the earlier prompt; successful compaction keeps only the latest version of each record.
  The option and compaction behavior follow [suncyn's proposal in #4506](https://github.com/vercel/eve/issues/4506). ([#6827](https://github.com/vercel/eve/pull/6827))
- Export `publicRoutePath` from `eve/channels`, reserve eve's own `/eve/v1/` protocol namespaces at compile time, warn on unreachable channel routes in Vercel service builds, and move `@eve/board`'s default wake route to `POST /eve/v1/board/wake` with a `route` option.
  `@eve/board` continues serving `POST /board/wake` for one release so existing 0.1.0 standalone registrations keep waking until their next watch update rewrites the registration path. ([#6844](https://github.com/vercel/eve/pull/6844))
- Set `targetAuth` in `evals.config.ts` to send credentials to eval targets, with token functions that `eve eval` calls before every request.
  For the local dev server, pass client credentials such as `{ bearer: () => getSessionToken() }`. For `--url`, pass a function that checks the target's HTTPS origin before returning credentials. Returning `undefined` keeps the default Vercel credential lookup. Each `targetAuth` resolver or token function has five seconds to return. `EVE_EVAL_AUTH_TOKEN` and `EVE_EVAL_OIDC_TOKEN` still take precedence for `--url` runs, and eve warns when either overrides `targetAuth`. ([#6597](https://github.com/vercel/eve/pull/6597))
- Throw `HttpError` or `TooManyRequestsError` from `eve/channels/auth` in an auth function or in `eveChannel({ onMessage })` to answer with that status, such as a `429` for a caller over a rate limit; a refused message creates no session and sends no message.
  `UnauthenticatedError` and `ForbiddenError` now extend `HttpError`. `routeAuth` now honors only `HttpError` instances, from any copy of eve that includes this release, instead of any thrown object with a `response` property, so an unrelated error that carries an upstream `Response` no longer reaches the client. Throw an `HttpError` instead of a custom error with `response`. ([#6814](https://github.com/vercel/eve/pull/6814))
- `CallObservation` (`eve/events`) and `EveToolPart` (`eve/client` and framework bindings) now expose `parentCallId` for calls run inside another call, and the dev TUI, web chat registry, and framework UIs group nested calls under their parent call. ([#6799](https://github.com/vercel/eve/pull/6799))
- Update the bundled Workflow runtime and worlds to Workflow 5.8.0, use Workflow's default spec version (spec 10) for new runs, and export `rateLimit` and `RateLimitMaxWaitError` from `eve/experimental/workflow`.
  Workflow 5.8.0 fixes spec 9 run-ahead log corruption, delivers aborts directly to in-process inline steps, sends wait timers concurrently, and fixes a zero-retention purge deadlock and stream-write completion race on the Postgres world. Set `WORKFLOW_SPEC_VERSION=8` to keep creating spec 8 runs. With `@workflow/world-postgres` 5.5.0, run `bootstrap` before deploying the upgrade so the database has migration 0033; deployments staying on `@workflow/world-postgres` 5.1.0–5.4.0 create spec 8 runs by default unless upgraded to 5.5.0 or configured with `WORKFLOW_SPEC_VERSION=9`. ([#6837](https://github.com/vercel/eve/pull/6837))
- `eve/workflow` exports `getStepMetadata()`, which returns the current step's `stepId`, `attempt`, and `maxAttempts` inside a `"use step"` function, so a step can log retries, key idempotent side effects, and act on its last attempt.
  Thanks @SiWarlock for requesting this in #5607. ([#6599](https://github.com/vercel/eve/pull/6599))
- `workflow({ mode: "execute", tools: true })` from `eve/tools/workflow` runs model-written JavaScript programs on the turn's tool catalog, letting programs call tools, connections, and agents with approvals, sign-ins, output schema validation, and crash-safe replay. ([#6789](https://github.com/vercel/eve/pull/6789))

### Bug Fixes

- Keep the AI Gateway's cost, generation id, and routing on `model.call.settled` instrumentation events and model call spans when the trace policy doesn't record content.
  The AI SDK now drops `providerMetadata` from telemetry events when inputs or outputs aren't recorded, so eve reads it from its own model call callback instead. The content-free reduction also keeps the gateway's `marketCost` and `routing.finalProvider`.
  Thanks @zackleman for reporting this in #6537. ([#6598](https://github.com/vercel/eve/pull/6598))
- Ask the model to reload a static skill when a deploy changes its instructions and the session still holds a confirmed load of that skill.
  Skill loads recorded before this update do not qualify until the model loads the skill again. ([#6592](https://github.com/vercel/eve/pull/6592))
- The self-modification subagents, when no model is configured for them, now run on the parent's own provider model.
  Before, a parent on `chatgpt()`, `mockModel()`, or a direct provider instance sent the subagent's model calls to AI Gateway under the parent's id. A dynamic subagent that names a model string, even one equal to the parent's id, still resolves through AI Gateway. ([#5990](https://github.com/vercel/eve/pull/5990))

## 1.4.0

Released 2026-11-23 · [Compare with 1.3.0](https://github.com/vercel/eve/compare/eve%401.3.0...eve%401.4.0)

### Features

- Import the custom skills tools from `eve/experimental/extensions/custom-skills` to offer them only to some sessions, such as behind a per-user feature flag.
  Return a tool from `defineDynamic` in a same-named file in the mount directory to hide it, and return no scopes from `scopes` to hide saved skills. The extension's `manage` skill is now offered only when the session has a skill scope, so it disappears along with them. ([#6596](https://github.com/vercel/eve/pull/6596))
- Add `ctx.end()` to hook handlers so hooks can permanently retire a session from any event.
  `ctx.end(reason?)` is available on `HookBaseContext` for every hook event. On `turn.settled`, `delivery.settled`, or between turns, the remaining handlers for the event finish, and then eve tears down child sessions and the sandbox (`onSessionEnd` with `reason: "completed"`), records `session.ended` with `outcome: "completed"` and `cause: { hook }`, closes the stream, and releases channel addresses. When called during a running or opening turn, eve stops the turn before its next model call (`turn.settled` with `outcome: "cancelled"`), cancels working tasks, and then ends the session with `outcome: "completed"` and `cause: { hook }`. `ctx.end()` drops any pending `ctx.continue()` continuation on the same turn, acts once with the first hook winning, does nothing on `session.ended`, and throws if called after the handler resolves. ([#6783](https://github.com/vercel/eve/pull/6783))
- `offloadContent()` from `eve/tools` writes a tool result over `maxBytes` (20,000 by default) to a sandbox file and gives the model a short note with the file's path, so a large MCP or tool result no longer fills the context window.
  Set it as `toModelOutput` on `defineTool`, including a tool that spreads a built-in definition, or as `toolCall.toModelOutput` on an MCP or OpenAPI connection. `toModelOutput` now receives a second argument, `ctx`, with the `callId`, the `toolName`, `getSandbox()` and `defaultModelOutput()`, and a function that takes only the output keeps working. When the result can't be saved, because there is no sandbox or the sandbox fails to open or write, `fallback` decides what the model gets: `"inline"` (the default) the whole result, or `"summary"` only its size, shape and first lines. eve logs one warning per session.
  `offloadContent()` never writes a result over 10 MB. A sandbox keeps at most 100 saved results and 100 MB of them, and a new result that takes it over removes the oldest saved results, so the model runs that tool again to get one back. A published MCP tool now returns the model's projection of its output as the result `content` (text, image and file parts), so an offloaded result stays out of it. `structuredContent` is unchanged and carries the tool's full output, so `toModelOutput` does not redact it for MCP callers. ([#6642](https://github.com/vercel/eve/pull/6642))
- OpenAPI connection tools now derive an `outputSchema` from each operation's JSON success response, so tool signatures type the returned `body`. ([#6787](https://github.com/vercel/eve/pull/6787))
- Set `principal` on a steering `turnPolicy` to let another person's message join a running turn in a shared session while retaining the turn's caller.
  `turnPolicy` takes `{ mode: "queue" }` and `{ mode: "steer", principal }` beside `"queue"` and `"steer"`, where `principal` is `"match"` (the default) or `"retain"`. `PrincipalPolicy` and `TurnMode` are exported from `eve/channels`, and `TurnMode` from `eve/client`. Set `turnPolicy` on a channel, on a server-side send, or in a built-in channel's message hook result (including `eveChannel({ onMessage })`, which also receives the client-requested mode on `ctx.eve.turnPolicy`). An HTTP request body and the client SDK take only `"queue"` or `"steer"`.
  `principal: "retain"` keeps the turn's caller (`ctx.session.auth.current` and the turn ID never change). A channel's `deliver` hook receives the delivery's authenticated sender on `payload.auth` while `channel.session.auth.current` stays the turn's caller. While someone else's message steers the turn, `ctx.session.auth.steeredBy` lists them, and eve holds the caller's identity until the caller sends a message or their approval is accepted. The caller's token for a user-scoped connection or provider fails with `ConnectionAuthorizationFailedError` and `reason: "turn_steered"`. So do MCP tool calls with `forwardPrincipal` and connection event subscriptions. Dynamic schedule tools, remote agent calls with `forwardPrincipal`, and tools of `byPrincipal`-scoped memory slots fail with an error carrying the same message, and `byPrincipal`-scoped memory skips automatic recall and capture while steered.
  The `steered()` policy from `eve/tools/approval` asks the caller before a call made while steered, enforcing caller-only approval whenever it triggers even if the tool defines a custom `approval.response` policy. Use it for tools or connections that authorize from `ctx.session.auth.current` in their own code. The git extension's `gh` tool (in app-installation mode), the custom skills extension's writes and personal-scope reads, and the deployed self-modification extension's tools ask the same way while steered. The default, `principal: "match"`, keeps current behavior. ([#6312](https://github.com/vercel/eve/pull/6312))
- Add `sessions.end()` and `sessions.prewarm()` to `eve/server` and retire handed-off sessions cleanly when their anchor Vercel deployment has been deleted.
  `sessions.end(sessionId, options?)` retires an active or stranded session by ID in process without a request context or channel handle, returning a `Delivery` and throwing `SessionNotActiveError` when inactive. `sessions.prewarm(sessionId)` prepares an idle session to hand off onto the current deployment without starting a model turn. When a handed-off session's initial anchor deployment is deleted on Vercel, both `end()` and `sessionTimeoutMs` preserve sandbox and child-session cleanup on the live deployment, skip the unreadable terminal stream write and channel `session.ended` handlers, and cancel the dead anchor run.
  Thanks @xcscxr for #6568 and #4603. ([#6784](https://github.com/vercel/eve/pull/6784))
- `workflow()` from `eve/tools/workflow` now supports foreground `mode: "execute"` (typed as `WorkflowExecuteTool`), `ctx.agents`, `ctx.ask()`, `ctx.sleep()`, `ctx.progress()`, `ctx.agent()` `https://` `files`, captured `console` output with error line numbers, and a 10,000-token model output cap. ([#6788](https://github.com/vercel/eve/pull/6788))
- Turn steps write their usage attributes once per step, overlapping the stream flush, instead of once per model call in sequence. ([#6720](https://github.com/vercel/eve/pull/6720))
- MCP tool calls reuse the connection that earlier steps of the same turn opened, instead of repeating the `initialize` handshake and `tools/list` in every step. ([#6746](https://github.com/vercel/eve/pull/6746))

### Bug Fixes

- Between-turn compaction now evaluates an agent's dynamic model with the session conversation before resolving the compaction model, fixing failures when no dynamic model selection was persisted yet or when a live dynamic model rebuilds on a cold invocation.
  Thanks @xcscxr for reporting this in #6630. ([#6779](https://github.com/vercel/eve/pull/6779))
- Run one turn, not two, when Linq redelivers a message webhook or when Linq or Photon redelivers a tapback webhook. ([#6593](https://github.com/vercel/eve/pull/6593))
- Return `not_found` instead of `internal` from MCP invocation tools when the world rejects a malformed `invocationId`.
  Thanks @pranavmital for reporting this in #6613. ([#6615](https://github.com/vercel/eve/pull/6615))
- Keep packages host-external in server builds when they only reference a `build.externalDependencies` entry through `optionalDependencies` or an optional `peerDependenciesMeta` peer.
  Thanks @kachar for reporting this and providing the minimal reproduction in #6554. ([#6611](https://github.com/vercel/eve/pull/6611))
- Include chunk names, relative module IDs, direct importers, and entry-to-module import chains when a single-chunk Rolldown bundle emits multiple chunks.
  Thanks @xcscxr for reporting this in #5939. ([#6780](https://github.com/vercel/eve/pull/6780))
- On self-hosted Workflow Worlds, an eve upgrade no longer replays a legacy session or a connection event subscription that the earlier eve version started.
  Such runs used to replay against renamed steps and fail with a replay divergence. Legacy sessions are now parked like other sessions, and connection event subscriptions are retired with a cancel reason, so the agent must watch those events again. Session timeouts and connection event deliveries still run after an upgrade, because they start fresh on the new version. ([#6754](https://github.com/vercel/eve/pull/6754))
- Reading a session started on an earlier eve no longer fails with `session_version_unsupported` when the stream route's check of its first line is slow or fails; the route now answers a retryable `503`, which eve clients retry, instead of serving the session's lines unconverted.
  Thanks @jimexist for reporting this in #5778. ([#5780](https://github.com/vercel/eve/pull/5780))
- The dev TUI now marks fast models and Fast mode with `⚡︎` instead of `↯`. ([#6797](https://github.com/vercel/eve/pull/6797))

## 1.3.0

Released 2026-11-20 · [Compare with 1.2.0](https://github.com/vercel/eve/compare/eve%401.2.0...eve%401.3.0)

### Features

- Custom skills scope resolvers now receive the turn being run and, in a delegated session, its parent, so an app can choose a turn's skill scopes from what it records per turn. ([#6727](https://github.com/vercel/eve/pull/6727))
- Add `eve/solid` with `useEveAgent` for Solid 2 apps.
  The binding has the same options and methods as the React, Vue, and Svelte bindings, and exposes state as Solid accessors such as `agent.messages()` and `agent.status()`. Register `eveVite()` to mount the agent routes, and add `nitro()` from `nitro/vite` to deploy a server-rendered Solid app to Vercel. `solid-js` 2 is an optional peer dependency. With npm, a Solid 1 project that installs eve adds `"overrides": { "eve": { "solid-js": "$solid-js" } }` to `package.json`, because npm otherwise rejects that peer. ([#6621](https://github.com/vercel/eve/pull/6621))
- Cold starts load the MCP client only when an agent first connects to an MCP server, so apps pay for its protocol schemas only when they use MCP. ([#6709](https://github.com/vercel/eve/pull/6709))

### Bug Fixes

- A message sent to a pre-1.0 session's original address on a local or self-hosted World now ends that stranded session and starts a fresh one, instead of leaving the session stuck after an upgrade.
  Thanks @muratsu for reporting this in #6646. ([#6653](https://github.com/vercel/eve/pull/6653))
- Fix `eve build` for an app that imports `eve/extensions/code/sandbox` and also mounts `@eve/self-improvement`.
  The self-improvement maintainer mounts its own `code` extension, so the build rejected the app's `installCodeTooling` import as belonging to two mounts. An app import now binds to the app's mount and skips mounts nested inside another extension. The coordinator's `step` tool input is now an object with an `action` enum instead of a root-level union, which Claude rejects. ([#6725](https://github.com/vercel/eve/pull/6725))

## 1.2.0

Released 2026-11-20 · [Compare with 1.1.0](https://github.com/vercel/eve/compare/eve%401.1.0...eve%401.2.0)

### Features

- Traces now include an `agent.channel.deliver` span when a channel posts a final reply or a request for input, or fails to deliver a channel event, so a reply the user never saw shows up as a failed delivery with its error ID. ([#6644](https://github.com/vercel/eve/pull/6644))
- Agent and task call spans now record the task they started or continued as `agent.task.id`, so the calls that serve one task, including continuations of a remote agent's task, can be grouped in a trace.
  Instrumentation providers receive the same value as `taskId` on `call.settled`. ([#6654](https://github.com/vercel/eve/pull/6654))
- `eveVite()` now deploys Vite single-page apps to Vercel without a `vercel.ts`: when no framework or adapter writes `.vercel/output`, it writes a static Build Output from the client build and adds the agents to it.
  The client build needs a root `index.html`; without one, the build fails and asks for `nitro()` from `nitro/vite` or an adapter that writes `.vercel/output`. ([#6620](https://github.com/vercel/eve/pull/6620))

### Bug Fixes

- Custom skills now let the person who asked approve their own shared skill changes, so a channel skill no longer needs a second person to go live. ([#6532](https://github.com/vercel/eve/pull/6532))
- `eveVite()`, `eveSvelteKit()`, and `eveTanStack()` no longer stop other Vite plugins, such as Solid start mode, from building their server output outside Vercel builds. ([#6619](https://github.com/vercel/eve/pull/6619))
- Update the bundled Workflow runtime and worlds to the Workflow 5.7.0 release, which fixes stranded runs after a crashed first delivery and reduces World reads on hook-started runs and hook resumes.
  The release also lowers the default `WORKFLOW_ORCHESTRATOR_LINGER_MS` to 5 seconds and keeps orchestrator deliveries alive through short sleeps. With the Postgres world, run `bootstrap` before deploying the upgrade so the database has migration 0032. ([#6657](https://github.com/vercel/eve/pull/6657))

## 1.1.0

Released 2026-11-18 · [Compare with 1.0.2](https://github.com/vercel/eve/compare/eve%401.0.2...eve%401.1.0)

### Features

- `defineModel({ id, auth, create })` from `eve/models` gives a model a connection-style `auth`: eve resolves the credential before each model call with a connection's principal rules, opens the same sign-in as a connection when the caller has none, continues the same turn after the callback, retries a rejected token once before it asks again, and fails a turn without a credential with `MODEL_AUTHORIZATION_FAILED`.
  A turn also fails with `MODEL_CREDENTIAL_FAILED` when `auth` throws another error, such as an unreachable credential service, and with `MODEL_CREATE_FAILED` when `create` throws. ([#6555](https://github.com/vercel/eve/pull/6555))
- Channel event handlers can pass work the turn doesn't depend on to `ctx.waitUntil(task)`, and the Slack channel uses it so its status updates no longer delay each model call.
  Handlers still block the turn by default. eve waits for `waitUntil` work before the step that ran the handler ends, and inside a model call before that call ends, including when the turn is cancelled. It logs a rejection instead of failing the turn, stops waiting after 30 seconds with a warning, and warns about a `waitUntil` call made after the step ended. A cancelled turn now also keeps the channel state its handlers left.
  `ChannelEventContext` gains a `waitUntil` member, as values eve passes into your code can in a minor release. A test fixture that builds the context by hand to call a handler directly needs to add one, for example `waitUntil: () => {}`. ([#6529](https://github.com/vercel/eve/pull/6529))
- `eve dev --no-ui` now prints `[DEV] ready at <url>` as its last startup line, once the agent is compiled and the server accepts requests, so scripts and coding agents can wait for it instead of sleeping for a fixed time.
  The line replaces `[DEV] server listening at <url>`, which `eve dev` already printed at the same moment. Scripts that match the old text need to match `ready at` instead. `eve start` still prints `server listening at`. The CLI reference documents the ready line, the non-zero exit when startup fails, and how to stop the server by its process ID. ([#6578](https://github.com/vercel/eve/pull/6578))
- The MCP channel's `agent_get` now reports the same progress as Slack's typing indicator in `statusMessage`: the agent's latest reasoning heading or sentence, `Thinking...`, or `Writing a reply...`, when no tool call is running.
  Thanks @pranavmital for the feedback on #5311. ([#6567](https://github.com/vercel/eve/pull/6567))
- eve now stops a session's sandbox once the session has been idle for 5 minutes, so a short turn no longer pays for a sandbox that runs until the provider's own timeout.
  Set `idleTimeoutMs` on the sandbox environment to choose the window. `0` stops the sandbox as soon as the session goes idle, and `idleTimeoutMs: false` restores the previous behavior, where only the provider's own timeout stops it. Vercel Sandbox and Docker stop idle sandboxes, and `DefaultSandbox.environment()` takes the option at its top level. eve never starts or resumes a sandbox in order to stop it. Files persist, the next turn that uses the sandbox resumes it, and processes still running in the sandbox end with the stop. That includes a process your `defineSandbox()` definition started, such as a local server: resuming the sandbox doesn't run the definition again, so start it again from the tool that needs it, or set `idleTimeoutMs: false`. A command that the `bash` tool left running ends the same way, and never writes its exit file. On Docker, a session's container now stops after the window instead of running until the eve server stops.
  A `turn.settled` hook that calls `ctx.getSandbox()` and `stop()` to limit sandbox cost is no longer needed. Remove it, because opening the sandbox to stop it resumes or creates the sandbox on turns that never used it.
  Custom sandbox providers can implement the new optional `onSessionIdle(ctx, state, { signal })` method to stop compute without starting it. eve aborts `signal` if the call takes longer than 120 seconds. A provider without it behaves as before. eve reserves `idleTimeoutMs`, as it does `prepare`, and a provider's `environment()` doesn't receive it. ([#6560](https://github.com/vercel/eve/pull/6560))
- Every `eve` command starts faster: reading `.eve/provider.json` at startup no longer loads eve's project setup and scaffolding modules. ([#6595](https://github.com/vercel/eve/pull/6595))
- `ClientSession.send()` and `respond()` open the delivery's stream as the request goes out, so `delivery.stream()` and `delivery.result()` get their first events a round trip sooner. ([#6431](https://github.com/vercel/eve/pull/6431))
- Requests and turn steps no longer re-read and re-validate the agent's compile metadata each time they look up the compiled agent.
  eve now remembers the version key for each installed bundle, and for compiled output on disk while its compile metadata file is unchanged. ([#6584](https://github.com/vercel/eve/pull/6584))
- `eve build` no longer evaluates every authored module a second time to prepare sandbox templates.
  Sandbox prewarm now reuses the modules that compilation already evaluated from one shared bundle, so build memory and time stay flat as an agent gains tools and subagents instead of growing with each module that imports shared code. Sandbox template keys are unchanged, so existing templates are reused. ([#6571](https://github.com/vercel/eve/pull/6571))
- Subagent turn steps now reuse the subagent's compiled definition instead of rebuilding it each step.
  Before, eve created a new compiled bundle for a subagent on every lookup, so it set up the subagent's definitions again on every step. It now keeps one bundle for each subagent until the agent's compiled output changes. ([#6585](https://github.com/vercel/eve/pull/6585))
- On Vercel, the first stream line of each reply now reaches the client up to 10 ms sooner, because eve no longer holds it in a 10 ms flush window.
  eve now uses the Workflow SDK default, which sends the first chunk of an idle stream at once and batches the chunks that arrive while a write is in flight. To get the old window back, set `WORKFLOW_STREAM_FLUSH_INTERVAL_MS=10`. ([#6583](https://github.com/vercel/eve/pull/6583))

### Bug Fixes

- Fix `useEveAgent` crashing with React error #185 ("Maximum update depth exceeded") when a live session opens its stream behind the tail, such as after `send()`, and more than ~50 of the session's earlier lines arrive at once.
  The store now publishes that catch-up when its stream reaches the tail instead of once per historical line, as `resume()` already did since #3866. Events after the tail still publish as they arrive, and `onEvent` and `onSessionChange` still run for every event. ([#6538](https://github.com/vercel/eve/pull/6538))
- Prevent concurrent Docker sandbox template builds from racing and retry transient model catalog requests during compilation. ([#6608](https://github.com/vercel/eve/pull/6608))
- Stop reporting a completed sign-in as failed when the call it resumes fails before its tool runs.
  When a call that waited on a sign-in can no longer run (its stored input no longer matches the tool's schema, the tool changed or went away, or the policy now refuses it), the sign-in now settles as accepted instead of failed. Channels no longer show messages such as ":x: Plain authorization failed (The approved input is no longer valid…)" for a sign-in the person finished. The call's own error result still tells the model why it didn't run. ([#6154](https://github.com/vercel/eve/pull/6154))
- Vercel sandbox timeouts are now extended while eve runs commands or transfers files, so active work can continue beyond the initial timeout.
  The default remains 30 minutes. Renewal ends when the operation finishes or its execution scope closes; idle-stop behavior and detached background jobs are unchanged. Vercel's maximum session duration still applies. ([#6603](https://github.com/vercel/eve/pull/6603))
- Web Chat stops offering a question's or approval's buttons once answering it reports that the session is no longer active. ([#6608](https://github.com/vercel/eve/pull/6608))
- Update the bundled Workflow runtime and worlds to the Workflow 5.6.1 release, which stores the local world in one SQLite database.
  The local world used by `eve dev` and by `eve start` without a configured world now keeps its runs, queue state, and streams in `.eve/.workflow-data/world.db` instead of one JSON file per entity. Each event and the run, step, wait, and hook changes it makes now commit together, so a process killed mid-write no longer leaves a run half-written. Run data written by earlier eve versions is not migrated, so sessions that were in progress before the upgrade cannot resume. The old `runs`, `events`, `steps`, `hooks`, `waits`, `streams`, `snapshots`, and `.locks` directories stay in place unread and can be deleted.
  `eve start` now uses the local world's own queue authentication and restart recovery. Deliveries to the workflow route must carry the key the world keeps in `.eve/.workflow-data/queue-auth-key`, `eve start` refuses to start with `WORKFLOW_QUEUE_AUTH=off`, and recovery also re-arms the timers of runs that were sleeping. `eve logs` reads the local world without replacing that key, and a store written by a newer eve version now asks you to upgrade eve. ([#6561](https://github.com/vercel/eve/pull/6561))

## 1.0.2

Released 2026-11-17 · [Compare with 1.0.1](https://github.com/vercel/eve/compare/eve%401.0.1...eve%401.0.2)

### Bug Fixes

- Stop `eve init`'s terminal UI from flashing when it hands off to `eve dev`.
  The screen it opens during the install now stays put until `eve dev` paints over it: a "Creating an eve agent" line above it turns into "Created an eve agent" in place, instead of the screen disappearing, printing that line, and reappearing a moment later. It also opens on the install's status instead of briefly showing "Starting agent…", `eve dev` no longer flashes a "Ready" status on the way to its chat prompt, and a model skipped during `eve init` shows as a `/login` setup issue in `eve dev`. ([#6535](https://github.com/vercel/eve/pull/6535))

## 1.0.1

Released 2026-11-16 · [Compare with 1.0.0](https://github.com/vercel/eve/compare/eve%401.0.0...eve%401.0.1)

### Features

- Show the model provider picker about a second sooner when `eve init` hands off to `eve dev`, by running onboarding while the development server starts. ([#6472](https://github.com/vercel/eve/pull/6472))
- Make `npx eve@latest` start much faster with npm by no longer declaring `@vercel/connect` as an optional peer dependency, which made npm download about 450 MB of package metadata it never installs.
  eve uses its own bundled copy of `@vercel/connect`. Projects that import `@vercel/connect/eve` still need `@vercel/connect` 2.7.0 or later installed, and `eve init` already adds it. ([#6453](https://github.com/vercel/eve/pull/6453))
- `oidc()` refuses a token from a different issuer without fetching its own issuer's discovery document and keys, so a route that also accepts another kind of token, such as `vercelOidc()`, no longer waits on that fetch on a new server instance. ([#6508](https://github.com/vercel/eve/pull/6508))
- Follow-up messages to a session, including Slack replies in an existing thread, skip a Workflow hook lookup when they reach a server instance that recently resolved that session, without needing `EVE_INBOX_HANDLE_SECRET`. ([#6506](https://github.com/vercel/eve/pull/6506))
- A Slack mention or DM that starts its thread now starts its session directly instead of first looking up the thread's session, which takes two lookups off a new conversation's first reply. ([#6473](https://github.com/vercel/eve/pull/6473))
- A Slack mention or DM reaches its session sooner: the session starts while Slack is still confirming the "Thinking..." status, and a mention that starts its thread no longer fetches the thread to look for earlier files.
  A custom `received` renderer for a mention or DM now runs alongside the session start, so it can finish after the turn's output. ([#6474](https://github.com/vercel/eve/pull/6474))
- A followed session stream resumed past its first line opens sooner on a server instance that hasn't served that session yet, because the stream version check no longer looks up the stream's tail first. ([#6507](https://github.com/vercel/eve/pull/6507))
- Make `eve init` finish a little sooner by setting up the Git repository while dependencies install. ([#6470](https://github.com/vercel/eve/pull/6470))
- Make `eve init` install a fresh npm project faster by skipping npm's optional peer dependency lookups, which downloaded hundreds of megabytes of package metadata without installing anything. ([#6452](https://github.com/vercel/eve/pull/6452))
- Let people connect a model while `eve init` installs dependencies, instead of waiting for the install and the development server to finish first. ([#6478](https://github.com/vercel/eve/pull/6478))
- Make the eve package smaller and faster to install by publishing only the type declarations its entry points reach.
  The package drops about 1,800 internal declaration files, 38% of its files and 1.3 MB of its download. ([#6464](https://github.com/vercel/eve/pull/6464))
- Make the eve package about 700 KB smaller to download by bundling fewer duplicate copies of the same dependencies.
  eve's bundled Node.js dependencies now share one copy of each dependency version they have in common, and the bundled Vercel Sandbox SDK uses eve's own `undici` dependency instead of a second copy of the same version. ([#6465](https://github.com/vercel/eve/pull/6465))

### Bug Fixes

- Place a turn's client context after the user-role instructions and skill or tool catalog updates eve announces in that turn, so the next turn keeps the prompt cache.
  User-role instructions and catalog updates join the conversation history, but client context does not. Since #5638, the client context sat ahead of them, so the next turn's prompt diverged at that point. ([#6498](https://github.com/vercel/eve/pull/6498))
- Use current provider MCP endpoints for Datadog, Cloudinary, Make, Natural, and Netlify, and align Notion's API version header with its OpenAPI schema. ([#6520](https://github.com/vercel/eve/pull/6520))
- Apply a forwarded trace content ceiling to instrumentation files and to AI SDK telemetry in a remote agent, so a downstream hop records no more prompt or response content than the upstream hop allowed.
  Before this change, each instrumentation file's `tracePolicy` was evaluated on its own, and an agent without OpenTelemetry used its audience default. Both paths ignored a forwarded `recordInputs: false` or `recordOutputs: false` ceiling. ([#6515](https://github.com/vercel/eve/pull/6515))
- Keep messages queued during `eve init` queued when `eve dev` starts, and stop leaving a stray version line above the `eve dev` screen. ([#6531](https://github.com/vercel/eve/pull/6531))
- Include Better Auth's optional OpenTelemetry dependency in new authenticated web chat projects to avoid unresolved-import warnings during deployment builds. ([#5695](https://github.com/vercel/eve/pull/5695))
- Keep the changelog URL in the package README from overflowing into the npm sidebar. ([#6517](https://github.com/vercel/eve/pull/6517))
- Typing in the "Project to link" picker during an integration setup, such as `/add` in `eve dev`, no longer crashes with `TypeError: n.label is not a function`.
  Integration setup runs in a child process, and the IPC channel dropped the picker's search action. The child now sends the search label as text and resolves a picked search itself, so the "Search for '…'" row works there as well. ([#6014](https://github.com/vercel/eve/pull/6014))
- Remove the line saying the agent has paused until you connect your account or cancel from the Slack sign-in card that holds a turn, so the card shows only the "Connect <service>" heading above the Connect and Cancel buttons. ([#6016](https://github.com/vercel/eve/pull/6016))
- Use Parallel instead of Exa as the default `web_search` provider for AI Gateway models.
  Agents without an `agent/tools/web_search.ts` file now search with Parallel. To keep Exa, export `webSearch({ provider: "exa" })` from that file. ([#6530](https://github.com/vercel/eve/pull/6530))

## 1.0.0

Released 2026-11-15 · [Compare with 0.91.0](https://github.com/vercel/eve/compare/eve%400.91.0...eve%401.0.0)

### Breaking Changes

- Replace `agentWithModel` with `agent({ models })` from `eve/tools/agent`, which lists the models a root-copy task may run on.
  `agentWithModel` let the model pass any AI Gateway model ID and did not tell it which models exist. `agent({ models })` takes the same entries as `auto()` from `eve/models`: a string entry is the description, and its key is the AI Gateway model ID; an object entry holds an AI Gateway model ID or an AI SDK model, with its description and optional `reasoning`, `modelContextWindowTokens`, and `modelOptions`. The model sees each key with its description and can choose only those keys. A call without `model` runs on the current model, and `agent()` with no `models` is the default tool, with no `model` input. A task keeps the model it started with, so a continuation can omit `model`. Copies and declared subagents never get this tool.
  To migrate, replace `export { agentWithModel as default } from "eve/tools/agent"` with `export default agent({ models: { "<gateway-model-id>": "<when to use it>" } })`. `agent` is now this function; re-export `default` from `eve/tools/agent` to keep the default tool object. ([#5959](https://github.com/vercel/eve/pull/5959))
- Every agent now gets a default `edit_file` tool, the code extension drops `code__apply_patch`, and `bash` results and eve's system prompt now match pi's.
  `edit_file`, exported from `eve/tools/edit_file`, edits one sandbox file with exact text replacements matched the same way as pi's `edit` tool. The model sends `path` and a list of `{ oldText, newText }` edits, each matched once against the original file, with a fallback that ignores trailing whitespace and normalizes smart quotes, dashes, and special spaces. Files that are not valid UTF-8 are rejected rather than rewritten, and a file keeps its mode, such as its executable bit, on sandboxes that write files with a default mode. Remove it with `defaultTools: false` or an `agent/tools/edit_file.ts` that exports `disableTool()`; an authored `agent/tools/edit_file.ts` replaces it.
  `edit_file` changes existing files without `write_file`. If you disabled or wrapped `write_file` to limit writes, or gate `write_file` in an approval policy, do the same for `edit_file`. `write_file` can also overwrite a file the session read and then changed with `edit_file`, without another `read_file` call. A change made by anything else since the read still requires one.
  The code extension (`eve/extensions/code`) no longer mounts `code__apply_patch`, and the `eve/extensions/code/tools` entry point is removed. Import `grep` from `eve/tools/grep` instead of `eve/extensions/code/tools`. Move an override of the old tool, whether `agent/tools/code__apply_patch.ts` or `agent/extensions/code/tools/apply_patch.ts`, to `agent/tools/edit_file.ts` and spread `editFile` from `eve/tools/edit_file`. `edit_file` takes `path` and `edits` instead of a patch, so a wrapper that reads `input.patch` needs updating. A `code__apply_patch.ts` file that exports `disableTool()` fails `eve build` with `disables a slot with no lower-precedence source`; to keep agents from editing, export `disableTool()` from `agent/tools/edit_file.ts` instead.
  `installCodeTooling()` no longer installs TypeScript or the post-edit diagnostics worker, and `CODE_TOOLING_REVALIDATION_KEY` changed, so sandbox templates keyed on it rebuild once.
  The code extension adds the workspace root's `AGENTS.md`, or `CLAUDE.md` when there is none, to the conversation, and its coding instructions now follow pi's tool guidance. The extension reads the file once per session, with one sandbox command on the first turn, which starts the sandbox. A file over 64,000 bytes is cut off with a note that tells the model where to read the rest.
  A successful `bash` command shows only its output, or `(no output)`, and a command that exits non-zero ends with `[exit code: N]` and reaches the model as an error result. `bash` waits 60 seconds by default before it leaves a command running in the background, and a truncated `stdout` or `stderr` now names a file in the sandbox that holds its full output.
  `toolOutput.errorText(value)` from `eve/tools`, or a `{ type: "error-text", value }` literal, lets any tool's `toModelOutput` show the model a failure while the call still completes, so channels and hooks get the full output on `call.settled`. The MCP channel returns such a result as its text with `isError: true`.
  eve no longer adds a "Tool execution" note about parallel tool calls to every agent's system prompt. Tool calls in one response still run in parallel. Without the note, Sonnet 5.5 solved a concurrency task in 93% of replayed eve-code runs instead of 75%, matching how pi, which runs tool calls in parallel without telling the model, performs.
  Thanks @badlogic for pi, whose MIT-licensed `edit` tool `edit_file` adapts. ([#5892](https://github.com/vercel/eve/pull/5892))
- eve 1.0 puts stable APIs under semantic versioning: they change incompatibly only in a major release, and a deprecated API keeps working until the next one.
  The [stability policy](https://eve.dev/docs/reference/typescript-api#stability-policy) lists which APIs are stable and which are experimental. To move an existing project, follow [Upgrade to 1.0](https://eve.dev/docs/guides/upgrade). ([#5620](https://github.com/vercel/eve/pull/5620))
- The code extension (`eve/extensions/code`) no longer mounts its `code__grep` tool, which removes about 1.6K characters of tool schema from every model step.
  To keep a structured search tool, run `eve add tool/grep`, which writes `agent/tools/grep.ts` re-exporting `eve/tools/grep`. `eve/extensions/code/tools` still exports the same `grep` definition. Delete an `agent/tools/code__grep.ts` file that exports `disableTool()`, because `eve build` now rejects it with `disables a slot with no lower-precedence source`. An `agent/tools/code__grep.ts` override that spreads `grep` keeps working as your own tool named `code__grep`. ([#5815](https://github.com/vercel/eve/pull/5815))
- The code extension (`eve/extensions/code`) no longer adds the read-only `code__worker` subagent, and `code()` rejects the `worker` option.
  To migrate, remove `worker` from your `code()` mount and delegate with the built-in `agent` tool. If an `agent/tools/agent.ts` override disables `agent` so delegation goes to `code__worker`, delete the override. A mount that still passes `worker` fails with ``Invalid extension config: eve-code no longer ships a worker subagent; delegate with the built-in `agent` tool and remove the `worker` option.``
  The `code__review` skill starts a fresh-context agent with a no-edit audit brief when one is available and otherwise audits in the current session. The `code__lookup-agent-run` skill and the internal `eve/internal/code/prwatch` export are removed. ([#5800](https://github.com/vercel/eve/pull/5800))
- A dynamic tool no longer replaces a static tool of the same name: the static tool keeps the name and eve logs an error, as it already did for two dynamic tools with the same name.
  To change a tool for some sessions only, define it only in a dynamic file that returns the usual version to the other sessions.
  Agents whose only tools are dynamic now get the parallel-calls note in their system prompt, and the `$eve.tool_count` span attribute counts the tools offered to the model rather than the tools the agent declares. ([#5638](https://github.com/vercel/eve/pull/5638))
- New sessions now claim an address as they start, so racing first messages to a channel address reach one session, keyed sends and `create()` respond without waiting for the session to boot, and a session accepts commands as soon as it is created.
  Previously, two unkeyed first messages to the same new address could each get a receipt naming a different session: the losing run forwarded its message and exited, but its caller kept the dead session's ID. A cancel or `end()` sent by session ID before the session finished booting was answered with "no active turn" or "no active session" while the session kept running, and an early send had to retry `409 session_not_ready`. A send by session ID to a session that is shutting down now gets `409 session_not_active` at once instead of `session_not_ready` retries.
  eve now requires a Workflow world with atomic start hooks: the local world, Vercel Workflow, or `@workflow/world-postgres` 5.1.1 or later. On another world, starting a session fails with an error that names the requirement. Upgrade `@workflow/world-postgres` and run its `bootstrap` command before deploying this release.
  A session can no longer move to this release from a deployment on eve 0.81.0 or earlier, which released its addresses before handing off. Finish or end those sessions before upgrading.
  `useEveAgent` and the other framework bindings now send `end()`, `clear()`, and `compact()` called while the store is still creating its session to that session, instead of throwing `SessionNotActiveError`. ([#5948](https://github.com/vercel/eve/pull/5948))

### Features

- Agents can now be published as Agent2Agent (A2A) v1.0 servers with `a2aChannel` from `eve/channels/a2a`, so other agents can discover them from an Agent Card and delegate durable, streaming tasks over JSON-RPC. ([#5693](https://github.com/vercel/eve/pull/5693))
- Set `approval` in `agent.ts` to gate every tool, connection, and subagent call from one policy.
  The agent's policy runs beside each entry's own `approval` and the stricter result wins, so it can add a gate but never remove one. Subagent sessions inherit the root agent's policy. Thanks @kingztech2019 and @taoufik-ia for the proposals in #145 and #2673. ([#5793](https://github.com/vercel/eve/pull/5793))
- Record an `agent.approval` span for every wait on a person, including questions, budget prompts, and connection sign-ins, not just tool approvals.
  `agent.approval.kind` is `tool-approval`, `question`, `budget`, or `sign-in`. A wait sits under the tool call it's about, or under the turn when no call owns it, and a sign-in names its connection in `eve.connection.name`. Instrumentation providers now receive sign-ins on `interaction.opened` and `interaction.settled`, with `signIn.name` naming the connection or tool; the sign-in URL and code stay out of the event. Questions and sign-ins from workflow tools such as `ask_question` now reach providers too, reported by the session that owns the tool call; a request a subagent asks is still reported once, by that session. `@vercel/agent-runs` adds `TurnOperation.approval` and `findApproval`, and an optional `kind` and `connectionName` on approvals. ([#6004](https://github.com/vercel/eve/pull/6004))
- Preselect an option in a `display: "select"` question by passing `initialOptionId` to `ctx.ask`.
  Slack, Discord, Microsoft Teams, and the `eve dev` terminal UI start with that option selected, and ACP clients receive it as the form field's default. On Slack and Discord, a **Use** button submits the preselected option, because those platforms send nothing when a person keeps the current selection. When `initialOptionId` matches none of the question's `options`, `ctx.ask` throws a `TypeError`. ([#6202](https://github.com/vercel/eve/pull/6202))
- The provided `bash` tool accepts an optional `timeout` in seconds, so the model can wait up to 120 seconds for a build or test suite before the command keeps running in the background.
  Calls without `timeout` still wait 30 seconds. Values above 120 wait 120 seconds, and values below 1 wait 1 second. A command still running after the wait returns `status: "running"` as before. ([#5813](https://github.com/vercel/eve/pull/5813))
- `mcpChannel` accepts a `plainHttp` option for plain HTTP requests from a TLS-terminating proxy or a private network, which were otherwise refused off loopback. ([#5700](https://github.com/vercel/eve/pull/5700))
- Add `ctx.conversation.space`, which names the place a conversation happens, such as a Slack channel, so tools, approval policies, dynamic values, and memory scopes can share data per place.
  Slack, Discord, Teams, Telegram, Linq, Photon, and Chat SDK channels report a space with a stable `id` namespaced by platform and workspace, a `type` of `direct` or `shared`, a `visibility` of `public` or `private` when the platform says, and a `workspaceId` where the platform has one. Custom channels report theirs with a new `space({ state })` hook beside `audience`. Tools and memory scope resolvers can now read `ctx.conversation`, which dynamic values already had. ([#6111](https://github.com/vercel/eve/pull/6111))
- Add the experimental `eve/experimental/extensions/custom-skills` extension, which lets the people talking to an agent save their own versioned skills, for themselves or shared with everyone in a channel or group chat.
  Each skill has immutable versions and one live version, with drafts, publish and rollback, and `always`, `on-demand`, or `deferred` application modes saved per version. A validator and an approval rule you can replace decide which descriptions and instructions are accepted and which changes run, ask a person, or are refused, and the approval card shows the content that would go live. Shared skills follow the conversation's `ctx.conversation.space` on Slack, Discord, Teams, Telegram, and Chat SDK channels. Every skill has a stable ID beside its name. Skills are stored in any `eve/memory/file` document backend, Vercel Blob by default, in a documented, versioned layout whose index lists every scope for admin views, or in your own `SkillRepository` from `eve/experimental/extensions/custom-skills/repository`; `eve/experimental/extensions/custom-skills/policies` exports the built-in scopes, validator, and approval rule to compose your own. ([#6106](https://github.com/vercel/eve/pull/6106))
- Dynamic schedules' `auth` and `run` callbacks receive a `schedule` handle that disables or deletes the schedule that fired, and `auth` can return only `{ attributes }` to run as the stored creator.
  An `auth` that returns `null` now fails the occurrence permanently: on Vercel the occurrence is acknowledged without redelivery and `occurrence.failed` fires once, instead of after ten deliveries. The same applies when `auth` returns a principal other than the creator or a value of another shape. An error that `auth` throws is still retried. If your `auth` turns a failed lookup into `null`, make it throw instead, or an outage will fail occurrences without a retry.
  The handle and the `auth` result are exported as `ScheduleHandle` and `ScheduleAuthResult`. ([#6211](https://github.com/vercel/eve/pull/6211))
- A dynamic schedule's `run` no longer starts its sessions again when the provider retries an occurrence.
  A `to().send()` without an `idempotencyKey` now takes one from the occurrence and the message, so the retry reaches the session the first attempt started. Before, each retry started another session unless `run` passed its own key. A message that differs between attempts still starts another session; pass an `idempotencyKey` to keep it to one. ([#6358](https://github.com/vercel/eve/pull/6358))
- Add an optional `id` to the experimental `defineDynamicSchedules`, so a schedule collection keeps its stored schedules when its file is renamed or moved.
  Without `id`, the collection's name still comes from its path under `agent/schedules/`. To move a collection, set `id` to its old path-derived name. A collection that a mounted extension contributes uses its `id` as written, without the mount prefix.
  `eve build` now fails when two collections, or a collection and a static schedule, in one agent resolve to the same name. A tool file that replaces or disables a collection's tools is named for the resolved name, `agent/tools/schedule__<name>.ts`. ([#6212](https://github.com/vercel/eve/pull/6212))
- A dynamic schedules definition can declare named `scopes`, for one kind of schedule with more than one owner.
  `scopes` takes the place of `scope`. The definition still offers one set of management tools, and each tool takes a `scope` input that names the scope to act in. A scope can set its own `description`, `preparePayload`, `run`, and `approval`, and an `id` that keeps the schedules an earlier definition stored. `schedules(definition, { scope })` binds one scope from code. A definition with a single `scope` is unchanged. ([#6360](https://github.com/vercel/eve/pull/6360))
- A dynamic schedule's `preparePayload` receives the schedule's timing as `context.expression`.
  It is the timing the caller passed, or the stored timing when an update replaces only the payload, so `preparePayload` can tell a recurring schedule from a one-time one without a payload field for it. ([#6359](https://github.com/vercel/eve/pull/6359))
- Clarify the experimental dynamic schedules types and error messages, and deprecate the top-level identity fields of `ScheduleOccurrenceEvent` in favor of `occurrence`.
  The `scope` and `preparePayload` contexts are now exported as `ScheduleScopeResolverContext` and `SchedulePreparePayloadContext`. No fields were removed and runtime behavior is unchanged. ([#6213](https://github.com/vercel/eve/pull/6213))
- Dynamic schedules reject a cron expression that Vercel Schedules can't run before the write is prepared, so a model's call fails before a person is asked to approve it.
  Vercel Schedules takes numeric fields only, and not both a day of the month and a day of the week. An expression that breaks these rules, such as one with `MON` or `JAN`, now fails with an error that says how to write it. `eve dev` applies the same rules. A custom `ScheduleProvider` can implement the optional `validateExpression` to check timing the same way. ([#6357](https://github.com/vercel/eve/pull/6357))
- `defineDynamic()` in `agent/tools/` can return a `defineWorkflowTool()` held by a top-level `const`, so a workflow tool can be offered only on some model calls.
  Its entry point can be written inline or reference a top-level `"use workflow"` function. The build fails when a workflow tool's entry point lacks `"use workflow"` or the tool is created inside the dynamic function. ([#6235](https://github.com/vercel/eve/pull/6235))
- Add the `eveVite()` plugin from `eve/vite` to run eve agents alongside any Vite app in development, `vite preview`, and Vercel deployments.
  `eveSvelteKit()`, `eveTanStack()`, and the Nuxt module now share its agent discovery and Vercel services, so all of them mount `agents/` workspace members at `/eve/<name>/v1/*`. The SvelteKit plugin no longer sets `EVE_BASE_URL` in the dev server process; set it yourself if your server code reads it to reach the agent. On non-Vercel hosts, the Nuxt module proxies each workspace member to its own local server on consecutive ports from `EVE_NUXT_PRODUCTION_PORT` (default `4274`), or to `/eve/<name>/v1` on `EVE_NUXT_PRODUCTION_ORIGIN` when set. ([#6097](https://github.com/vercel/eve/pull/6097))
- `eve/events` exports `createStreamChecker`, which checks a stored session stream against its lifecycle rules.
  Run it over a stored or recorded stream to find lines that break the lifecycle rules, such as a turn that settles twice or a fact that names something never introduced. Its `StreamChecker`, `Violation`, and `ViolationRule` types, and the `StoredLine`, `CommitLine`, and `ProgressLine` types it reads, are exported beside it. ([#5834](https://github.com/vercel/eve/pull/5834))
- Add optional IANA timezones to fixed schedules so jobs can keep a local time across daylight saving changes.
  Set `timezone` in `defineSchedule` or Markdown frontmatter on Vercel and self-hosted Node servers. Omitting it preserves the host's existing behavior. Other Nitro presets reject explicit timezones. ([#6311](https://github.com/vercel/eve/pull/6311))
- `executeGitHubShell` now throws `GitHubCommandInputError` when a command's own input is refused, so a custom GitHub tool can tell the agent's mistakes from real failures.
  Shell syntax, an invalid repository, a `workingDirectory` outside the workspace, a `gh-signed-commit` directory that is not a repository root, and a missing `--body-file` used to throw a plain `Error`, like a missing configuration or an empty Connect token. Detect the new error with `isGitHubCommandInputError(error)` from `eve/extensions/git/sandbox`; its messages are unchanged. ([#6181](https://github.com/vercel/eve/pull/6181))
- Add `label: false` to keep a tool's calls out of activity, such as emoji reactions.
  Channels show no status for these calls, and a call doesn't end a quiet turn's silence, so a deferred Slack turn that only reacts and ends with `no_reply` stays silent. The call's `capability` and its message part from `eve/react`, `eve/vue`, and `eve/svelte` carry `hidden: true`, and `showsActivity(call)` from `eve/events` applies the same rule in custom renderers. ([#6017](https://github.com/vercel/eve/pull/6017))
- Add Slack's `action_token` to `defaultSlackAuth` as the `action_token` attribute, so tools can call the Real-time Search API without channel code.
  eve also exposes the token as `message.actionToken`, read from the top level of the event or from `assistant_thread`, where Slack sends it in app threads. ([#6088](https://github.com/vercel/eve/pull/6088))
- Slack tool approvals now render as one card that holds the prompt, the tool input, and the **Approve** and **Deny** buttons.
  The card replaces the separate approval card and collapsed **Tool input** block. It lists up to 10 top-level input fields within a fixed size budget, and a batch of large approvals splits across messages, so a click's callback stays bounded however large the input is. Approvals without input keep the compact card. An answered approval keeps its input preview as a record of what was approved, where eve used to delete the separate tool-input message when the request ended.
  If you call `renderInteractionBlocks` from `eve/channels/slack`, an approval with tool input now returns one `container` block whose `child_blocks` hold the input preview and an `actions` block, instead of a `card` with `actions` followed by a **Tool input** container. Code that reads `actions` or stamps `block_id`s on interactive blocks should also look inside `child_blocks`. ([#6271](https://github.com/vercel/eve/pull/6271))
- Slack's `approvalChannel` accepts `"ephemeral"` to show an approval or `ctx.ask()` question only to the person who started the turn, in the thread.
  Everyone else sees a `Waiting on` note naming that person, which shows the outcome once the request ends. The card needs only the `chat:write` scope and keeps the conversation in the thread, unlike `"direct-message"`. A click replaces the card with the answer, because Slack can't edit an ephemeral message later. ([#6270](https://github.com/vercel/eve/pull/6270))
- Slack sends a person's edit to a message the agent serves to that thread's session, as a `<slack_message_edit>` with a diff of the changed lines and the full edited text, and `slackChannel({ onMessageEdited })` decides which edits reach the agent.
  An edit follows the channel's `turnPolicy` like any message: by default it joins a running turn, and if the agent already replied, it starts a new turn, which shows no thread status until its first tool call finishes; add the `no_reply` tool so the agent can stay quiet when an edit changes nothing. By default, eve sends edits to DMs, code channel messages, and messages that mention the agent before or after the edit. With an authored `onAppMention`, `onDirectMessage`, or `onMessage`, edits need their own `onMessageEdited`, so they can't skip those hooks' checks; until then they go to `onEvent` or are dropped.
  The generated Slack app manifest now subscribes to the `message.channels`, `message.groups`, `message.im`, and `message.mpim` events and adds the `channels:history`, `groups:history`, `im:history`, and `mpim:history` scopes, which Slack requires to send edits. Reinstall the Slack app to grant them. With these events, the default handler also answers DMs without extra setup, and an authored `onEvent` receives every message event in channels the app has joined. ([#5796](https://github.com/vercel/eve/pull/5796))
- Slack message hooks can return `status: "deferred"` to keep a message's turn quiet until a tool call finishes, and `guidance` to tell the model how to treat that one message, so an agent can follow a thread and stay silent with `no_reply` when a reply isn't meant for it.
  `status: "deferred"` skips the `received` acknowledgement. Mentions and DMs outside code channels get that acknowledgement before their hook runs, so for them it keeps only the rest of the turn quiet. A message that isn't deferred and joins the turn shows the status again. eve adds `guidance` as a `<guidance>` block inside the message's `<slack_message>` or `<slack_message_edit>` block, after the metadata and before the content. The Slack docs show how to follow threads the agent already serves with `onMessage`.
  Message edits now go through an app's own message hooks. Without an authored `onMessageEdited`, an edit goes to the hook a new message of the same kind would reach: `onDirectMessage`, then `onMessage`, for DMs; `onAppMention`, then `onMessage`, for messages that mention the agent; `onMessage`, then `onAppMention`, in code channels; and `onMessage` for other messages. Without those hooks, the built-in defaults send edits to DMs, code channel messages, and messages that mention the agent before or after the edit, and drop the rest. Edits are always quiet and ignore `status`, and an authored `onEvent` still comes before this default. The new `ctx.edit` is set while a hook decides an edit.
  In 1.0.0-rc.2, an authored `onAppMention`, `onDirectMessage`, or `onMessage` turned off edits unless the app also defined `onMessageEdited`. Those hooks now also run for edits in threads that have a session. If a hook has side effects, such as `ctx.send()`, `ctx.end()`, or a decision model call, return early when `ctx.edit` is set. To keep edits off, define `onMessageEdited` and return `null`. ([#5801](https://github.com/vercel/eve/pull/5801))
- Slack renderers can handle `call.input` to show a tool call's arguments while the model is still writing them.
  This lets a renderer post a draft of what a call will produce, such as a card, and edit it as the arguments stream in. eve's default rendering ignores `call.input`, so existing channels behave the same. ([#6112](https://github.com/vercel/eve/pull/6112))
- Agents deployed to Vercel, including agents added to an app with `withEve`, now run schedules with Vercel Schedules through a private function instead of Vercel Cron Jobs.
  Each Vercel schedule is named after its file, such as `eve.billing.sweep` for `schedules/billing/sweep.ts`, and `withEve` agents add the agent's name, such as `eve.billing.heartbeat`. Building a `withEve` project requires Vercel CLI 65.14.0 or later. ([#6087](https://github.com/vercel/eve/pull/6087))
- `defineWorkflowTool` tools with an `execute` entry point now accept `endsTurn`, so a workflow that waits for the user can end the turn without a model reply.
  Pass `true`, or a function that receives the call's output. `task` and `serve` entry points still reject it.
  Thanks @matchai for requesting this, and @xcscxr for the implementation plan in #5337. ([#6336](https://github.com/vercel/eve/pull/6336))
- Add the Tavily MCP integration to the registry, so `eve add connection/tavily` connects web search, extraction, crawling, and URL mapping through Vercel Connect OAuth. ([#5731](https://github.com/vercel/eve/pull/5731))
- The provided `bash` tool shows the model its output as plain text instead of JSON, so source code, diffs, and test logs reach the model without escaped newlines and quotes.
  The model reads stdout, then any stderr after a `[stderr]` line, then a final `[exit code: N]` line; for a command still running, its instructions replace the exit code line. The tool's `execute` output, its output schema, and `call.settled` events keep the structured fields. Authored code that reads the conversation, through `ctx.messages` in tools or `ctx.messages()` in dynamic capabilities, sees this text for new `bash` results, and sessions keep the JSON results they already saved. A `bash` tool published over MCP sends the text in `content[0].text`, and its `structuredContent` keeps the structured fields. Wrappers that spread `bash` keep the plain-text view: a wrapper's `execute` that returns a string reaches the model as text, and any other shape as JSON. ([#5822](https://github.com/vercel/eve/pull/5822))
- Custom channels can answer pending approvals and questions from typed text, as eve's own channels do.
  Pass `answerText` to `send()` when the model reads a wrapped message, such as one with a speaker prefix, and show the request a reply answers with `nextPrompt(view)` from `eve/events`. ([#5861](https://github.com/vercel/eve/pull/5861))
- `auto()` from `eve/models` and `eve/tools/approval` accept `modelOptions.providerOptions`, and `decide()` accepts `providerOptions`, so decision calls can set options such as AI Gateway's `zeroDataRetention`. ([#5846](https://github.com/vercel/eve/pull/5846))
- Decision spans now name their turn and purpose, and record per-question results as `gen_ai.decision.results` when the trace records outputs.
  `decision <model>` spans carry `agent.turn.id` and `agent.decision.purpose` (`model-selection`, `tool-approval`, `agent-routing`, or `custom`), so Agent Runs can place a model-selection decision in a turn that is still running. Results follow the proposed OpenTelemetry GenAI decision conventions: choices, predicates, scores with their levels, and refusals, each keyed by the question's position. They are output content, recorded only when outputs are and dropped for any destination that declines outputs. `AgentRun.decision` accepts an optional `purpose`, and completing a decision with `output` records it as the results. ([#6389](https://github.com/vercel/eve/pull/6389))
- Deployed agents start faster and use less memory, because hosted builds now include each installed package once instead of once per instrumentation file and once more for the agent's modules.
  Before, when instrumentation files imported the same packages as the agent, every one of those packages shipped, loaded, and ran more than once on each cold start. In one production agent with five instrumentation files, the workflow route's bundle dropped from 34 MB to 22 MB and its cold start from about 2.6 s to about 1.8 s. ([#5943](https://github.com/vercel/eve/pull/5943))
- Start eve commands faster by enabling Node's on-disk compile cache for the CLI process. ([#6423](https://github.com/vercel/eve/pull/6423))
- Make `eve dev` agents ready sooner by loading eve's vendored dependencies from its install instead of bundling them into every development host. ([#6434](https://github.com/vercel/eve/pull/6434))
- Start eve commands and `eve dev` agents faster by resolving eve's internal imports directly instead of through Node's package.json lookup. ([#6424](https://github.com/vercel/eve/pull/6424))
- Show the `eve dev` prompt sooner by loading only the startup draft's modules before the first paint. ([#6433](https://github.com/vercel/eve/pull/6433))
- Make the `eve dev` agent answer its first request sooner by loading the published generation in the worker as soon as the server starts. ([#6442](https://github.com/vercel/eve/pull/6442))
- Dynamic functions can read the session's sandbox with `ctx.getSandbox()`, the same handle tools and hooks get.
  eve runs dynamic functions before every model call, so read the sandbox inside `ctx.memo`, keyed on what would change the files, such as the latest checkout call in `ctx.view`. `ctx.getSandbox()` isn't available while choosing the model. ([#5802](https://github.com/vercel/eve/pull/5802))
- Explain more prominently that `defineDynamic` functions run before every model call, so network requests, database queries, API calls, and sandbox reads belong inside `ctx.memo`. ([#6278](https://github.com/vercel/eve/pull/6278))
- Add `EVE_EVAL_OIDC_TOKEN` to reach a protected Vercel deployment from `eve eval --url` through Trusted Sources. ([#4894](https://github.com/vercel/eve/pull/4894))
- The code extension (`eve/extensions/code`) sends a prompt about a third of its previous size (4,942 to 1,636 characters) that keeps only coding and safety rules, so agents spend fewer tokens on every step.
  The prompt no longer assumes a chat product or sets consumer policy, such as brevity, asking one question, avoiding em dashes, omitting private references, or not rebasing. Agents that relied on those rules should state them in their own `agent/instructions.md`. Agents publish or write to external systems only when the requester asks for it or for an outcome that requires it, such as a pull request. The prompt asks agents to edit files with the editing tool instead of the shell, and no longer names `apply_patch` specifically. The issue and design checklists moved into the `code__investigate` skill. ([#5805](https://github.com/vercel/eve/pull/5805))
- A new root session starts its first turn sooner: the workflow creates its initial state directly instead of in a separate durable step. ([#6421](https://github.com/vercel/eve/pull/6421))
- A turn reuses the cancellation and steering controls an earlier turn left unaborted, so a message that arrives right after a turn no longer waits for new abort hooks. ([#6420](https://github.com/vercel/eve/pull/6420))
- A followed session stream opens alongside its session check instead of after it, so its first lines arrive sooner. ([#6418](https://github.com/vercel/eve/pull/6418))
- Session stream reads skip the earlier-eve version check for sessions the server created or already found current, so they start sooner. ([#6417](https://github.com/vercel/eve/pull/6417))
- A turn settles without waiting for its model usage run attributes, which are now written behind it. ([#6419](https://github.com/vercel/eve/pull/6419))
- Bundle the server faster in `eve build` and `eve dev` by resolving dependency imports and CommonJS path globals inside Rolldown instead of eve's JavaScript plugin hooks.
  `eve build` also no longer repeats the authored module builds after sandbox prewarm. ([#6209](https://github.com/vercel/eve/pull/6209))
- Anthropic models on AI Gateway now cache the system prompt across sessions, and can cache it for 1 hour.
  eve adds `gateway.cacheAnchorMessageIndex: 0` next to `caching: "auto"`, so a resumed session whose cache expired reads the shared system prompt from cache instead of writing it again. An authored `cacheAnchorMessageIndex`, or `caching` set to anything other than `"auto"`, is left as it is.
  On Anthropic models, eve now sends the base part of the system prompt as its own system message with the cache breakpoint, and the sections that differ by session (dynamic instructions, tasks and approvals) after it. Sessions with different channel or user instructions no longer write the shared base again.
  `modelOptions.promptCache.anthropic.ttl: "1h"` now also applies to Anthropic models through Gateway. eve then turns Gateway's automatic caching off, because Gateway ignores a 1-hour TTL under it, and places its own breakpoints for 1 hour, as it does on a directly called model. The default stays `5m`. ([#6151](https://github.com/vercel/eve/pull/6151))
- Add `github.permissions` to the git extension's `"app"` config. eve mints each installation token with only those permissions, so a broker no longer has to re-mint a narrower token and rebuild the credential header for every GitHub host eve leases. ([#5966](https://github.com/vercel/eve/pull/5966))
- Each wait for a `gh` command's sandbox credential lock is recorded as an `agent.github.lease.wait` span, with `agent.github.lease.outcome` and `agent.github.lease.attempts`. ([#6196](https://github.com/vercel/eve/pull/6196))
- New projects' `AGENTS.md` and the coding-agent setup prompt now point to guidance on keeping the deployed bundle small and cold starts fast. ([#6079](https://github.com/vercel/eve/pull/6079))
- Hosted agents start faster: the bundled manifest is checked when the agent is built instead of on every cold start, the workflow driver code ships as plain text without an inline source map in production builds, and error-message formatters are created only when an error needs them. ([#6047](https://github.com/vercel/eve/pull/6047))
- Chat SDK, Discord, Telegram, and Teams now say who answered a question or approval when they edit its prompt, as Slack already does: `Approved by Alice` or `Answered by Alice: Saturday`.
  Each channel records the person behind a principal when that principal sends a message or presses a button, then names them from the settlement's responder. Discord shows a mention, which doesn't notify anyone because the edit allows no mentions. Teams already named who pressed Approve; it now also names people who approve by text or answer questions. A prompt withdrawn without an answer, or answered by someone the channel never saw, reads as before. ([#6110](https://github.com/vercel/eve/pull/6110))
- Speed up `eve build` and `eve dev` by parsing each workflow source once and, when eve is installed, reusing eve's own workflow driver bundle across builds. ([#6215](https://github.com/vercel/eve/pull/6215))
- Removed the Build an Agent tutorial from the docs, and the link to it from the README that `eve init` writes; the old tutorial URLs redirect to the matching guides. ([#5717](https://github.com/vercel/eve/pull/5717))
- Publish `ghcr.io/vercel/eve-git`, eve's default sandbox image plus the GitHub CLI (`gh`), and the same image to Vercel Container Registry as `vcr.vercel.com/vercel/eve/git`.
  Each eve release pins one tag of it, exported as `DEFAULT_EVE_GIT_SANDBOX_IMAGE` from `eve/sandbox/docker` and `VERCEL_EVE_GIT_SANDBOX_IMAGE` from `eve/sandbox/vercel`, and both from `eve/extensions/git/sandbox`, and `latest` moves to the tag of the released eve package.
  Pass the constant as `image` so `installCodeTooling` from `eve/extensions/code/sandbox` finds `gh` and skips its `apt-get` install, which takes about 7 seconds of a first build. A Vercel Sandbox session from a prepared snapshot of the eve-git image runs no base setup command, like the default image. The default image is unchanged. ([#6246](https://github.com/vercel/eve/pull/6246))
- eve now targets Node.js 26: new projects pin `engines.node` and `@types/node` to `26.x`, so Vercel deploys them on the `nodejs26.x` runtime, and the default sandbox image and generated Discord relay Dockerfile run Node.js 26.
  eve still supports Node.js 24 and later. When eve updates the `package.json` of an existing project that pins `engines.node` to another major, such as `24.x`, it now sets `26.x` and prints a warning. SvelteKit apps deployed to Vercel need `@sveltejs/adapter-vercel` 6.3.5 or later to build on Node.js 26. ([#6304](https://github.com/vercel/eve/pull/6304))
- Sessions store much less as conversations grow: each session step now returns its changed values as frozen immer versions of the values it was given, so Workflow stores each step's input as a reference and its output as only what changed, instead of a full copy of the history every step. ([#6219](https://github.com/vercel/eve/pull/6219))
- Slack `onInteraction` actions now include `responseUrl`, the click's `response_url`.
  POST to it to replace or delete the message the click came from, including an ephemeral message, which `chat.update` and `chat.delete` can't change. ([#6247](https://github.com/vercel/eve/pull/6247))
- `webSearch({ provider: "tako" })` selects Tako Search through AI Gateway, which returns web pages and Tako data cards with their rows in one call. `"tako"` also works as a `fallback` for `webSearch({ provider: "native" })`. ([#5880](https://github.com/vercel/eve/pull/5880))
- `eve add channel/telegram` now offers guided setup with Vercel Connect or portable credentials.
  With Connect, it stores the bot token in a Telegram connector and routes the connector's triggers to `/eve/v1/telegram`, so Connect registers and verifies the webhook. With portable credentials, it writes the bot token and a generated webhook secret to `.env.local`. ([#5810](https://github.com/vercel/eve/pull/5810))
- Add `decision <model>` OpenTelemetry spans for `decide`, automatic model selection, and tool approvals, with policy-aware model, usage, cost, and failure metadata that distinguishes refusals from request failures.
  A decision sits under the operation it runs in, or under the turn when model routing runs before the turn's first step. `@vercel/agent-runs` adds `AgentRun.decision` and an optional `AgentTelemetry.activeSpan`, so a decision nests under a host span inside its operation but not under a host span from another trace, such as a workflow step. ([#5349](https://github.com/vercel/eve/pull/5349))
- Session events can now record a call or a content part that its turn made without a model run: `call.requested` accepts an `owner` of `{ turnId }`, and `content.completed` leaves out `runId`, with `scope.turnId` naming the turn.
  The fold, the client's conversation, and the Slack channel place both under their turn. `ContentCompletedData.runId` is optional and `CallOwner` has a third variant in TypeScript, so code that reads `runId` as always present or switches over owners needs a default branch. Stream version 27 also now allows a later release to add call owners, and a reader treats a call whose owner it doesn't know as the session's. ([#5771](https://github.com/vercel/eve/pull/5771))
- Fix `vercelBlob()` from `eve/memory/file/vercel` so a document whose key contains `/` can be read back after it is written.
  Before, such a read returned nothing, so the next write tried to create the document again and failed because it already existed. ([#6106](https://github.com/vercel/eve/pull/6106))
- Update the bundled Workflow runtime to 5.3.0 and create new runs with Workflow spec version 9, which drives each run from one orchestrator.
  Workflow 5.3.0 lets parallel branches advance inline steps without waiting on slower siblings, reuses resolved hooks to skip token lookups on later resumes, and fixes a step that could be created but never run when two executions raced in one process. eve now sets `WORKFLOW_SPEC_VERSION=9` before it creates a world unless `WORKFLOW_SPEC_VERSION` or `WORKFLOW_SEALED_LOG` is already set. Set `WORKFLOW_SPEC_VERSION=8` to keep creating spec 8 runs. Existing runs keep their version. ([#5860](https://github.com/vercel/eve/pull/5860))
- Update the bundled Workflow runtime to 5.4.0.
  Workflow 5.4.0 resumes a parent run once when a child run finishes instead of polling in a step, honors abort signals when waiting for a run to finish on the Vercel World, and recovers Hook token claims left by a crashed process right away on the local World instead of after 30 seconds. ([#5944](https://github.com/vercel/eve/pull/5944))
- Update the bundled Workflow runtime and worlds to the Workflow 5.5.0 release. ([#6219](https://github.com/vercel/eve/pull/6219))

### Bug Fixes

- A successful `endsTurn` call now ends the turn even when the model calls other tools in the same step.
  Those calls still run, including ones that wait for an approval, a sign-in, or a workflow, and the turn ends once they all settle, whatever their outcome. Before, the turn ended only when every call in the step could end it, so `no_reply` called beside another tool started another model call whose text was posted as the reply. ([#6371](https://github.com/vercel/eve/pull/6371))
- eve's two unauthenticated callback routes now resume only the hooks they exist for, so a request that guesses a token can't resume a hook your code created with `createHook()`, or an eve hook the route isn't for. ([#6489](https://github.com/vercel/eve/pull/6489))

  - `/eve/v1/callback/:token` resumes only a call that waits for a remote agent's reply. eve now generates a random token for each message to a remote agent, which adds one workflow step to that message. Someone who knew the run's identifiers could compute the earlier token.
  - `/eve/v1/connections/:name/callback/:attemptId/:token` delivers a sign-in callback only to a session's inbox or to a workflow tool's own sign-in hook.

  Both routes answer `404` for any other token. Don't start a `createHook()` token with `eve:`, because eve reserves that prefix for its own hooks.

  On Vercel, callbacks go to the current production deployment, but a workflow tool run or a task keeps running on the deployment that started it. Once production runs this release, a run on a deployment with an earlier release no longer receives a remote agent's reply, or a sign-in that a `"use step"` function asked for, and its call keeps waiting. That includes a task a session keeps after it moves to the new deployment, for as long as the task lives. If your agent calls remote agents or signs in from workflow steps, end its sessions after production runs this release, and start new ones. A sign-in link from a session that still runs on eve 0.56 or earlier is refused too.
- Fix durable agent traces keeping every finished turn that called tools in parallel: each one stayed in the session's serialized context, so step inputs grew with every turn.
  A checkpoint this process had already written, read back through another execution context, was treated as another process's write and forked the turn's trace tree; the stale copy then overwrote the tool completions and the checkpoint was never deleted. A replaced tree now also stops persisting. ([#5835](https://github.com/vercel/eve/pull/5835))
- AI SDK telemetry integrations such as Sentry's now receive model and `decide()` prompts and responses whenever the `otel()` trace policy or any instrumentation file's `tracePolicy` allows content, without an `otelIntegration()` destination.
  Starting with `ai@7.0.163`, the AI SDK removes content from telemetry when a call disables `recordInputs` or `recordOutputs`. Before this release, eve disabled both on every model call in apps without an OpenTelemetry destination, so a Sentry-only setup lost prompts, responses, and token usage. Apps that added an empty `otelIntegration({})` only to work around this can remove it.
  In apps without OpenTelemetry, `decide()` calls previously left these settings unset, so AI SDK integrations received decision content for every conversation. They now follow the same rules as model calls: content for public conversations and in development by default, and otherwise only when a trace policy allows it. ([#6234](https://github.com/vercel/eve/pull/6234))
- User-role instructions, static and dynamic, now join the conversation the same way: once ahead of the next turn's input, again when their content changes, and again after a compaction or clear removes them from the history.
  A newer deployment that changes a static user-role instruction adds the new text to existing sessions instead of keeping the text the session started with. Sessions that already hold an instruction don't receive it twice. ([#5638](https://github.com/vercel/eve/pull/5638))
- Every eve build now reads `paths` aliases from the authored package's own `tsconfig.json` or `jsconfig.json`, and an asset import that leaves the authored package fails the build.
  The Nitro host, authored module bundles, and the workflow driver share one resolver. The workflow driver no longer searches parent directories for a config, and an agent directory without its own `package.json` uses the enclosing package's config in every build. Before, only `?raw` asset imports were checked against the package root; now plain imports such as `import notes from "../../notes.txt"` are checked too. If a build fails with "resolves outside package root", move the file into the authored package or into the workspace package that imports it. ([#5879](https://github.com/vercel/eve/pull/5879))
- Let `auto()` route messages longer than 16,000 characters using the configured decision provider's input limits.
  The decider receives the full text of the turn's opening input and up to seven earlier user and assistant messages. Larger inputs can increase decision cost and latency. Provider input-limit errors use the configured `fallback`, like other decision failures. ([#6273](https://github.com/vercel/eve/pull/6273))
- Model calls made by `decide()` from `eve/ai`, and so by `auto()` and approval `auto()`, now count toward the session's usage and `limits.sessionUsage`. ([#5638](https://github.com/vercel/eve/pull/5638))
- When a finished `bash` command's output is truncated, the result again keeps the start of a very long last line and the lines before it.
  The truncation note again gives the whole output's line count (`showing last N of M lines`), and memory stays bounded however much the command prints.
  Thanks @zackleman for reporting this in #5925 and for the implementation plan this fix follows. ([#6248](https://github.com/vercel/eve/pull/6248))
- Limit MCP tool validation feedback to ten issues and 4096 characters, and stop published tools' JSON Schema validation at the first failure. ([#6347](https://github.com/vercel/eve/pull/6347))
- Inline tool execution now requires permission from eve's approval gate.
  When a person answers the same call more than once, eve uses their latest answer. ([#5638](https://github.com/vercel/eve/pull/5638))
- A cancelled sign-in is no longer asked for again in the same turn, and a scheduled run never asks for a sign-in.
  When a new message cancels an open sign-in, later calls in that turn that need the same grant fail with `reason: "sign_in_cancelled"` instead of posting another sign-in prompt. A turn a schedule started, including a scheduled send into an existing conversation, fails calls that need a sign-in with `reason: "sign_in_unavailable"`. In both cases the model is told to say the action needs that access. A later message from the person asks again. ([#6003](https://github.com/vercel/eve/pull/6003))
- eve now records which of its catalog tools a session has been offered in the same session state as its other definitions, rather than under a separate context key.
  A session an earlier deployment ran still keeps every catalog tool it was offered. ([#5638](https://github.com/vercel/eve/pull/5638))
- A channel route whose path ends in a file extension, such as `/.well-known/agent-card.json` or `/robots.txt`, now builds and serves its handler.
  Thanks @mattcreager for reporting this and tracing it to the route module ids in #5742. ([#5744](https://github.com/vercel/eve/pull/5744))
- Under `eve dev`, eve now throws if a tool call starts before its approval is accepted, or names a different approval as what cleared it. ([#5638](https://github.com/vercel/eve/pull/5638))
- Compacting a session between turns no longer repeats the last question after its answer, so the next turn's new message follows the summary and recent history instead of an already-answered question. ([#5638](https://github.com/vercel/eve/pull/5638))
- Compaction now summarizes directly and must bring the input under half the context window on the provider's token count, so a long session compacts once instead of several times in a row.
  It no longer caps old tool output first. A compaction whose result is still over the threshold on the next call skips the stage that fell short. ([#6126](https://github.com/vercel/eve/pull/6126))
- A context compaction's summary request during a turn now exports its own `chat <model>` span under the turn's `invoke_agent` span, with its token usage, cost, and `ai.settings.context.eve.compaction.request=summary`, so traces no longer undercount compacting turns.
  Model spans now also carry `agent.turn.id`. `@vercel/agent-runs` adds `TurnOperation.modelCall` for model calls a turn makes outside its steps.
  Thanks @zackleman for reporting this in #5922. ([#6251](https://github.com/vercel/eve/pull/6251))
- Sessions that switch back to a model now check its retained token measurement as well as the latest measurement, reducing compaction between steps.
  Different models' tokenizers can count the same history very differently. eve judged each call by the token count the previous call reported, so after switching to a model whose tokenizer counts higher, the history could cross the compaction threshold during the turn's first step and be rewritten before the next step, invalidating the prompt cache a second time in one turn. eve now keeps each model's latest measurement until history is rewritten. Before each call, eve uses the larger count after estimating additions from both the selected model's measurement and the latest measurement. A model without a retained measurement still falls back to the latest one. ([#6186](https://github.com/vercel/eve/pull/6186))
- Computer use installs again because the sandbox takes the Firefox ESR line Mozilla currently serves instead of requiring ESR 140, which Mozilla no longer offers.
  The managed Firefox profile also skips the Terms of Use dialog that ESR 153 opens over the first page. `COMPUTER_USE_REVALIDATION_KEY` changes, so templates that include it rebuild and drop the cached ESR 140, which no longer gets security fixes. Thanks @treydoe1 for reporting this in #5829. ([#5831](https://github.com/vercel/eve/pull/5831))
- Default scaffolded projects to `@vercel/connect@2.7.0` and require `^2.7.0` for the optional `@vercel/connect` peer. ([#5733](https://github.com/vercel/eve/pull/5733))
- Keep child questions and approvals answerable while a serving task remains active after replying to its original call.
  Upgrading a session whose history was cleared or compacted also restores its dynamic user instructions before the next model call. ([#5638](https://github.com/vercel/eve/pull/5638))
- When a session stream write fails, the turn step now stops writing and fails at once, so Workflow retries it with a fresh stream, instead of retrying the model call, steering, or reporting a model call failure to the stream that just failed.
  Previously, eve read a failed write as a model call error: it retried the provider request, logged that it was "parking session for retry by the user", and tried to write a failure that could never arrive. The retried step closes the model attempt the write cut as `abandoned`, as it does for any interrupted step.
  Thanks @zackleman for reporting this in #5917. ([#6264](https://github.com/vercel/eve/pull/6264))
- Fix tool-stub validation for memory-only agents, mounted dynamic connection names, and sandbox skill files when an earlier definition starts offering a colliding skill.
  The chosen model also remains visible to session code across separately bundled runtime modules. ([#5638](https://github.com/vercel/eve/pull/5638))
- Update eve's bundled dependencies, including the AI SDK, Vercel SDKs, Chat SDK, and MCP, to their latest releases, and OpenTelemetry to its latest 2.x releases.
  eve now requires `ai` 7.0.172 or later.
  YAML frontmatter, eval data files, and OpenAPI specs now parse with js-yaml 5 and YAML 1.2 values. An unquoted date such as `2024-01-02` loads as a string instead of a `Date`, and a `0b` binary literal such as `0b101` loads as a string instead of a number. The YAML 1.1 tags `!!timestamp`, `!!binary`, `!!set`, `!!omap`, and `!!pairs` are no longer recognized, and a mapping with a non-scalar key, such as `? [a]`, throws. `<<` merge keys still work.
  MCP connections over Streamable HTTP now fail when the `server/discover` request fails before the server answers, instead of retrying with `initialize`. Set `protocolVersionDiscovery: false` for a server that can't handle that request. Servers that answer `server/discover` with a JSON-RPC error or an HTTP error status other than `401` still use `initialize`, and servers that reject the protocol version with a supported legacy version still negotiate it. ([#6378](https://github.com/vercel/eve/pull/6378))
- `eve dev` now resolves a string agent model through a custom `globalThis.AI_SDK_DEFAULT_PROVIDER`, as `eve start` does, instead of routing it to the local AI Gateway connection. ([#5789](https://github.com/vercel/eve/pull/5789))
- `eve dev` no longer answers every second request with an empty `400 Bad Request` when the client sends `Connection: close` and the agent replies with a keep-alive response such as an MCP SSE stream, as happens behind the `vercel dev` proxy. ([#6298](https://github.com/vercel/eve/pull/6298))
- Dynamic connection resolvers can exchange names within one evaluation without a transient collision, and namespaced tools and skills retain their full name-length validation. ([#5638](https://github.com/vercel/eve/pull/5638))
- Dynamic values evaluated before a model call now see the task results and `[Tasks]` note that call delivers, so a dynamic model can react to a background task's result in the same step. ([#6185](https://github.com/vercel/eve/pull/6185))
- Answer workflow tool calls from a model response that ended early (finish reason `length` or `other`) as not run, like other skipped calls, instead of starting their workflows without deciding their approval. ([#6010](https://github.com/vercel/eve/pull/6010))
- Fix release asset uploads failing with 401 through the git extension's `gh` tool.
  The credential lease now covers `uploads.github.com`, not only `api.github.com` and `github.com`. A 401 there was read as a revoked token and opened a sign-in for a user who was already signed in.
  When Vercel Connect starts an authorization without a sign-in URL or device code, the user-scoped GitHub sign-in now fails with `ConnectionAuthorizationFailedError` instead of opening a sign-in prompt with no link. ([#5852](https://github.com/vercel/eve/pull/5852))
- A turn whose step fails every Workflow retry now settles `failed` with code `TURN_FAILED`, a fixed message, and an error id, instead of the thrown error's class and raw message, which could carry prompt text or tool input.
  eve's own log line for the failure records that error id and the thrown error's class, but not its message or details, and the recovery step's stored input carries only the class. Workflow's own step-failure log still includes the error's stack.
  A turn cancelled while its failing step was between retries now settles `cancelled` and keeps its input in history, instead of settling `failed` with the step's error.
  Thanks @zackleman for reporting this and proposing the fix in #5915. ([#6261](https://github.com/vercel/eve/pull/6261))
- Update vulnerable dependencies and bound MCP tool input validation to prevent excessive memory use. ([#6177](https://github.com/vercel/eve/pull/6177))
- Fix signed inbox handles so follow-up messages can skip repeated hook lookups when `EVE_INBOX_HANDLE_SECRET` is set and the world supports guarded hook resumes. ([#5904](https://github.com/vercel/eve/pull/5904))
- Fixed a parent session crediting or refusing the wrong person's answer when several people answer a subagent's approval before the subagent settles it, including for remote and protocol 2 subagents. ([#6165](https://github.com/vercel/eve/pull/6165))
- When AI Gateway cuts a model stream at its maximum duration, eve now retries it once instead of up to three times.
  The error hint now says that eve already retried the request and suggests smaller turns or another model. ([#6159](https://github.com/vercel/eve/pull/6159))
- A `gh` command whose lock was taken over after 10 minutes no longer clears the next command's GitHub credential when it finishes. ([#6189](https://github.com/vercel/eve/pull/6189))
- Subagents that share a sandbox no longer trigger spurious GitHub sign-ins when they run `gh` commands at the same time.
  The `gh` tool's credential lease replaces the sandbox's network policy for the duration of one command. Leases were serialized per session, so sessions sharing a sandbox, such as parallel subagents, could replace or clear each other's credential mid-command; the stranded command got a 401 from GitHub, which asked the user to sign in again even though their grant was valid. Leases are now serialized per sandbox by a lock inside the sandbox, which works across processes. A command waits up to a minute for another to finish, then fails with a retryable error. ([#6029](https://github.com/vercel/eve/pull/6029))
- Reword the GitHub sign-in failure message so it says plainly that the person does not have access yet and how to get it. ([#5998](https://github.com/vercel/eve/pull/5998))
- A workflow tool's question that reaches the session after its turn was cancelled no longer fails the session: eve drops it, and the next message starts a turn. ([#5638](https://github.com/vercel/eve/pull/5638))
- Turns no longer resume a session's sandbox in the background when they start, so a turn that never uses the sandbox no longer wakes it; the first tool or file operation that needs it resumes it instead. ([#6187](https://github.com/vercel/eve/pull/6187))
- Make local world stream reads scale with new chunks: a repeated `getInfo` or cursor `getChunks` on a long stream no longer reopens every earlier chunk file. ([#5910](https://github.com/vercel/eve/pull/5910))
- Fix local-world sessions that stalled after `eve start` or `eve dev --resume` restarted mid-turn: a turn waiting on a timer, such as `sleep`, now wakes on time, and a step that was running when the previous process stopped runs again right away instead of after about 14 minutes.
  The timer fix applies to spec 9 runs, which eve now creates by default. The step fix applies to spec 8 runs, including every session created before eve moved to spec 9. For those runs, the interrupted attempt counts toward the step's retries, so a workflow tool step with `maxRetries: 0` that was running when the process stopped fails on restart instead of running again. Run one process per `.eve/.workflow-data` directory: recovery treats steps started before it booted as abandoned. ([#5873](https://github.com/vercel/eve/pull/5873))
- Memory slots and schedule collections now offer their tools themselves, so agent info no longer lists them as generated dynamic tool files.
  A tool file at `agent/tools/<slot>.ts` or `agent/tools/schedule__<name>.ts` still replaces those tools, and `disableTool()` there still removes them. Sessions and approvals parked across the upgrade keep working. ([#5638](https://github.com/vercel/eve/pull/5638))
- Name the memory store on memory provider tool calls, so a trace query by `gen_ai.memory.store.id` finds a scope's tool reads and writes as well as its recall and capture.
  The `execute_tool` span of a memory provider tool, such as `profile__save`, now carries `gen_ai.memory.store.id` and `agent.memory.slot`, matching the `search_memory` and `upsert_memory` spans of the same slot. The store ID is the slot's opaque scope key, so it is recorded whatever the trace policy captures. `@vercel/agent-runs` adds an optional `memory` lifecycle to `ActiveOperation` on tool operations to record it. ([#6147](https://github.com/vercel/eve/pull/6147))
- Agent builds now build a workspace extension that only another workspace extension mounts or depends on, instead of failing with a missing compatibility manifest on a clean checkout. ([#6160](https://github.com/vercel/eve/pull/6160))
- Keep a session open when its requests outgrow the compaction threshold or the model's context window.
  When the agent's instructions, tools, memory, and context leave no room under `compaction.threshold`, eve logs a warning and compacts against the model's context window instead of ending the session with `COMPACTION_FAILED`. When they don't fit the window either, only the turn fails with `COMPACTION_FAILED`. When a provider rejects a request as longer than the model's context window, only the turn fails with `MODEL_CALL_FAILED`, and the session can receive another message.
  Thanks @zackleman for reporting this in #5921. ([#6262](https://github.com/vercel/eve/pull/6262))
- The Vercel project overview card now shows the agents' tools, schedules, and connections for a Next.js app that hosts an `agents/` workspace through `withEve` from `eve/next`.
  During `next build`, `withEve` now writes the workspace's `.eve/agent-summary.json` index, the same index that `withEve` from `eve/vercel` writes since #5710. Standalone agents and agents configured with the `agents` option do not change. ([#6163](https://github.com/vercel/eve/pull/6163))
- A `HEAD` request to a channel path that declares `GET` but not `HEAD` now gets `405 Method Not Allowed` with an `Allow` header instead of `404`, and the `GET` handler doesn't run.
  Declare `HEAD()` on a path to answer `HEAD` requests there, under any parameter name: `HEAD("/items/:itemId")` answers for `GET("/items/:id")`. Paths that already declare `HEAD()`, such as `/` and `/eve/v1/health`, are unchanged. On a CORS-enabled path, the `405` carries the CORS headers, so a browser can read it.
  `eve build` and `eve dev` no longer merge the app root's `nitro.config`, `.nitrorc`, or `.env` files into eve's own Nitro host, and no longer serve an app-root `server.*` or `index.html` as a catch-all in front of eve's routes. A Nitro app that shares its root with an eve agent, such as a TanStack Start host, keeps its Nitro configuration to itself. eve still loads `.env`, `.env.local`, `.env.development`, and `.env.development.local` for `eve dev` through its own environment handling, and still serves files in an app-root `public/` directory as static files.
  `eve dev` now rebuilds its host when a connection turns on events or an extension mount changes the package export it imports. Before, those edits reused the running host, so the event receiver route or the new mount stayed missing until `eve dev` restarted. ([#5692](https://github.com/vercel/eve/pull/5692))
- Upgrade Nitro to 3.0.261103-rc, the first Nitro 3 release candidate eve builds on.
  eve now declares Rolldown 1.2.16 itself and hands that copy to Nitro, so a plain npm install builds without relying on another package to provide Rolldown, and Nitro never installs a package into your app on demand. Importing `nitro/storage`, `nitro/kv`, or `nitro/database` from agent code now fails the build with an explanation instead of pulling in storage drivers. A request with a method its path doesn't declare, other than `HEAD`, now gets `405 Method Not Allowed` with an `Allow` header instead of `404`. `eve dev` runs on env-runner 0.3, and a stopped `eve start` server runs Nitro's close hooks and exits on its own.
  Thanks @pi0 for the investigation in #5167. ([#5870](https://github.com/vercel/eve/pull/5870))
- Background work a channel route registers with `waitUntil` while its streamed response is still being sent now runs to completion on hosted platforms, instead of being dropped.
  Channel route `params` keep encoded path separators (`%2F` and `%5C`) encoded, so a param can no longer contain a `/` or `\` that the request path never had. Other percent-encoded characters are still decoded, so `/files/caf%C3%A9` gives `café`; a handler that expected `%2F` decoded to `/` must now decode it itself.
  Agent text that mentions a Nitro build constant such as `import.meta.dev` now reaches production builds unchanged, instead of being rewritten to its value or failing the build. Skill files are embedded in the server bundle instead of Nitro server assets, so hosted output no longer ships Nitro's storage layer unless authored code imports Nitro storage itself.
  A channel path that declares both `GET()` and `WS()` now accepts WebSocket upgrades, which the `GET` route used to answer as a plain HTTP request. WebSocket routes register for `GET` only, the method an upgrade uses. Because one handler serves both, the two routes must name their path parameters the same way; `eve build` rejects a pair such as `GET("/rooms/:id")` and `WS("/rooms/:room")`.
  Vercel service builds keep the schedule consumer function and its queue trigger, so dynamic schedules deliver their occurrences.
  `eve start` now runs the server's shutdown hooks, such as flushing instrumentation, when it stops the server in an environment that sets `CI`. The built server no longer inherits `CI` or `NITRO_UNIX_SOCKET` from `eve start`.
  A server without eve's workflow program runtime installed now fails a generated workflow program with an error that explains why, instead of importing the runtime from a path hosted output can't resolve. ([#5698](https://github.com/vercel/eve/pull/5698))
- eve now compiles an agent's dynamic tool, skill, connection, and instructions files, hooks, and memories to one list in the compiled manifest, and runs them as definitions of one shape.
  Rebuild agents after upgrading; authored files don't change. ([#5638](https://github.com/vercel/eve/pull/5638))
- The discovery manifest in `.eve/discovery/agent-discovery-manifest.json` now lists an agent's authored files in one `sources` array, with each file's kind given by its path, instead of one array per kind. ([#5638](https://github.com/vercel/eve/pull/5638))
- Session history now changes in one place, which checks every message as it joins, and under `eve dev` fails a step whose tool results don't follow the calls they answer.
  A turn that fails after the model delivered its structured reply keeps that reply in history instead of an unanswered `eve__reply` call. A compaction whose summary model fails to resolve now appears on the stream as a failed compaction instead of failing the turn before it starts. ([#5638](https://github.com/vercel/eve/pull/5638))
- The model no longer sees an "awaiting approval" note in history after the approval it describes is answered or dropped, because eve now tells each model call about pending approvals from the session's current state instead of writing a note into history when the call parks. ([#5638](https://github.com/vercel/eve/pull/5638))
- An agent or `serve` tool call whose `taskId` is the placeholder string `"undefined"` or `"null"` now starts a new task instead of failing with `UNKNOWN_TASK`.
  Some models send these placeholders instead of omitting the optional `taskId`. An empty `taskId` already started a new task. ([#6183](https://github.com/vercel/eve/pull/6183))
- Sessions that started on eve 0.69 through 0.83 and delegated to a subagent now move to the new deployment instead of staying on the old one until they end.
  An idle resumable task no longer keeps such a session on its earlier deployment: the move ends the task's old run, and the model starts a new task on the current build when it needs one. A task that is still working, or has results the model hasn't read, still keeps the session where it is until that clears.
  Thanks @zackleman for reporting this and for the implementation plan in #5927. ([#6260](https://github.com/vercel/eve/pull/6260))
- eve now renders each model call's system prompt from the current deployment's agent files instead of storing it with the session.
  Session checkpoints move to version 19, without `agent.system`. A deployment from before this change refuses to take over a session this one wrote, so the session stays on the deployment that wrote it, such as after a rollback. ([#5638](https://github.com/vercel/eve/pull/5638))
- Show the expected GitHub-side result as the gh tool's activity label instead of the generic tool name. ([#5668](https://github.com/vercel/eve/pull/5668))
- Fix workflow hook ownership checks and preserve workflow error types and retry timing.
  `hook.getConflict()` now returns the existing owner's run ID inside workflow bodies. `FatalError` and `RetryableError` caught from steps retain their class identity, and workflow-created `RetryableError` values honor `retryAfter`. ([#5937](https://github.com/vercel/eve/pull/5937))
- Allow dynamic schedules on Vercel preview and custom-environment deployments instead of rejecting operations outside production.
  The default Vercel provider uses the deployment's OIDC credentials to access its own schedule track. Preview schedules remain separate from production schedules. ([#5946](https://github.com/vercel/eve/pull/5946))
- Answers eve discards, such as an empty answer it asks the model for again or a `content-filter` answer that fails the turn, now record their usage on the session stream and count toward session usage and `limits.sessionUsage`, like a steered answer always has.
  A reissued answer's `usage.recorded` follows its `model.retried`; a failed run's follows its `model.settled`. Thanks @zackleman for reporting this in #5918. ([#6253](https://github.com/vercel/eve/pull/6253))
- A prompt that OpenAI refuses for possible cybersecurity (`cyber_policy`) or biological (`bio_policy`) risk now fails only its turn instead of ending the session. ([#5772](https://github.com/vercel/eve/pull/5772))
- Start a fresh session when a channel message reaches a session whose Vercel deployment was deleted, instead of failing with `RunKeyFetchError`.
  Thanks @kashifrayani for diagnosing the channel failure in #5261. ([#5954](https://github.com/vercel/eve/pull/5954))
- Replace the vendored Turndown dependency with a small linear-time HTML-to-Markdown converter for web fetch and Microsoft Teams messages. ([#6220](https://github.com/vercel/eve/pull/6220))
- Retry model calls that AI Gateway aborts with `gateway_stream_timeout` instead of parking the session after the first cut stream.
  Thanks @Benny-Gil for the original fix in #3108. ([#4558](https://github.com/vercel/eve/pull/4558))
- Model calls now retry when a stream chunk fails the provider's schema (`AI_TypeValidationError`) or when AI Gateway's provider stream ends before the response finishes (`gateway_stream_terminated`).
  Thanks @zackleman for reporting these in #5911 and #5912. ([#6249](https://github.com/vercel/eve/pull/6249))
- A root session whose `otel({ tracePolicy })` withholds inputs or outputs, or drops the trace, no longer tags its workflow run as content-visible, so observability stops showing run data the policy excludes.
  A trace policy can only hide content its audience would show by default. A private or unknown-audience run stays hidden even when its policy records content, because Agent Runs' `exportPolicy` may still redact those spans. Sessions without OpenTelemetry keep the audience default.
  Thanks @zackleman for reporting the related visibility gap in #5931. ([#6294](https://github.com/vercel/eve/pull/6294))
- Only sign-ins the runtime starts can hold a turn.
  A tool result shaped like a sign-in request, such as JSON from an MCP or OpenAPI connection, no longer opens a sign-in or changes who the turn runs as. ([#5790](https://github.com/vercel/eve/pull/5790))
- Fail closed for repository-based authorization policies when GitHub commands use a caller's unscoped token.
  User-mode `authorize` callbacks always receive `repository: null`, regardless of the command's declaration. Use GitHub App tokens with a full `owner/name` declaration for repository allowlists. Policies that intentionally permit the caller's full GitHub access can continue to authorize through `auth`. ([#5903](https://github.com/vercel/eve/pull/5903))
- Fix `eve dev` requests that use a sandbox failing with `ENOENT … sandbox-preparation.lock` when another request finished preparing sandboxes at the same time.
  These requests now wait for the other request and continue, as they already did while preparation was in progress. ([#6388](https://github.com/vercel/eve/pull/6388))
- The experimental Vercel schedule provider bundles Schedules SDK 0.0.3, the first stable release after alpha.19. ([#6027](https://github.com/vercel/eve/pull/6027))
- Fix delays and failures in server shutdown, session streams, successor sessions, and `eve dev` startup, and start every `eve` command faster. ([#6349](https://github.com/vercel/eve/pull/6349))

  - A self-hosted eve server exits promptly after SIGTERM or SIGINT, including after it ran sessions.
  - `session.stream()` stops reading a session's events as soon as a channel stops iterating it.
  - A successor session starts its next turn at once when the run it moved from has already ended, instead of up to 10 s later.
  - `eve dev` no longer fails requests that arrive during startup with a `LoadCompiledManifestError`.
  - Every `eve` command starts faster by loading the inspection code for `eve remote info --url` only when that command runs.
- A turn's input now joins history before its first model call, so a model call that fails keeps the person's message for the next turn.
  A response the provider filters is the exception: a refusal note replaces its turn's input, so the next turn doesn't send that input again. Completed tool calls and their results stay in history, so the model knows which actions already ran.
  A compaction now opens only once it summarizes or rewrites the history, so `session.compact()` records no change when its model doesn't resolve or the history has nothing to compact. ([#5638](https://github.com/vercel/eve/pull/5638))
- eve's session loop now runs as a kernel that owns every session transition, with no change in behavior. ([#5638](https://github.com/vercel/eve/pull/5638))
- Report a sign-in the runtime cancelled (withdrawn, interrupted, or abandoned) as "sign-in cancelled" in Slack and other channels, instead of a red error with the internal reason code, such as `(turn-cancelled)`.
  The GitHub sign-in's failure message now tells the person how to retry. ([#5994](https://github.com/vercel/eve/pull/5994))
- One answer now settles every parallel subagent waiting on the same Vercel Connect sign-in for the same person.
  Signing in on any one of their sign-in cards completes every other subagent waiting on that grant, and declining one declines the others, so none of them asks again this turn. A sign-in callback with the provider's `access_denied` now settles the sign-in as declined rather than as a retryable failure. A failed sign-in still settles only its own card. The parent calls each subagent's own callback, and each subagent settles it under its own principal, so no principal or credential passes between them. Sign-ins without a grant, for another principal, or minted by another deployment are still answered one by one. ([#6086](https://github.com/vercel/eve/pull/6086))
- Prevent `gh-signed-commit` from publishing another file's contents for paths that resemble Git stage syntax or silently losing file modes and types.
  The command now reads staged paths literally and rejects additions or updates involving executable files, symlinks, submodules, or mode changes before contacting GitHub. Staged changes remain intact; publish unsupported changes with native Git and a configured signing key. ([#5863](https://github.com/vercel/eve/pull/5863))
- Deliver Slack DM thread replies posted with "Also send to direct message" to the agent.
  Thanks @dohooo for reporting this in #5774. ([#5776](https://github.com/vercel/eve/pull/5776))
- Slack no longer copies a direct-message question's answer into the shared thread: once the request settles, the thread's `Waiting on a response` note says only who answered, while the DM card still shows the answer.
  Approval notes still name the decision, such as `Answered: Approve`. ([#6041](https://github.com/vercel/eve/pull/6041))
- Keep an answered ephemeral Slack card in its thread instead of also showing it at the top of the channel. ([#6381](https://github.com/vercel/eve/pull/6381))
- Remove a Slack sign-in prompt when its Cancel button is clicked after the held turn has already ended, and log when Slack refuses to delete the prompt. ([#5995](https://github.com/vercel/eve/pull/5995))
- Drop the redundant "Only you can see this message" from the Slack sign-in card; Slack already labels ephemeral messages "Only visible to you". ([#6002](https://github.com/vercel/eve/pull/6002))
- Send a Slack sign-in prompt to the person's DM when the session has no thread, instead of posting a status top-level in the channel.
  The DM names the channel the request came from, is edited in place with the outcome, and needs no Slack scope beyond `chat:write`. If the DM can't be sent, eve posts in the channel as before. Threaded sessions and code channels are unchanged. ([#6007](https://github.com/vercel/eve/pull/6007))
- Steering no longer discards a model call that is streaming a tool call's input, so the model doesn't write a long input twice.
  The call finishes, the tool runs, and the new message applies at the next step boundary in the same turn.
  Thanks @zackleman for reporting this and proposing the fix in #5929. ([#6257](https://github.com/vercel/eve/pull/6257))
- Ending a stranded session now writes the same checked commit as any other session end.
  A stranded stream that never recorded `session.started`, such as one an older deployment opened, gets it in the commit that ends the session. ([#5638](https://github.com/vercel/eve/pull/5638))
- Fixed subagent approvals answered from Slack, or with any `state` on the response, failing the subagent with "Session delivery has no identity" instead of running the approved call.
  Thanks @Phelickz for reporting this in #5726. ([#5728](https://github.com/vercel/eve/pull/5728))
- Keep the head of a task result line that overflows the 50 KB budget instead of replacing it with `[truncated]`, so a one-line JSON result past the budget still reaches the model.
  Thanks @nsxdavid for reporting this in #5746. ([#5748](https://github.com/vercel/eve/pull/5748))
- When `eve__task_wait` returns with one task's result while others are still working, the result now tells the model to wait again if its reply needs the rest, so it no longer sends a partial answer first. ([#6380](https://github.com/vercel/eve/pull/6380))
- `eve__task_wait` now waits at most 30 minutes when a call omits `timeoutSeconds`, so a task that never reports can't hold a turn open indefinitely. ([#5300](https://github.com/vercel/eve/pull/5300))
- AI SDK telemetry integrations no longer receive tool arguments, results, or raw errors for a call whose `recordInputs` or `recordOutputs` setting is off.
  eve runs agent tools itself, so the AI SDK does not filter their telemetry events. eve now removes the excluded content before it calls each integration, the same way the AI SDK filters the events it sends. Integrations that ignore the per-call settings, such as Sentry's eve integration, previously recorded tool arguments for private conversations. ([#6238](https://github.com/vercel/eve/pull/6238))
- Make connection sign-ins countable in traces: each sign-in span names its agent, a failed sign-in records its reason, and a call a connection refused records which connection and why.
  `agent.approval` spans now carry `gen_ai.agent.name` and `agent.name`, so a query scoped to one agent no longer drops its sign-in prompts. A sign-in that fails with a reason code such as `access_denied` records it as `agent.connection.authorization.reason`; a sign-in that ends any other way, such as one a new message withdrew, records none. A tool call that fails with `ConnectionAuthorizationFailedError`, including one that never asked anyone to sign in, such as `principal_required` or `sign_in_unavailable` in a turn a schedule started, records `eve.connection.name` and `agent.connection.authorization.reason` on its `execute_tool` span. Only reason codes are recorded: a free-text reason or error message stays off the span whatever the trace policy records. ([#6078](https://github.com/vercel/eve/pull/6078))
- Sessions recorded before eve 1.0 now read the way a current eve records them, and opening a subagent's stream through such a parent no longer re-reads the parent's whole history on every open and reconnect, which could make long sessions answer 404 `descendant_unavailable`.
  eve now verifies the child against only the parent's stored line at the requested position, whichever eve version wrote it.
  A question or approval that a subagent relayed before eve 1.0 now reads as a current relayed request: it names the task it came from when there is one, and carries the subagent's session, request, and the call it asks about. A relayed approval no longer reads as an approval of the parent's own subagent call.
  Turns recorded before eve 1.0 now keep their trace context when read: each converted `turn.started` carries the `trace` its stored line recorded, as a turn a current eve runs does. A malformed recorded trace reads as absent instead of failing the line's schema.
  Thanks @zackleman for reporting these in #5928, #5933, and #5934. ([#6250](https://github.com/vercel/eve/pull/6250))
- Vercel builds without `VERCEL_OIDC_TOKEN` no longer fail for agents whose sandbox templates have nothing to prepare, such as a freshly scaffolded agent with no sandbox, skills, or workspace files.
  Templates with a `prepare` callback, managed workspace or skill files, or a Vercel `source` still require the token. Builds without it fail with the instruction to run `vercel link` and `vercel pull`. Unrelated provider preparation errors retain their original messages. ([#6184](https://github.com/vercel/eve/pull/6184))
- Fixed a session on `VercelSandbox` failing every turn after its stopped sandbox's snapshot expired. eve now starts a fresh sandbox for the session, as it does when the sandbox is gone.
  Thanks @BilalAtique for reporting this in #4393 and @mahirhir for the reproduction. ([#6182](https://github.com/vercel/eve/pull/6182))
- Vercel sandboxes refresh or replace expired and near-expiry `VERCEL_OIDC_TOKEN` credentials before template builds to avoid 403 `invalidToken` errors.
  When `VERCEL_TEAM_ID` (or `VERCEL_ORG_ID`) and `VERCEL_PROJECT_ID` were set, eve used `VERCEL_OIDC_TOKEN` directly without checking its expiry, so a build that started after the token expired failed while preparing sandbox templates. eve now resolves the OIDC token through the Vercel OIDC helper, which attempts refresh within five minutes of expiry, and falls back to `VERCEL_TOKEN` when it is set and the OIDC token can't be used. ([#6188](https://github.com/vercel/eve/pull/6188))
- Vercel sandboxes created without a snapshot now receive their configured network policy at creation, so an interrupted first open cannot leave them with unrestricted network access.
  Base setup needs no network access. Reopening a sandbox preserves its live policy, including changes made through `setNetworkPolicy()`, rather than applying changed open options.
  Existing sandboxes are not migrated or reset. Recycle any sandbox that may have been left unrestricted by an interrupted initialization before this fix. ([#6042](https://github.com/vercel/eve/pull/6042))
- Fix `eve/react` and `eve/client` throwing `ReferenceError: e is not defined` in production builds from custom webpack setups older than 5.90. ([#5042](https://github.com/vercel/eve/pull/5042))
- Show workspace agents on the Vercel project overview card when `vercel.ts` composes them with `withEve`.
  `withEve` now writes the root `.eve/agent-summary.json` index that points Vercel at each member's summary, matching the hostless `eve build` path. Thanks @cnaccio for reporting this in #5706. ([#5710](https://github.com/vercel/eve/pull/5710))
- `defineWorkflowTool` now types the output that `endsTurn` and `toModelOutput` receive the way eve produces it.
  A generator body's output includes its return value, not only its yields. A tool with an `outputSchema` gets that schema's output, as the definition `defineWorkflowTool` returns already does. ([#6430](https://github.com/vercel/eve/pull/6430))
- Workflow and step modules can now embed files from `node_modules` with relative asset imports.
  Before, `eve build` failed with `UNLOADABLE_DEPENDENCY` for an import such as `../node_modules/pkg/README.md?raw`, even though the same import worked in a tool. Thanks @mikestevenson-aries for reporting this in #5847. ([#5849](https://github.com/vercel/eve/pull/5849))
- Throw a clear, non-retrying error when a `defineState()` handle is read or updated inside a workflow tool's `"use step"` function.
  A step runs outside the session that owns the state, so `get()` silently returned `initial()` and `update()` silently discarded its write. Code that relied on that now fails the step without a retry. Return the value from the workflow tool and update state in a `call.settled` hook instead; see the [State](https://eve.dev/docs/concepts/state#update-state-from-a-workflow-tool) docs. ([#6201](https://github.com/vercel/eve/pull/6201))
- Self-hosted eve servers now close their Workflow world on shutdown, so a pending workflow `sleep` or delivery retry no longer holds the process open until the supervisor kills it.
  If closing the world fails or takes longer than 5 seconds, eve logs it and still runs the rest of its shutdown, including sandbox shutdown and the final trace flush. ([#5879](https://github.com/vercel/eve/pull/5879))
- `eve build`, `eve dev`, and `eve eval` now build a workspace extension after the workspace extensions it depends on, so an extension whose subagent mounts another workspace extension builds from a clean checkout.
  Thanks @dretanacr for reporting this in #5837 and for the implementation plan. ([#5839](https://github.com/vercel/eve/pull/5839))

## 1.0.0-rc.18

Released 2026-11-14 · [Compare with 1.0.0-rc.17](https://github.com/vercel/eve/compare/eve%401.0.0-rc.17...eve%401.0.0-rc.18)

### Features

- Start eve commands faster by enabling Node's on-disk compile cache for the CLI process. ([#6423](https://github.com/vercel/eve/pull/6423))
- Make `eve dev` agents ready sooner by loading eve's vendored dependencies from its install instead of bundling them into every development host. ([#6434](https://github.com/vercel/eve/pull/6434))
- Start eve commands and `eve dev` agents faster by resolving eve's internal imports directly instead of through Node's package.json lookup. ([#6424](https://github.com/vercel/eve/pull/6424))
- Show the `eve dev` prompt sooner by loading only the startup draft's modules before the first paint. ([#6433](https://github.com/vercel/eve/pull/6433))
- Make the `eve dev` agent answer its first request sooner by loading the published generation in the worker as soon as the server starts. ([#6442](https://github.com/vercel/eve/pull/6442))
- A new root session starts its first turn sooner: the workflow creates its initial state directly instead of in a separate durable step. ([#6421](https://github.com/vercel/eve/pull/6421))
- A turn reuses the cancellation and steering controls an earlier turn left unaborted, so a message that arrives right after a turn no longer waits for new abort hooks. ([#6420](https://github.com/vercel/eve/pull/6420))
- A followed session stream opens alongside its session check instead of after it, so its first lines arrive sooner. ([#6418](https://github.com/vercel/eve/pull/6418))
- Session stream reads skip the earlier-eve version check for sessions the server created or already found current, so they start sooner. ([#6417](https://github.com/vercel/eve/pull/6417))
- A turn settles without waiting for its model usage run attributes, which are now written behind it. ([#6419](https://github.com/vercel/eve/pull/6419))

### Bug Fixes

- Limit MCP tool validation feedback to ten issues and 4096 characters, and stop published tools' JSON Schema validation at the first failure. ([#6347](https://github.com/vercel/eve/pull/6347))
- `defineWorkflowTool` now types the output that `endsTurn` and `toModelOutput` receive the way eve produces it.
  A generator body's output includes its return value, not only its yields. A tool with an `outputSchema` gets that schema's output, as the definition `defineWorkflowTool` returns already does. ([#6430](https://github.com/vercel/eve/pull/6430))

## 1.0.0-rc.17

Released 2026-11-13 · [Compare with 1.0.0-rc.16](https://github.com/vercel/eve/compare/eve%401.0.0-rc.16...eve%401.0.0-rc.17)

### Features

- A dynamic schedule's `run` no longer starts its sessions again when the provider retries an occurrence.
  A `to().send()` without an `idempotencyKey` now takes one from the occurrence and the message, so the retry reaches the session the first attempt started. Before, each retry started another session unless `run` passed its own key. A message that differs between attempts still starts another session; pass an `idempotencyKey` to keep it to one. ([#6358](https://github.com/vercel/eve/pull/6358))
- A dynamic schedules definition can declare named `scopes`, for one kind of schedule with more than one owner.
  `scopes` takes the place of `scope`. The definition still offers one set of management tools, and each tool takes a `scope` input that names the scope to act in. A scope can set its own `description`, `preparePayload`, `run`, and `approval`, and an `id` that keeps the schedules an earlier definition stored. `schedules(definition, { scope })` binds one scope from code. A definition with a single `scope` is unchanged. ([#6360](https://github.com/vercel/eve/pull/6360))
- A dynamic schedule's `preparePayload` receives the schedule's timing as `context.expression`.
  It is the timing the caller passed, or the stored timing when an update replaces only the payload, so `preparePayload` can tell a recurring schedule from a one-time one without a payload field for it. ([#6359](https://github.com/vercel/eve/pull/6359))
- Dynamic schedules reject a cron expression that Vercel Schedules can't run before the write is prepared, so a model's call fails before a person is asked to approve it.
  Vercel Schedules takes numeric fields only, and not both a day of the month and a day of the week. An expression that breaks these rules, such as one with `MON` or `JAN`, now fails with an error that says how to write it. `eve dev` applies the same rules. A custom `ScheduleProvider` can implement the optional `validateExpression` to check timing the same way. ([#6357](https://github.com/vercel/eve/pull/6357))
- Decision spans now name their turn and purpose, and record per-question results as `gen_ai.decision.results` when the trace records outputs.
  `decision <model>` spans carry `agent.turn.id` and `agent.decision.purpose` (`model-selection`, `tool-approval`, `agent-routing`, or `custom`), so Agent Runs can place a model-selection decision in a turn that is still running. Results follow the proposed OpenTelemetry GenAI decision conventions: choices, predicates, scores with their levels, and refusals, each keyed by the question's position. They are output content, recorded only when outputs are and dropped for any destination that declines outputs. `AgentRun.decision` accepts an optional `purpose`, and completing a decision with `output` records it as the results. ([#6389](https://github.com/vercel/eve/pull/6389))
- Publish `ghcr.io/vercel/eve-git`, eve's default sandbox image plus the GitHub CLI (`gh`), and the same image to Vercel Container Registry as `vcr.vercel.com/vercel/eve/git`.
  Each eve release pins one tag of it, exported as `DEFAULT_EVE_GIT_SANDBOX_IMAGE` from `eve/sandbox/docker` and `VERCEL_EVE_GIT_SANDBOX_IMAGE` from `eve/sandbox/vercel`, and both from `eve/extensions/git/sandbox`, and `latest` moves to the tag of the released eve package.
  Pass the constant as `image` so `installCodeTooling` from `eve/extensions/code/sandbox` finds `gh` and skips its `apt-get` install, which takes about 7 seconds of a first build. A Vercel Sandbox session from a prepared snapshot of the eve-git image runs no base setup command, like the default image. The default image is unchanged. ([#6246](https://github.com/vercel/eve/pull/6246))

### Bug Fixes

- Update eve's bundled dependencies, including the AI SDK, Vercel SDKs, Chat SDK, and MCP, to their latest releases, and OpenTelemetry to its latest 2.x releases.
  eve now requires `ai` 7.0.172 or later.
  YAML frontmatter, eval data files, and OpenAPI specs now parse with js-yaml 5 and YAML 1.2 values. An unquoted date such as `2024-01-02` loads as a string instead of a `Date`, and a `0b` binary literal such as `0b101` loads as a string instead of a number. The YAML 1.1 tags `!!timestamp`, `!!binary`, `!!set`, `!!omap`, and `!!pairs` are no longer recognized, and a mapping with a non-scalar key, such as `? [a]`, throws. `<<` merge keys still work.
  MCP connections over Streamable HTTP now fail when the `server/discover` request fails before the server answers, instead of retrying with `initialize`. Set `protocolVersionDiscovery: false` for a server that can't handle that request. Servers that answer `server/discover` with a JSON-RPC error or an HTTP error status other than `401` still use `initialize`, and servers that reject the protocol version with a supported legacy version still negotiate it. ([#6378](https://github.com/vercel/eve/pull/6378))
- Fix `eve dev` requests that use a sandbox failing with `ENOENT … sandbox-preparation.lock` when another request finished preparing sandboxes at the same time.
  These requests now wait for the other request and continue, as they already did while preparation was in progress. ([#6388](https://github.com/vercel/eve/pull/6388))
- Keep an answered ephemeral Slack card in its thread instead of also showing it at the top of the channel. ([#6381](https://github.com/vercel/eve/pull/6381))
- When `eve__task_wait` returns with one task's result while others are still working, the result now tells the model to wait again if its reply needs the rest, so it no longer sends a partial answer first. ([#6380](https://github.com/vercel/eve/pull/6380))

## 1.0.0-rc.16

Released 2026-11-13 · [Compare with 1.0.0-rc.14](https://github.com/vercel/eve/compare/eve%401.0.0-rc.14...eve%401.0.0-rc.16)

### Bug Fixes

- Fix delays and failures in server shutdown, session streams, successor sessions, and `eve dev` startup, and start every `eve` command faster. ([#6349](https://github.com/vercel/eve/pull/6349))

  - A self-hosted eve server exits promptly after SIGTERM or SIGINT, including after it ran sessions.
  - `session.stream()` stops reading a session's events as soon as a channel stops iterating it.
  - A successor session starts its next turn at once when the run it moved from has already ended, instead of up to 10 s later.
  - `eve dev` no longer fails requests that arrive during startup with a `LoadCompiledManifestError`.
  - Every `eve` command starts faster by loading the inspection code for `eve remote info --url` only when that command runs.

## 1.0.0-rc.15

Released 2026-11-13 · [Compare with 1.0.0-rc.14](https://github.com/vercel/eve/compare/eve%401.0.0-rc.14...eve%401.0.0-rc.15)

### Features

- Agents can now be published as Agent2Agent (A2A) v1.0 servers with `a2aChannel` from `eve/channels/a2a`, so other agents can discover them from an Agent Card and delegate durable, streaming tasks over JSON-RPC. ([#5693](https://github.com/vercel/eve/pull/5693))
- `mcpChannel` accepts a `plainHttp` option for plain HTTP requests from a TLS-terminating proxy or a private network, which were otherwise refused off loopback. ([#5700](https://github.com/vercel/eve/pull/5700))
- Custom channels can answer pending approvals and questions from typed text, as eve's own channels do.
  Pass `answerText` to `send()` when the model reads a wrapped message, such as one with a speaker prefix, and show the request a reply answers with `nextPrompt(view)` from `eve/events`. ([#5861](https://github.com/vercel/eve/pull/5861))

### Bug Fixes

- A successful `endsTurn` call now ends the turn even when the model calls other tools in the same step.
  Those calls still run, including ones that wait for an approval, a sign-in, or a workflow, and the turn ends once they all settle, whatever their outcome. Before, the turn ended only when every call in the step could end it, so `no_reply` called beside another tool started another model call whose text was posted as the reply. ([#6371](https://github.com/vercel/eve/pull/6371))

## 1.0.0-rc.14

Released 2026-11-13 · [Compare with 1.0.0-rc.13](https://github.com/vercel/eve/compare/eve%401.0.0-rc.13...eve%401.0.0-rc.14)

### Features

- Add optional IANA timezones to fixed schedules so jobs can keep a local time across daylight saving changes.
  Set `timezone` in `defineSchedule` or Markdown frontmatter on Vercel and self-hosted Node servers. Omitting it preserves the host's existing behavior. Other Nitro presets reject explicit timezones. ([#6311](https://github.com/vercel/eve/pull/6311))
- `defineWorkflowTool` tools with an `execute` entry point now accept `endsTurn`, so a workflow that waits for the user can end the turn without a model reply.
  Pass `true`, or a function that receives the call's output. `task` and `serve` entry points still reject it.
  Thanks @matchai for requesting this, and @xcscxr for the implementation plan in #5337. ([#6336](https://github.com/vercel/eve/pull/6336))

## 1.0.0-rc.13

Released 2026-11-12 · [Compare with 1.0.0-rc.12](https://github.com/vercel/eve/compare/eve%401.0.0-rc.12...eve%401.0.0-rc.13)

### Features

- eve now targets Node.js 26: new projects pin `engines.node` and `@types/node` to `26.x`, so Vercel deploys them on the `nodejs26.x` runtime, and the default sandbox image and generated Discord relay Dockerfile run Node.js 26.
  eve still supports Node.js 24 and later. When eve updates the `package.json` of an existing project that pins `engines.node` to another major, such as `24.x`, it now sets `26.x` and prints a warning. SvelteKit apps deployed to Vercel need `@sveltejs/adapter-vercel` 6.3.5 or later to build on Node.js 26. ([#6304](https://github.com/vercel/eve/pull/6304))

### Bug Fixes

- `eve dev` no longer answers every second request with an empty `400 Bad Request` when the client sends `Connection: close` and the agent replies with a keep-alive response such as an MCP SSE stream, as happens behind the `vercel dev` proxy. ([#6298](https://github.com/vercel/eve/pull/6298))

## 1.0.0-rc.12

Released 2026-11-12 · [Compare with 1.0.0-rc.11](https://github.com/vercel/eve/compare/eve%401.0.0-rc.11...eve%401.0.0-rc.12)

### Features

- Slack tool approvals now render as one card that holds the prompt, the tool input, and the **Approve** and **Deny** buttons.
  The card replaces the separate approval card and collapsed **Tool input** block. It lists up to 10 top-level input fields within a fixed size budget, and a batch of large approvals splits across messages, so a click's callback stays bounded however large the input is. Approvals without input keep the compact card. An answered approval keeps its input preview as a record of what was approved, where eve used to delete the separate tool-input message when the request ended.
  If you call `renderInteractionBlocks` from `eve/channels/slack`, an approval with tool input now returns one `container` block whose `child_blocks` hold the input preview and an `actions` block, instead of a `card` with `actions` followed by a **Tool input** container. Code that reads `actions` or stamps `block_id`s on interactive blocks should also look inside `child_blocks`. ([#6271](https://github.com/vercel/eve/pull/6271))

## 1.0.0-rc.11

Released 2026-11-12 · [Compare with 1.0.0-rc.10](https://github.com/vercel/eve/compare/eve%401.0.0-rc.10...eve%401.0.0-rc.11)

### Features

- Add `ctx.conversation.space`, which names the place a conversation happens, such as a Slack channel, so tools, approval policies, dynamic values, and memory scopes can share data per place.
  Slack, Discord, Teams, Telegram, Linq, Photon, and Chat SDK channels report a space with a stable `id` namespaced by platform and workspace, a `type` of `direct` or `shared`, a `visibility` of `public` or `private` when the platform says, and a `workspaceId` where the platform has one. Custom channels report theirs with a new `space({ state })` hook beside `audience`. Tools and memory scope resolvers can now read `ctx.conversation`, which dynamic values already had. ([#6111](https://github.com/vercel/eve/pull/6111))
- Add the experimental `eve/experimental/extensions/custom-skills` extension, which lets the people talking to an agent save their own versioned skills, for themselves or shared with everyone in a channel or group chat.
  Each skill has immutable versions and one live version, with drafts, publish and rollback, and `always`, `on-demand`, or `deferred` application modes saved per version. A validator and an approval rule you can replace decide which descriptions and instructions are accepted and which changes run, ask a person, or are refused, and the approval card shows the content that would go live. Shared skills follow the conversation's `ctx.conversation.space` on Slack, Discord, Teams, Telegram, and Chat SDK channels. Every skill has a stable ID beside its name. Skills are stored in any `eve/memory/file` document backend, Vercel Blob by default, in a documented, versioned layout whose index lists every scope for admin views, or in your own `SkillRepository` from `eve/experimental/extensions/custom-skills/repository`; `eve/experimental/extensions/custom-skills/policies` exports the built-in scopes, validator, and approval rule to compose your own. ([#6106](https://github.com/vercel/eve/pull/6106))
- Dynamic schedules' `auth` and `run` callbacks receive a `schedule` handle that disables or deletes the schedule that fired, and `auth` can return only `{ attributes }` to run as the stored creator.
  An `auth` that returns `null` now fails the occurrence permanently: on Vercel the occurrence is acknowledged without redelivery and `occurrence.failed` fires once, instead of after ten deliveries. The same applies when `auth` returns a principal other than the creator or a value of another shape. An error that `auth` throws is still retried. If your `auth` turns a failed lookup into `null`, make it throw instead, or an outage will fail occurrences without a retry.
  The handle and the `auth` result are exported as `ScheduleHandle` and `ScheduleAuthResult`. ([#6211](https://github.com/vercel/eve/pull/6211))
- Add an optional `id` to the experimental `defineDynamicSchedules`, so a schedule collection keeps its stored schedules when its file is renamed or moved.
  Without `id`, the collection's name still comes from its path under `agent/schedules/`. To move a collection, set `id` to its old path-derived name. A collection that a mounted extension contributes uses its `id` as written, without the mount prefix.
  `eve build` now fails when two collections, or a collection and a static schedule, in one agent resolve to the same name. A tool file that replaces or disables a collection's tools is named for the resolved name, `agent/tools/schedule__<name>.ts`. ([#6212](https://github.com/vercel/eve/pull/6212))
- Clarify the experimental dynamic schedules types and error messages, and deprecate the top-level identity fields of `ScheduleOccurrenceEvent` in favor of `occurrence`.
  The `scope` and `preparePayload` contexts are now exported as `ScheduleScopeResolverContext` and `SchedulePreparePayloadContext`. No fields were removed and runtime behavior is unchanged. ([#6213](https://github.com/vercel/eve/pull/6213))
- Slack's `approvalChannel` accepts `"ephemeral"` to show an approval or `ctx.ask()` question only to the person who started the turn, in the thread.
  Everyone else sees a `Waiting on` note naming that person, which shows the outcome once the request ends. The card needs only the `chat:write` scope and keeps the conversation in the thread, unlike `"direct-message"`. A click replaces the card with the answer, because Slack can't edit an ephemeral message later. ([#6270](https://github.com/vercel/eve/pull/6270))
- Slack renderers can handle `call.input` to show a tool call's arguments while the model is still writing them.
  This lets a renderer post a draft of what a call will produce, such as a card, and edit it as the arguments stream in. eve's default rendering ignores `call.input`, so existing channels behave the same. ([#6112](https://github.com/vercel/eve/pull/6112))
- Explain more prominently that `defineDynamic` functions run before every model call, so network requests, database queries, API calls, and sandbox reads belong inside `ctx.memo`. ([#6278](https://github.com/vercel/eve/pull/6278))
- Fix `vercelBlob()` from `eve/memory/file/vercel` so a document whose key contains `/` can be read back after it is written.
  Before, such a read returned nothing, so the next write tried to create the document again and failed because it already existed. ([#6106](https://github.com/vercel/eve/pull/6106))

### Bug Fixes

- Let `auto()` route messages longer than 16,000 characters using the configured decision provider's input limits.
  The decider receives the full text of the turn's opening input and up to seven earlier user and assistant messages. Larger inputs can increase decision cost and latency. Provider input-limit errors use the configured `fallback`, like other decision failures. ([#6273](https://github.com/vercel/eve/pull/6273))
- When a finished `bash` command's output is truncated, the result again keeps the start of a very long last line and the lines before it.
  The truncation note again gives the whole output's line count (`showing last N of M lines`), and memory stays bounded however much the command prints.
  Thanks @zackleman for reporting this in #5925 and for the implementation plan this fix follows. ([#6248](https://github.com/vercel/eve/pull/6248))
- A context compaction's summary request during a turn now exports its own `chat <model>` span under the turn's `invoke_agent` span, with its token usage, cost, and `ai.settings.context.eve.compaction.request=summary`, so traces no longer undercount compacting turns.
  Model spans now also carry `agent.turn.id`. `@vercel/agent-runs` adds `TurnOperation.modelCall` for model calls a turn makes outside its steps.
  Thanks @zackleman for reporting this in #5922. ([#6251](https://github.com/vercel/eve/pull/6251))
- When a session stream write fails, the turn step now stops writing and fails at once, so Workflow retries it with a fresh stream, instead of retrying the model call, steering, or reporting a model call failure to the stream that just failed.
  Previously, eve read a failed write as a model call error: it retried the provider request, logged that it was "parking session for retry by the user", and tried to write a failure that could never arrive. The retried step closes the model attempt the write cut as `abandoned`, as it does for any interrupted step.
  Thanks @zackleman for reporting this in #5917. ([#6264](https://github.com/vercel/eve/pull/6264))
- A turn whose step fails every Workflow retry now settles `failed` with code `TURN_FAILED`, a fixed message, and an error id, instead of the thrown error's class and raw message, which could carry prompt text or tool input.
  eve's own log line for the failure records that error id and the thrown error's class, but not its message or details, and the recovery step's stored input carries only the class. Workflow's own step-failure log still includes the error's stack.
  A turn cancelled while its failing step was between retries now settles `cancelled` and keeps its input in history, instead of settling `failed` with the step's error.
  Thanks @zackleman for reporting this and proposing the fix in #5915. ([#6261](https://github.com/vercel/eve/pull/6261))
- Turns no longer resume a session's sandbox in the background when they start, so a turn that never uses the sandbox no longer wakes it; the first tool or file operation that needs it resumes it instead. ([#6187](https://github.com/vercel/eve/pull/6187))
- Keep a session open when its requests outgrow the compaction threshold or the model's context window.
  When the agent's instructions, tools, memory, and context leave no room under `compaction.threshold`, eve logs a warning and compacts against the model's context window instead of ending the session with `COMPACTION_FAILED`. When they don't fit the window either, only the turn fails with `COMPACTION_FAILED`. When a provider rejects a request as longer than the model's context window, only the turn fails with `MODEL_CALL_FAILED`, and the session can receive another message.
  Thanks @zackleman for reporting this in #5921. ([#6262](https://github.com/vercel/eve/pull/6262))
- Sessions that started on eve 0.69 through 0.83 and delegated to a subagent now move to the new deployment instead of staying on the old one until they end.
  An idle resumable task no longer keeps such a session on its earlier deployment: the move ends the task's old run, and the model starts a new task on the current build when it needs one. A task that is still working, or has results the model hasn't read, still keeps the session where it is until that clears.
  Thanks @zackleman for reporting this and for the implementation plan in #5927. ([#6260](https://github.com/vercel/eve/pull/6260))
- Answers eve discards, such as an empty answer it asks the model for again or a `content-filter` answer that fails the turn, now record their usage on the session stream and count toward session usage and `limits.sessionUsage`, like a steered answer always has.
  A reissued answer's `usage.recorded` follows its `model.retried`; a failed run's follows its `model.settled`. Thanks @zackleman for reporting this in #5918. ([#6253](https://github.com/vercel/eve/pull/6253))
- Model calls now retry when a stream chunk fails the provider's schema (`AI_TypeValidationError`) or when AI Gateway's provider stream ends before the response finishes (`gateway_stream_terminated`).
  Thanks @zackleman for reporting these in #5911 and #5912. ([#6249](https://github.com/vercel/eve/pull/6249))
- A root session whose `otel({ tracePolicy })` withholds inputs or outputs, or drops the trace, no longer tags its workflow run as content-visible, so observability stops showing run data the policy excludes.
  A trace policy can only hide content its audience would show by default. A private or unknown-audience run stays hidden even when its policy records content, because Agent Runs' `exportPolicy` may still redact those spans. Sessions without OpenTelemetry keep the audience default.
  Thanks @zackleman for reporting the related visibility gap in #5931. ([#6294](https://github.com/vercel/eve/pull/6294))
- Steering no longer discards a model call that is streaming a tool call's input, so the model doesn't write a long input twice.
  The call finishes, the tool runs, and the new message applies at the next step boundary in the same turn.
  Thanks @zackleman for reporting this and proposing the fix in #5929. ([#6257](https://github.com/vercel/eve/pull/6257))
- Sessions recorded before eve 1.0 now read the way a current eve records them, and opening a subagent's stream through such a parent no longer re-reads the parent's whole history on every open and reconnect, which could make long sessions answer 404 `descendant_unavailable`.
  eve now verifies the child against only the parent's stored line at the requested position, whichever eve version wrote it.
  A question or approval that a subagent relayed before eve 1.0 now reads as a current relayed request: it names the task it came from when there is one, and carries the subagent's session, request, and the call it asks about. A relayed approval no longer reads as an approval of the parent's own subagent call.
  Turns recorded before eve 1.0 now keep their trace context when read: each converted `turn.started` carries the `trace` its stored line recorded, as a turn a current eve runs does. A malformed recorded trace reads as absent instead of failing the line's schema.
  Thanks @zackleman for reporting these in #5928, #5933, and #5934. ([#6250](https://github.com/vercel/eve/pull/6250))
- Vercel sandboxes refresh or replace expired and near-expiry `VERCEL_OIDC_TOKEN` credentials before template builds to avoid 403 `invalidToken` errors.
  When `VERCEL_TEAM_ID` (or `VERCEL_ORG_ID`) and `VERCEL_PROJECT_ID` were set, eve used `VERCEL_OIDC_TOKEN` directly without checking its expiry, so a build that started after the token expired failed while preparing sandbox templates. eve now resolves the OIDC token through the Vercel OIDC helper, which attempts refresh within five minutes of expiry, and falls back to `VERCEL_TOKEN` when it is set and the OIDC token can't be used. ([#6188](https://github.com/vercel/eve/pull/6188))

## 1.0.0-rc.10

Released 2026-11-11 · [Compare with 1.0.0-rc.9](https://github.com/vercel/eve/compare/eve%401.0.0-rc.9...eve%401.0.0-rc.10)

### Features

- `defineDynamic()` in `agent/tools/` can return a `defineWorkflowTool()` held by a top-level `const`, so a workflow tool can be offered only on some model calls.
  Its entry point can be written inline or reference a top-level `"use workflow"` function. The build fails when a workflow tool's entry point lacks `"use workflow"` or the tool is created inside the dynamic function. ([#6235](https://github.com/vercel/eve/pull/6235))
- Agents deployed to Vercel, including agents added to an app with `withEve`, now run schedules with Vercel Schedules through a private function instead of Vercel Cron Jobs.
  Each Vercel schedule is named after its file, such as `eve.billing.sweep` for `schedules/billing/sweep.ts`, and `withEve` agents add the agent's name, such as `eve.billing.heartbeat`. Building a `withEve` project requires Vercel CLI 65.14.0 or later. ([#6087](https://github.com/vercel/eve/pull/6087))
- Bundle the server faster in `eve build` and `eve dev` by resolving dependency imports and CommonJS path globals inside Rolldown instead of eve's JavaScript plugin hooks.
  `eve build` also no longer repeats the authored module builds after sandbox prewarm. ([#6209](https://github.com/vercel/eve/pull/6209))
- Anthropic models on AI Gateway now cache the system prompt across sessions, and can cache it for 1 hour.
  eve adds `gateway.cacheAnchorMessageIndex: 0` next to `caching: "auto"`, so a resumed session whose cache expired reads the shared system prompt from cache instead of writing it again. An authored `cacheAnchorMessageIndex`, or `caching` set to anything other than `"auto"`, is left as it is.
  On Anthropic models, eve now sends the base part of the system prompt as its own system message with the cache breakpoint, and the sections that differ by session (dynamic instructions, tasks and approvals) after it. Sessions with different channel or user instructions no longer write the shared base again.
  `modelOptions.promptCache.anthropic.ttl: "1h"` now also applies to Anthropic models through Gateway. eve then turns Gateway's automatic caching off, because Gateway ignores a 1-hour TTL under it, and places its own breakpoints for 1 hour, as it does on a directly called model. The default stays `5m`. ([#6151](https://github.com/vercel/eve/pull/6151))
- Speed up `eve build` and `eve dev` by parsing each workflow source once and, when eve is installed, reusing eve's own workflow driver bundle across builds. ([#6215](https://github.com/vercel/eve/pull/6215))
- Sessions store much less as conversations grow: each session step now returns its changed values as frozen immer versions of the values it was given, so Workflow stores each step's input as a reference and its output as only what changed, instead of a full copy of the history every step. ([#6219](https://github.com/vercel/eve/pull/6219))
- Slack `onInteraction` actions now include `responseUrl`, the click's `response_url`.
  POST to it to replace or delete the message the click came from, including an ephemeral message, which `chat.update` and `chat.delete` can't change. ([#6247](https://github.com/vercel/eve/pull/6247))
- Update the bundled Workflow runtime and worlds to the Workflow 5.5.0 release. ([#6219](https://github.com/vercel/eve/pull/6219))

### Bug Fixes

- AI SDK telemetry integrations such as Sentry's now receive model and `decide()` prompts and responses whenever the `otel()` trace policy or any instrumentation file's `tracePolicy` allows content, without an `otelIntegration()` destination.
  Starting with `ai@7.0.163`, the AI SDK removes content from telemetry when a call disables `recordInputs` or `recordOutputs`. Before this release, eve disabled both on every model call in apps without an OpenTelemetry destination, so a Sentry-only setup lost prompts, responses, and token usage. Apps that added an empty `otelIntegration({})` only to work around this can remove it.
  In apps without OpenTelemetry, `decide()` calls previously left these settings unset, so AI SDK integrations received decision content for every conversation. They now follow the same rules as model calls: content for public conversations and in development by default, and otherwise only when a trace policy allows it. ([#6234](https://github.com/vercel/eve/pull/6234))
- Sessions that switch back to a model now check its retained token measurement as well as the latest measurement, reducing compaction between steps.
  Different models' tokenizers can count the same history very differently. eve judged each call by the token count the previous call reported, so after switching to a model whose tokenizer counts higher, the history could cross the compaction threshold during the turn's first step and be rewritten before the next step, invalidating the prompt cache a second time in one turn. eve now keeps each model's latest measurement until history is rewritten. Before each call, eve uses the larger count after estimating additions from both the selected model's measurement and the latest measurement. A model without a retained measurement still falls back to the latest one. ([#6186](https://github.com/vercel/eve/pull/6186))
- Dynamic values evaluated before a model call now see the task results and `[Tasks]` note that call delivers, so a dynamic model can react to a background task's result in the same step. ([#6185](https://github.com/vercel/eve/pull/6185))
- Update vulnerable dependencies and bound MCP tool input validation to prevent excessive memory use. ([#6177](https://github.com/vercel/eve/pull/6177))
- An agent or `serve` tool call whose `taskId` is the placeholder string `"undefined"` or `"null"` now starts a new task instead of failing with `UNKNOWN_TASK`.
  Some models send these placeholders instead of omitting the optional `taskId`. An empty `taskId` already started a new task. ([#6183](https://github.com/vercel/eve/pull/6183))
- Replace the vendored Turndown dependency with a small linear-time HTML-to-Markdown converter for web fetch and Microsoft Teams messages. ([#6220](https://github.com/vercel/eve/pull/6220))
- AI SDK telemetry integrations no longer receive tool arguments, results, or raw errors for a call whose `recordInputs` or `recordOutputs` setting is off.
  eve runs agent tools itself, so the AI SDK does not filter their telemetry events. eve now removes the excluded content before it calls each integration, the same way the AI SDK filters the events it sends. Integrations that ignore the per-call settings, such as Sentry's eve integration, previously recorded tool arguments for private conversations. ([#6238](https://github.com/vercel/eve/pull/6238))
- Vercel builds without `VERCEL_OIDC_TOKEN` no longer fail for agents whose sandbox templates have nothing to prepare, such as a freshly scaffolded agent with no sandbox, skills, or workspace files.
  Templates with a `prepare` callback, managed workspace or skill files, or a Vercel `source` still require the token. Builds without it fail with the instruction to run `vercel link` and `vercel pull`. Unrelated provider preparation errors retain their original messages. ([#6184](https://github.com/vercel/eve/pull/6184))
- Fixed a session on `VercelSandbox` failing every turn after its stopped sandbox's snapshot expired. eve now starts a fresh sandbox for the session, as it does when the sandbox is gone.
  Thanks @BilalAtique for reporting this in #4393 and @mahirhir for the reproduction. ([#6182](https://github.com/vercel/eve/pull/6182))

## 1.0.0-rc.9

Released 2026-11-10 · [Compare with 1.0.0-rc.8](https://github.com/vercel/eve/compare/eve%401.0.0-rc.8...eve%401.0.0-rc.9)

### Features

- Preselect an option in a `display: "select"` question by passing `initialOptionId` to `ctx.ask`.
  Slack, Discord, Microsoft Teams, and the `eve dev` terminal UI start with that option selected, and ACP clients receive it as the form field's default. On Slack and Discord, a **Use** button submits the preselected option, because those platforms send nothing when a person keeps the current selection. When `initialOptionId` matches none of the question's `options`, `ctx.ask` throws a `TypeError`. ([#6202](https://github.com/vercel/eve/pull/6202))
- `executeGitHubShell` now throws `GitHubCommandInputError` when a command's own input is refused, so a custom GitHub tool can tell the agent's mistakes from real failures.
  Shell syntax, an invalid repository, a `workingDirectory` outside the workspace, a `gh-signed-commit` directory that is not a repository root, and a missing `--body-file` used to throw a plain `Error`, like a missing configuration or an empty Connect token. Detect the new error with `isGitHubCommandInputError(error)` from `eve/extensions/git/sandbox`; its messages are unchanged. ([#6181](https://github.com/vercel/eve/pull/6181))
- Each wait for a `gh` command's sandbox credential lock is recorded as an `agent.github.lease.wait` span, with `agent.github.lease.outcome` and `agent.github.lease.attempts`. ([#6196](https://github.com/vercel/eve/pull/6196))

### Bug Fixes

- Compaction now summarizes directly and must bring the input under half the context window on the provider's token count, so a long session compacts once instead of several times in a row.
  It no longer caps old tool output first. A compaction whose result is still over the threshold on the next call skips the stage that fell short. ([#6126](https://github.com/vercel/eve/pull/6126))
- A `gh` command whose lock was taken over after 10 minutes no longer clears the next command's GitHub credential when it finishes. ([#6189](https://github.com/vercel/eve/pull/6189))
- Throw a clear, non-retrying error when a `defineState()` handle is read or updated inside a workflow tool's `"use step"` function.
  A step runs outside the session that owns the state, so `get()` silently returned `initial()` and `update()` silently discarded its write. Code that relied on that now fails the step without a retry. Return the value from the workflow tool and update state in a `call.settled` hook instead; see the [State](https://eve.dev/docs/concepts/state#update-state-from-a-workflow-tool) docs. ([#6201](https://github.com/vercel/eve/pull/6201))

## 1.0.0-rc.8

Released 2026-11-10 · [Compare with 1.0.0-rc.7](https://github.com/vercel/eve/compare/eve%401.0.0-rc.7...eve%401.0.0-rc.8)

### Features

- Add Slack's `action_token` to `defaultSlackAuth` as the `action_token` attribute, so tools can call the Real-time Search API without channel code.
  eve also exposes the token as `message.actionToken`, read from the top level of the event or from `assistant_thread`, where Slack sends it in app threads. ([#6088](https://github.com/vercel/eve/pull/6088))
- Chat SDK, Discord, Telegram, and Teams now say who answered a question or approval when they edit its prompt, as Slack already does: `Approved by Alice` or `Answered by Alice: Saturday`.
  Each channel records the person behind a principal when that principal sends a message or presses a button, then names them from the settlement's responder. Discord shows a mention, which doesn't notify anyone because the edit allows no mentions. Teams already named who pressed Approve; it now also names people who approve by text or answer questions. A prompt withdrawn without an answer, or answered by someone the channel never saw, reads as before. ([#6110](https://github.com/vercel/eve/pull/6110))

### Bug Fixes

- Computer use recordings show the dark address bar again on Firefox ESR 153, which renders the address-bar background as an HTML element that the old style rule missed. ([#6161](https://github.com/vercel/eve/pull/6161))
- Fixed a parent session crediting or refusing the wrong person's answer when several people answer a subagent's approval before the subagent settles it, including for remote and protocol 2 subagents. ([#6165](https://github.com/vercel/eve/pull/6165))
- When AI Gateway cuts a model stream at its maximum duration, eve now retries it once instead of up to three times.
  The error hint now says that eve already retried the request and suggests smaller turns or another model. ([#6159](https://github.com/vercel/eve/pull/6159))
- Subagents that share a sandbox no longer trigger spurious GitHub sign-ins when they run `gh` commands at the same time.
  The `gh` tool's credential lease replaces the sandbox's network policy for the duration of one command. Leases were serialized per session, so sessions sharing a sandbox, such as parallel subagents, could replace or clear each other's credential mid-command; the stranded command got a 401 from GitHub, which asked the user to sign in again even though their grant was valid. Leases are now serialized per sandbox by a lock inside the sandbox, which works across processes. A command waits up to a minute for another to finish, then fails with a retryable error. ([#6029](https://github.com/vercel/eve/pull/6029))
- Name the memory store on memory provider tool calls, so a trace query by `gen_ai.memory.store.id` finds a scope's tool reads and writes as well as its recall and capture.
  The `execute_tool` span of a memory provider tool, such as `profile__save`, now carries `gen_ai.memory.store.id` and `agent.memory.slot`, matching the `search_memory` and `upsert_memory` spans of the same slot. The store ID is the slot's opaque scope key, so it is recorded whatever the trace policy captures. `@vercel/agent-runs` adds an optional `memory` lifecycle to `ActiveOperation` on tool operations to record it. ([#6147](https://github.com/vercel/eve/pull/6147))
- Agent builds now build a workspace extension that only another workspace extension mounts or depends on, instead of failing with a missing compatibility manifest on a clean checkout. ([#6160](https://github.com/vercel/eve/pull/6160))
- The Vercel project overview card now shows the agents' tools, schedules, and connections for a Next.js app that hosts an `agents/` workspace through `withEve` from `eve/next`.
  During `next build`, `withEve` now writes the workspace's `.eve/agent-summary.json` index, the same index that `withEve` from `eve/vercel` writes since #5710. Standalone agents and agents configured with the `agents` option do not change. ([#6163](https://github.com/vercel/eve/pull/6163))
- Send a Slack sign-in prompt to the person's DM when the session has no thread, instead of posting a status top-level in the channel.
  The DM names the channel the request came from, is edited in place with the outcome, and needs no Slack scope beyond `chat:write`. If the DM can't be sent, eve posts in the channel as before. Threaded sessions and code channels are unchanged. ([#6007](https://github.com/vercel/eve/pull/6007))
- `eve__task_wait` now waits at most 30 minutes when a call omits `timeoutSeconds`, so a task that never reports can't hold a turn open indefinitely. ([#5300](https://github.com/vercel/eve/pull/5300))

## 1.0.0-rc.7

Released 2026-11-09 · [Compare with 1.0.0-rc.6](https://github.com/vercel/eve/compare/eve%401.0.0-rc.6...eve%401.0.0-rc.7)

### Features

- Add the `eveVite()` plugin from `eve/vite` to run eve agents alongside any Vite app in development, `vite preview`, and Vercel deployments.
  `eveSvelteKit()`, `eveTanStack()`, and the Nuxt module now share its agent discovery and Vercel services, so all of them mount `agents/` workspace members at `/eve/<name>/v1/*`. The SvelteKit plugin no longer sets `EVE_BASE_URL` in the dev server process; set it yourself if your server code reads it to reach the agent. On non-Vercel hosts, the Nuxt module proxies each workspace member to its own local server on consecutive ports from `EVE_NUXT_PRODUCTION_PORT` (default `4274`), or to `/eve/<name>/v1` on `EVE_NUXT_PRODUCTION_ORIGIN` when set. ([#6097](https://github.com/vercel/eve/pull/6097))
- Add `label: false` to keep a tool's calls out of activity, such as emoji reactions.
  Channels show no status for these calls, and a call doesn't end a quiet turn's silence, so a deferred Slack turn that only reacts and ends with `no_reply` stays silent. The call's `capability` and its message part from `eve/react`, `eve/vue`, and `eve/svelte` carry `hidden: true`, and `showsActivity(call)` from `eve/events` applies the same rule in custom renderers. ([#6017](https://github.com/vercel/eve/pull/6017))
- Add `github.permissions` to the git extension's `"app"` config. eve mints each installation token with only those permissions, so a broker no longer has to re-mint a narrower token and rebuild the credential header for every GitHub host eve leases. ([#5966](https://github.com/vercel/eve/pull/5966))
- New projects' `AGENTS.md` and the coding-agent setup prompt now point to guidance on keeping the deployed bundle small and cold starts fast. ([#6079](https://github.com/vercel/eve/pull/6079))
- Hosted agents start faster: the bundled manifest is checked when the agent is built instead of on every cold start, the workflow driver code ships as plain text without an inline source map in production builds, and error-message formatters are created only when an error needs them. ([#6047](https://github.com/vercel/eve/pull/6047))
- Add `decision <model>` OpenTelemetry spans for `decide`, automatic model selection, and tool approvals, with policy-aware model, usage, cost, and failure metadata that distinguishes refusals from request failures.
  A decision sits under the operation it runs in, or under the turn when model routing runs before the turn's first step. `@vercel/agent-runs` adds `AgentRun.decision` and an optional `AgentTelemetry.activeSpan`, so a decision nests under a host span inside its operation but not under a host span from another trace, such as a workflow step. ([#5349](https://github.com/vercel/eve/pull/5349))

### Bug Fixes

- A channel route whose path ends in a file extension, such as `/.well-known/agent-card.json` or `/robots.txt`, now builds and serves its handler.
  Thanks @mattcreager for reporting this and tracing it to the route module ids in #5742. ([#5744](https://github.com/vercel/eve/pull/5744))
- Computer use installs again because the sandbox takes the Firefox ESR line Mozilla currently serves instead of requiring ESR 140, which Mozilla no longer offers.
  The managed Firefox profile also skips the Terms of Use dialog that ESR 153 opens over the first page. `COMPUTER_USE_REVALIDATION_KEY` changes, so templates that include it rebuild and drop the cached ESR 140, which no longer gets security fixes. Thanks @treydoe1 for reporting this in #5829. ([#5831](https://github.com/vercel/eve/pull/5831))
- Answer workflow tool calls from a model response that ended early (finish reason `length` or `other`) as not run, like other skipped calls, instead of starting their workflows without deciding their approval. ([#6010](https://github.com/vercel/eve/pull/6010))
- Make local world stream reads scale with new chunks: a repeated `getInfo` or cursor `getChunks` on a long stream no longer reopens every earlier chunk file. ([#5910](https://github.com/vercel/eve/pull/5910))
- Start a fresh session when a channel message reaches a session whose Vercel deployment was deleted, instead of failing with `RunKeyFetchError`.
  Thanks @kashifrayani for diagnosing the channel failure in #5261. ([#5954](https://github.com/vercel/eve/pull/5954))
- Retry model calls that AI Gateway aborts with `gateway_stream_timeout` instead of parking the session after the first cut stream.
  Thanks @Benny-Gil for the original fix in #3108. ([#4558](https://github.com/vercel/eve/pull/4558))
- The experimental Vercel schedule provider bundles Schedules SDK 0.0.3, the first stable release after alpha.19. ([#6027](https://github.com/vercel/eve/pull/6027))
- One answer now settles every parallel subagent waiting on the same Vercel Connect sign-in for the same person.
  Signing in on any one of their sign-in cards completes every other subagent waiting on that grant, and declining one declines the others, so none of them asks again this turn. A sign-in callback with the provider's `access_denied` now settles the sign-in as declined rather than as a retryable failure. A failed sign-in still settles only its own card. The parent calls each subagent's own callback, and each subagent settles it under its own principal, so no principal or credential passes between them. Sign-ins without a grant, for another principal, or minted by another deployment are still answered one by one. ([#6086](https://github.com/vercel/eve/pull/6086))
- Slack no longer copies a direct-message question's answer into the shared thread: once the request settles, the thread's `Waiting on a response` note says only who answered, while the DM card still shows the answer.
  Approval notes still name the decision, such as `Answered: Approve`. ([#6041](https://github.com/vercel/eve/pull/6041))
- Fixed subagent approvals answered from Slack, or with any `state` on the response, failing the subagent with "Session delivery has no identity" instead of running the approved call.
  Thanks @Phelickz for reporting this in #5726. ([#5728](https://github.com/vercel/eve/pull/5728))
- Keep the head of a task result line that overflows the 50 KB budget instead of replacing it with `[truncated]`, so a one-line JSON result past the budget still reaches the model.
  Thanks @nsxdavid for reporting this in #5746. ([#5748](https://github.com/vercel/eve/pull/5748))
- Make connection sign-ins countable in traces: each sign-in span names its agent, a failed sign-in records its reason, and a call a connection refused records which connection and why.
  `agent.approval` spans now carry `gen_ai.agent.name` and `agent.name`, so a query scoped to one agent no longer drops its sign-in prompts. A sign-in that fails with a reason code such as `access_denied` records it as `agent.connection.authorization.reason`; a sign-in that ends any other way, such as one a new message withdrew, records none. A tool call that fails with `ConnectionAuthorizationFailedError`, including one that never asked anyone to sign in, such as `principal_required` or `sign_in_unavailable` in a turn a schedule started, records `eve.connection.name` and `agent.connection.authorization.reason` on its `execute_tool` span. Only reason codes are recorded: a free-text reason or error message stays off the span whatever the trace policy records. ([#6078](https://github.com/vercel/eve/pull/6078))
- Vercel sandboxes created without a snapshot now receive their configured network policy at creation, so an interrupted first open cannot leave them with unrestricted network access.
  Base setup needs no network access. Reopening a sandbox preserves its live policy, including changes made through `setNetworkPolicy()`, rather than applying changed open options.
  Existing sandboxes are not migrated or reset. Recycle any sandbox that may have been left unrestricted by an interrupted initialization before this fix. ([#6042](https://github.com/vercel/eve/pull/6042))
- Fix `eve/react` and `eve/client` throwing `ReferenceError: e is not defined` in production builds from custom webpack setups older than 5.90. ([#5042](https://github.com/vercel/eve/pull/5042))
- Show workspace agents on the Vercel project overview card when `vercel.ts` composes them with `withEve`.
  `withEve` now writes the root `.eve/agent-summary.json` index that points Vercel at each member's summary, matching the hostless `eve build` path. Thanks @cnaccio for reporting this in #5706. ([#5710](https://github.com/vercel/eve/pull/5710))
- Workflow and step modules can now embed files from `node_modules` with relative asset imports.
  Before, `eve build` failed with `UNLOADABLE_DEPENDENCY` for an import such as `../node_modules/pkg/README.md?raw`, even though the same import worked in a tool. Thanks @mikestevenson-aries for reporting this in #5847. ([#5849](https://github.com/vercel/eve/pull/5849))
- `eve build`, `eve dev`, and `eve eval` now build a workspace extension after the workspace extensions it depends on, so an extension whose subagent mounts another workspace extension builds from a clean checkout.
  Thanks @dretanacr for reporting this in #5837 and for the implementation plan. ([#5839](https://github.com/vercel/eve/pull/5839))

## 1.0.0-rc.6

Released 2026-11-05 · [Compare with 1.0.0-rc.5](https://github.com/vercel/eve/compare/eve%401.0.0-rc.5...eve%401.0.0-rc.6)

### Breaking Changes

- Replace `agentWithModel` with `agent({ models })` from `eve/tools/agent`, which lists the models a root-copy task may run on.
  `agentWithModel` let the model pass any AI Gateway model ID and did not tell it which models exist. `agent({ models })` takes the same entries as `auto()` from `eve/models`: a string entry is the description, and its key is the AI Gateway model ID; an object entry holds an AI Gateway model ID or an AI SDK model, with its description and optional `reasoning`, `modelContextWindowTokens`, and `modelOptions`. The model sees each key with its description and can choose only those keys. A call without `model` runs on the current model, and `agent()` with no `models` is the default tool, with no `model` input. A task keeps the model it started with, so a continuation can omit `model`. Copies and declared subagents never get this tool.
  To migrate, replace `export { agentWithModel as default } from "eve/tools/agent"` with `export default agent({ models: { "<gateway-model-id>": "<when to use it>" } })`. `agent` is now this function; re-export `default` from `eve/tools/agent` to keep the default tool object. ([#5959](https://github.com/vercel/eve/pull/5959))
- New sessions now claim an address as they start, so racing first messages to a channel address reach one session, keyed sends and `create()` respond without waiting for the session to boot, and a session accepts commands as soon as it is created.
  Previously, two unkeyed first messages to the same new address could each get a receipt naming a different session: the losing run forwarded its message and exited, but its caller kept the dead session's ID. A cancel or `end()` sent by session ID before the session finished booting was answered with "no active turn" or "no active session" while the session kept running, and an early send had to retry `409 session_not_ready`. A send by session ID to a session that is shutting down now gets `409 session_not_active` at once instead of `session_not_ready` retries.
  eve now requires a Workflow world with atomic start hooks: the local world, Vercel Workflow, or `@workflow/world-postgres` 5.1.1 or later. On another world, starting a session fails with an error that names the requirement. Upgrade `@workflow/world-postgres` and run its `bootstrap` command before deploying this release.
  A session can no longer move to this release from an owner on eve before 0.83, which released its addresses before handing off. Finish or end those sessions before upgrading.
  `useEveAgent` and the other framework bindings now send `end()`, `clear()`, and `compact()` called while the store is still creating its session to that session, instead of throwing `SessionNotActiveError`. ([#5948](https://github.com/vercel/eve/pull/5948))

### Features

- Record an `agent.approval` span for every wait on a person, including questions, budget prompts, and connection sign-ins, not just tool approvals.
  `agent.approval.kind` is `tool-approval`, `question`, `budget`, or `sign-in`. A wait sits under the tool call it's about, or under the turn when no call owns it, and a sign-in names its connection in `eve.connection.name`. Instrumentation providers now receive sign-ins on `interaction.opened` and `interaction.settled`, with `signIn.name` naming the connection or tool; the sign-in URL and code stay out of the event. Questions and sign-ins from workflow tools such as `ask_question` now reach providers too, reported by the session that owns the tool call; a request a subagent asks is still reported once, by that session. `@vercel/agent-runs` adds `TurnOperation.approval` and `findApproval`, and an optional `kind` and `connectionName` on approvals. ([#6004](https://github.com/vercel/eve/pull/6004))

### Bug Fixes

- A cancelled sign-in is no longer asked for again in the same turn, and a scheduled run never asks for a sign-in.
  When a new message cancels an open sign-in, later calls in that turn that need the same grant fail with `reason: "sign_in_cancelled"` instead of posting another sign-in prompt. A turn a schedule started, including a scheduled send into an existing conversation, fails calls that need a sign-in with `reason: "sign_in_unavailable"`. In both cases the model is told to say the action needs that access. A later message from the person asks again. ([#6003](https://github.com/vercel/eve/pull/6003))
- Reword the GitHub sign-in failure message so it says plainly that the person does not have access yet and how to get it. ([#5998](https://github.com/vercel/eve/pull/5998))
- Allow dynamic schedules on Vercel preview and custom-environment deployments instead of rejecting operations outside production.
  The default Vercel provider uses the deployment's OIDC credentials to access its own schedule track. Preview schedules remain separate from production schedules. ([#5946](https://github.com/vercel/eve/pull/5946))
- Report a sign-in the runtime cancelled (withdrawn, interrupted, or abandoned) as "sign-in cancelled" in Slack and other channels, instead of a red error with the internal reason code, such as `(turn-cancelled)`.
  The GitHub sign-in's failure message now tells the person how to retry. ([#5994](https://github.com/vercel/eve/pull/5994))
- Remove a Slack sign-in prompt when its Cancel button is clicked after the held turn has already ended, and log when Slack refuses to delete the prompt. ([#5995](https://github.com/vercel/eve/pull/5995))
- Drop the redundant "Only you can see this message" from the Slack sign-in card; Slack already labels ephemeral messages "Only visible to you". ([#6002](https://github.com/vercel/eve/pull/6002))

## 1.0.0-rc.5

Released 2026-11-05 · [Compare with 1.0.0-rc.4](https://github.com/vercel/eve/compare/eve%401.0.0-rc.4...eve%401.0.0-rc.5)

### Features

- Deployed agents start faster and use less memory, because hosted builds now include each installed package once instead of once per instrumentation file and once more for the agent's modules.
  Before, when instrumentation files imported the same packages as the agent, every one of those packages shipped, loaded, and ran more than once on each cold start. In one production agent with five instrumentation files, the workflow route's bundle dropped from 34 MB to 22 MB and its cold start from about 2.6 s to about 1.8 s. ([#5943](https://github.com/vercel/eve/pull/5943))
- Update the bundled Workflow runtime to 5.4.0.
  Workflow 5.4.0 resumes a parent run once when a child run finishes instead of polling in a step, honors abort signals when waiting for a run to finish on the Vercel World, and recovers Hook token claims left by a crashed process right away on the local World instead of after 30 seconds. ([#5944](https://github.com/vercel/eve/pull/5944))

### Bug Fixes

- Fix local-world sessions that stalled after `eve start` or `eve dev --resume` restarted mid-turn: a turn waiting on a timer, such as `sleep`, now wakes on time, and a step that was running when the previous process stopped runs again right away instead of after about 14 minutes.
  The timer fix applies to spec 9 runs, which eve now creates by default. The step fix applies to spec 8 runs, including every session created before eve moved to spec 9. For those runs, the interrupted attempt counts toward the step's retries, so a workflow tool step with `maxRetries: 0` that was running when the process stopped fails on restart instead of running again. Run one process per `.eve/.workflow-data` directory: recovery treats steps started before it booted as abandoned. ([#5873](https://github.com/vercel/eve/pull/5873))
- Fix workflow hook ownership checks and preserve workflow error types and retry timing.
  `hook.getConflict()` now returns the existing owner's run ID inside workflow bodies. `FatalError` and `RetryableError` caught from steps retain their class identity, and workflow-created `RetryableError` values honor `retryAfter`. ([#5937](https://github.com/vercel/eve/pull/5937))

## 1.0.0-rc.4

Released 2026-11-04 · [Compare with 1.0.0-rc.3](https://github.com/vercel/eve/compare/eve%401.0.0-rc.3...eve%401.0.0-rc.4)

### Breaking Changes

- Every agent now gets a default `edit_file` tool, the code extension drops `code__apply_patch`, and `bash` results and eve's system prompt now match pi's.
  `edit_file`, exported from `eve/tools/edit_file`, edits one sandbox file with exact text replacements matched the same way as pi's `edit` tool. The model sends `path` and a list of `{ oldText, newText }` edits, each matched once against the original file, with a fallback that ignores trailing whitespace and normalizes smart quotes, dashes, and special spaces. Files that are not valid UTF-8 are rejected rather than rewritten, and a file keeps its mode, such as its executable bit, on sandboxes that write files with a default mode. Remove it with `defaultTools: false` or an `agent/tools/edit_file.ts` that exports `disableTool()`; an authored `agent/tools/edit_file.ts` replaces it.
  `edit_file` changes existing files without `write_file`. If you disabled or wrapped `write_file` to limit writes, or gate `write_file` in an approval policy, do the same for `edit_file`. `write_file` can also overwrite a file the session read and then changed with `edit_file`, without another `read_file` call. A change made by anything else since the read still requires one.
  The code extension (`eve/extensions/code`) no longer mounts `code__apply_patch`, and the `eve/extensions/code/tools` entry point is removed. Import `grep` from `eve/tools/grep` instead of `eve/extensions/code/tools`. Move an override of the old tool, whether `agent/tools/code__apply_patch.ts` or `agent/extensions/code/tools/apply_patch.ts`, to `agent/tools/edit_file.ts` and spread `editFile` from `eve/tools/edit_file`. `edit_file` takes `path` and `edits` instead of a patch, so a wrapper that reads `input.patch` needs updating. A `code__apply_patch.ts` file that exports `disableTool()` fails `eve build` with `disables a slot with no lower-precedence source`; to keep agents from editing, export `disableTool()` from `agent/tools/edit_file.ts` instead.
  `installCodeTooling()` no longer installs TypeScript or the post-edit diagnostics worker, and `CODE_TOOLING_REVALIDATION_KEY` changed, so sandbox templates keyed on it rebuild once.
  The code extension adds the workspace root's `AGENTS.md`, or `CLAUDE.md` when there is none, to the conversation, and its coding instructions now follow pi's tool guidance. The extension reads the file once per session, with one sandbox command on the first turn, which starts the sandbox. A file over 64,000 bytes is cut off with a note that tells the model where to read the rest.
  A successful `bash` command shows only its output, or `(no output)`, and a command that exits non-zero ends with `[exit code: N]` and reaches the model as an error result. `bash` waits 60 seconds by default before it leaves a command running in the background, and a truncated `stdout` or `stderr` now names a file in the sandbox that holds its full output.
  `toolOutput.errorText(value)` from `eve/tools`, or a `{ type: "error-text", value }` literal, lets any tool's `toModelOutput` show the model a failure while the call still completes, so channels and hooks get the full output on `call.settled`. The MCP channel returns such a result as its text with `isError: true`.
  eve no longer adds a "Tool execution" note about parallel tool calls to every agent's system prompt. Tool calls in one response still run in parallel. Without the note, Sonnet 5.5 solved a concurrency task in 93% of replayed eve-code runs instead of 75%, matching how pi, which runs tool calls in parallel without telling the model, performs.
  Thanks @badlogic for pi, whose MIT-licensed `edit` tool `edit_file` adapts. ([#5892](https://github.com/vercel/eve/pull/5892))

### Features

- Add `EVE_EVAL_OIDC_TOKEN` to reach a protected Vercel deployment from `eve eval --url` through Trusted Sources. ([#4894](https://github.com/vercel/eve/pull/4894))
- `webSearch({ provider: "tako" })` selects Tako Search through AI Gateway, which returns web pages and Tako data cards with their rows in one call. `"tako"` also works as a `fallback` for `webSearch({ provider: "native" })`. ([#5880](https://github.com/vercel/eve/pull/5880))

### Bug Fixes

- Fix signed inbox handles so follow-up messages can skip repeated hook lookups when `EVE_INBOX_HANDLE_SECRET` is set and the world supports guarded hook resumes. ([#5904](https://github.com/vercel/eve/pull/5904))
- A prompt that OpenAI refuses for possible cybersecurity (`cyber_policy`) or biological (`bio_policy`) risk now fails only its turn instead of ending the session. ([#5772](https://github.com/vercel/eve/pull/5772))
- Fail closed for repository-based authorization policies when GitHub commands use a caller's unscoped token.
  User-mode `authorize` callbacks always receive `repository: null`, regardless of the command's declaration. Use GitHub App tokens with a full `owner/name` declaration for repository allowlists. Policies that intentionally permit the caller's full GitHub access can continue to authorize through `auth`. ([#5903](https://github.com/vercel/eve/pull/5903))

## 1.0.0-rc.3

Released 2026-11-03 · [Compare with 1.0.0-rc.2](https://github.com/vercel/eve/compare/eve%401.0.0-rc.2...eve%401.0.0-rc.3)

### Breaking Changes

- The code extension (`eve/extensions/code`) no longer mounts its `code__grep` tool, which removes about 1.6K characters of tool schema from every model step.
  To keep a structured search tool, run `eve add tool/grep`, which writes `agent/tools/grep.ts` re-exporting `eve/tools/grep`. `eve/extensions/code/tools` still exports the same `grep` definition. Delete an `agent/tools/code__grep.ts` file that exports `disableTool()`, because `eve build` now rejects it with `disables a slot with no lower-precedence source`. An `agent/tools/code__grep.ts` override that spreads `grep` keeps working as your own tool named `code__grep`. ([#5815](https://github.com/vercel/eve/pull/5815))
- The code extension (`eve/extensions/code`) no longer adds the read-only `code__worker` subagent, and `code()` rejects the `worker` option.
  To migrate, remove `worker` from your `code()` mount and delegate with the built-in `agent` tool. If an `agent/tools/agent.ts` override disables `agent` so delegation goes to `code__worker`, delete the override. A mount that still passes `worker` fails with ``Invalid extension config: eve-code no longer ships a worker subagent; delegate with the built-in `agent` tool and remove the `worker` option.``
  The `code__review` skill starts a fresh-context agent with a no-edit audit brief when one is available and otherwise audits in the current session. The `code__lookup-agent-run` skill and the internal `eve/internal/code/prwatch` export are removed. ([#5800](https://github.com/vercel/eve/pull/5800))
- A dynamic tool no longer replaces a static tool of the same name: the static tool keeps the name and eve logs an error, as it already did for two dynamic tools with the same name.
  To change a tool for some sessions only, define it only in a dynamic file that returns the usual version to the other sessions.
  Agents whose only tools are dynamic now get the parallel-calls note in their system prompt, and the `$eve.tool_count` span attribute counts the tools offered to the model rather than the tools the agent declares. ([#5638](https://github.com/vercel/eve/pull/5638))

### Features

- The provided `bash` tool accepts an optional `timeout` in seconds, so the model can wait up to 120 seconds for a build or test suite before the command keeps running in the background.
  Calls without `timeout` still wait 30 seconds. Values above 120 wait 120 seconds, and values below 1 wait 1 second. A command still running after the wait returns `status: "running"` as before. ([#5813](https://github.com/vercel/eve/pull/5813))
- `eve/events` exports `createStreamChecker`, which checks a stored session stream against its lifecycle rules.
  Run it over a stored or recorded stream to find lines that break the lifecycle rules, such as a turn that settles twice or a fact that names something never introduced. Its `StreamChecker`, `Violation`, and `ViolationRule` types, and the `StoredLine`, `CommitLine`, and `ProgressLine` types it reads, are exported beside it. ([#5834](https://github.com/vercel/eve/pull/5834))
- Slack message hooks can return `status: "deferred"` to keep a message's turn quiet until a tool call finishes, and `guidance` to tell the model how to treat that one message, so an agent can follow a thread and stay silent with `no_reply` when a reply isn't meant for it.
  `status: "deferred"` skips the `received` acknowledgement. Mentions and DMs outside code channels get that acknowledgement before their hook runs, so for them it keeps only the rest of the turn quiet. A message that isn't deferred and joins the turn shows the status again. eve adds `guidance` as a `<guidance>` block inside the message's `<slack_message>` or `<slack_message_edit>` block, after the metadata and before the content. The Slack docs show how to follow threads the agent already serves with `onMessage`.
  Message edits now go through an app's own message hooks. Without an authored `onMessageEdited`, an edit goes to the hook a new message of the same kind would reach: `onDirectMessage`, then `onMessage`, for DMs; `onAppMention`, then `onMessage`, for messages that mention the agent; `onMessage`, then `onAppMention`, in code channels; and `onMessage` for other messages. Without those hooks, the built-in defaults send edits to DMs, code channel messages, and messages that mention the agent before or after the edit, and drop the rest. Edits are always quiet and ignore `status`, and an authored `onEvent` still comes before this default. The new `ctx.edit` is set while a hook decides an edit.
  In 1.0.0-rc.2, an authored `onAppMention`, `onDirectMessage`, or `onMessage` turned off edits unless the app also defined `onMessageEdited`. Those hooks now also run for edits in threads that have a session. If a hook has side effects, such as `ctx.send()`, `ctx.end()`, or a decision model call, return early when `ctx.edit` is set. To keep edits off, define `onMessageEdited` and return `null`. ([#5801](https://github.com/vercel/eve/pull/5801))
- The provided `bash` tool shows the model its output as plain text instead of JSON, so source code, diffs, and test logs reach the model without escaped newlines and quotes.
  The model reads stdout, then any stderr after a `[stderr]` line, then a final `[exit code: N]` line; for a command still running, its instructions replace the exit code line. The tool's `execute` output, its output schema, and `call.settled` events keep the structured fields. Authored code that reads the conversation, through `ctx.messages` in tools or `ctx.messages()` in dynamic capabilities, sees this text for new `bash` results, and sessions keep the JSON results they already saved. A `bash` tool published over MCP sends the text in `content[0].text`, and its `structuredContent` keeps the structured fields. Wrappers that spread `bash` keep the plain-text view: a wrapper's `execute` that returns a string reaches the model as text, and any other shape as JSON. ([#5822](https://github.com/vercel/eve/pull/5822))
- `auto()` from `eve/models` and `eve/tools/approval` accept `modelOptions.providerOptions`, and `decide()` accepts `providerOptions`, so decision calls can set options such as AI Gateway's `zeroDataRetention`. ([#5846](https://github.com/vercel/eve/pull/5846))
- The code extension (`eve/extensions/code`) sends a prompt about a third of its previous size (4,942 to 1,636 characters) that keeps only coding and safety rules, so agents spend fewer tokens on every step.
  The prompt no longer assumes a chat product or sets consumer policy, such as brevity, asking one question, avoiding em dashes, omitting private references, or not rebasing. Agents that relied on those rules should state them in their own `agent/instructions.md`. Agents publish or write to external systems only when the requester asks for it or for an outcome that requires it, such as a pull request. The prompt asks agents to edit files with the editing tool instead of the shell, and no longer names `apply_patch` specifically. The issue and design checklists moved into the `code__investigate` skill. ([#5805](https://github.com/vercel/eve/pull/5805))
- Update the bundled Workflow runtime to 5.3.0 and create new runs with Workflow spec version 9, which drives each run from one orchestrator.
  Workflow 5.3.0 lets parallel branches advance inline steps without waiting on slower siblings, reuses resolved hooks to skip token lookups on later resumes, and fixes a step that could be created but never run when two executions raced in one process. eve now sets `WORKFLOW_SPEC_VERSION=9` before it creates a world unless `WORKFLOW_SPEC_VERSION` or `WORKFLOW_SEALED_LOG` is already set. Set `WORKFLOW_SPEC_VERSION=8` to keep creating spec 8 runs. Existing runs keep their version. ([#5860](https://github.com/vercel/eve/pull/5860))

### Bug Fixes

- Fix durable agent traces keeping every finished turn that called tools in parallel: each one stayed in the session's serialized context, so step inputs grew with every turn.
  A checkpoint this process had already written, read back through another execution context, was treated as another process's write and forked the turn's trace tree; the stale copy then overwrote the tool completions and the checkpoint was never deleted. A replaced tree now also stops persisting. ([#5835](https://github.com/vercel/eve/pull/5835))
- User-role instructions, static and dynamic, now join the conversation the same way: once ahead of the next turn's input, again when their content changes, and again after a compaction or clear removes them from the history.
  A newer deployment that changes a static user-role instruction adds the new text to existing sessions instead of keeping the text the session started with. Sessions that already hold an instruction don't receive it twice. ([#5638](https://github.com/vercel/eve/pull/5638))
- Every eve build now reads `paths` aliases from the authored package's own `tsconfig.json` or `jsconfig.json`, and an asset import that leaves the authored package fails the build.
  The Nitro host, authored module bundles, and the workflow driver share one resolver. The workflow driver no longer searches parent directories for a config, and an agent directory without its own `package.json` uses the enclosing package's config in every build. Before, only `?raw` asset imports were checked against the package root; now plain imports such as `import notes from "../../notes.txt"` are checked too. If a build fails with "resolves outside package root", move the file into the authored package or into the workspace package that imports it. ([#5879](https://github.com/vercel/eve/pull/5879))
- Model calls made by `decide()` from `eve/ai`, and so by `auto()` and approval `auto()`, now count toward the session's usage and `limits.sessionUsage`. ([#5638](https://github.com/vercel/eve/pull/5638))
- Inline tool execution now requires permission from eve's approval gate.
  When a person answers the same call more than once, eve uses their latest answer. ([#5638](https://github.com/vercel/eve/pull/5638))
- eve now records which of its catalog tools a session has been offered in the same session state as its other definitions, rather than under a separate context key.
  A session an earlier deployment ran still keeps every catalog tool it was offered. ([#5638](https://github.com/vercel/eve/pull/5638))
- Under `eve dev`, eve now throws if a tool call starts before its approval is accepted, or names a different approval as what cleared it. ([#5638](https://github.com/vercel/eve/pull/5638))
- Compacting a session between turns no longer repeats the last question after its answer, so the next turn's new message follows the summary and recent history instead of an already-answered question. ([#5638](https://github.com/vercel/eve/pull/5638))
- Keep child questions and approvals answerable while a serving task remains active after replying to its original call.
  Upgrading a session whose history was cleared or compacted also restores its dynamic user instructions before the next model call. ([#5638](https://github.com/vercel/eve/pull/5638))
- Fix tool-stub validation for memory-only agents, mounted dynamic connection names, and sandbox skill files when an earlier definition starts offering a colliding skill.
  The chosen model also remains visible to session code across separately bundled runtime modules. ([#5638](https://github.com/vercel/eve/pull/5638))
- Dynamic connection resolvers can exchange names within one evaluation without a transient collision, and namespaced tools and skills retain their full name-length validation. ([#5638](https://github.com/vercel/eve/pull/5638))
- Fix release asset uploads failing with 401 through the git extension's `gh` tool.
  The credential lease now covers `uploads.github.com`, not only `api.github.com` and `github.com`. A 401 there was read as a revoked token and opened a sign-in for a user who was already signed in.
  When Vercel Connect starts an authorization without a sign-in URL or device code, the user-scoped GitHub sign-in now fails with `ConnectionAuthorizationFailedError` instead of opening a sign-in prompt with no link. ([#5852](https://github.com/vercel/eve/pull/5852))
- A workflow tool's question that reaches the session after its turn was cancelled no longer fails the session: eve drops it, and the next message starts a turn. ([#5638](https://github.com/vercel/eve/pull/5638))
- Memory slots and schedule collections now offer their tools themselves, so agent info no longer lists them as generated dynamic tool files.
  A tool file at `agent/tools/<slot>.ts` or `agent/tools/schedule__<name>.ts` still replaces those tools, and `disableTool()` there still removes them. Sessions and approvals parked across the upgrade keep working. ([#5638](https://github.com/vercel/eve/pull/5638))
- Upgrade Nitro to 3.0.261103-rc, the first Nitro 3 release candidate eve builds on.
  eve now declares Rolldown 1.2.16 itself and hands that copy to Nitro, so a plain npm install builds without relying on another package to provide Rolldown, and Nitro never installs a package into your app on demand. Importing `nitro/storage`, `nitro/kv`, or `nitro/database` from agent code now fails the build with an explanation instead of pulling in storage drivers. A request with a method its path doesn't declare, other than `HEAD`, now gets `405 Method Not Allowed` with an `Allow` header instead of `404`. `eve dev` runs on env-runner 0.3, and a stopped `eve start` server runs Nitro's close hooks and exits on its own.
  Thanks @pi0 for the investigation in #5167. ([#5870](https://github.com/vercel/eve/pull/5870))
- eve now compiles an agent's dynamic tool, skill, connection, and instructions files, hooks, and memories to one list in the compiled manifest, and runs them as definitions of one shape.
  Rebuild agents after upgrading; authored files don't change. ([#5638](https://github.com/vercel/eve/pull/5638))
- The discovery manifest in `.eve/discovery/agent-discovery-manifest.json` now lists an agent's authored files in one `sources` array, with each file's kind given by its path, instead of one array per kind. ([#5638](https://github.com/vercel/eve/pull/5638))
- Session history now changes in one place, which checks every message as it joins, and under `eve dev` fails a step whose tool results don't follow the calls they answer.
  A turn that fails after the model delivered its structured reply keeps that reply in history instead of an unanswered `eve__reply` call. A compaction whose summary model fails to resolve now appears on the stream as a failed compaction instead of failing the turn before it starts. ([#5638](https://github.com/vercel/eve/pull/5638))
- The model no longer sees an "awaiting approval" note in history after the approval it describes is answered or dropped, because eve now tells each model call about pending approvals from the session's current state instead of writing a note into history when the call parks. ([#5638](https://github.com/vercel/eve/pull/5638))
- eve now renders each model call's system prompt from the current deployment's agent files instead of storing it with the session.
  Session checkpoints move to version 19, without `agent.system`. A deployment from before this change refuses to take over a session this one wrote, so the session stays on the deployment that wrote it, such as after a rollback. ([#5638](https://github.com/vercel/eve/pull/5638))
- A turn's input now joins history before its first model call, so a model call that fails keeps the person's message for the next turn.
  A response the provider filters is the exception: a refusal note replaces its turn's input, so the next turn doesn't send that input again. Completed tool calls and their results stay in history, so the model knows which actions already ran.
  A compaction now opens only once it summarizes or rewrites the history, so `session.compact()` records no change when its model doesn't resolve or the history has nothing to compact. ([#5638](https://github.com/vercel/eve/pull/5638))
- eve's session loop now runs as a kernel that owns every session transition, with no change in behavior. ([#5638](https://github.com/vercel/eve/pull/5638))
- Prevent `gh-signed-commit` from publishing another file's contents for paths that resemble Git stage syntax or silently losing file modes and types.
  The command now reads staged paths literally and rejects additions or updates involving executable files, symlinks, submodules, or mode changes before contacting GitHub. Staged changes remain intact; publish unsupported changes with native Git and a configured signing key. ([#5863](https://github.com/vercel/eve/pull/5863))
- Ending a stranded session now writes the same checked commit as any other session end.
  A stranded stream that never recorded `session.started`, such as one an older deployment opened, gets it in the commit that ends the session. ([#5638](https://github.com/vercel/eve/pull/5638))
- Self-hosted eve servers now close their Workflow world on shutdown, so a pending workflow `sleep` or delivery retry no longer holds the process open until the supervisor kills it.
  If closing the world fails or takes longer than 5 seconds, eve logs it and still runs the rest of its shutdown, including sandbox shutdown and the final trace flush. ([#5879](https://github.com/vercel/eve/pull/5879))

## 1.0.0-rc.2

Released 2026-11-02 · [Compare with 1.0.0-rc.1](https://github.com/vercel/eve/compare/eve%401.0.0-rc.1...eve%401.0.0-rc.2)

### Features

- Set `approval` in `agent.ts` to gate every tool, connection, and subagent call from one policy.
  The agent's policy runs beside each entry's own `approval` and the stricter result wins, so it can add a gate but never remove one. Subagent sessions inherit the root agent's policy. Thanks @kingztech2019 and @taoufik-ia for the proposals in #145 and #2673. ([#5793](https://github.com/vercel/eve/pull/5793))
- Slack sends a person's edit to a message the agent serves to that thread's session, as a `<slack_message_edit>` with a diff of the changed lines and the full edited text, and `slackChannel({ onMessageEdited })` decides which edits reach the agent.
  An edit follows the channel's `turnPolicy` like any message: by default it joins a running turn, and if the agent already replied, it starts a new turn, which shows no thread status until its first tool call finishes; add the `no_reply` tool so the agent can stay quiet when an edit changes nothing. By default, eve sends edits to DMs, code channel messages, and messages that mention the agent before or after the edit. With an authored `onAppMention`, `onDirectMessage`, or `onMessage`, edits need their own `onMessageEdited`, so they can't skip those hooks' checks; until then they go to `onEvent` or are dropped.
  The generated Slack app manifest now subscribes to the `message.channels`, `message.groups`, `message.im`, and `message.mpim` events and adds the `channels:history`, `groups:history`, `im:history`, and `mpim:history` scopes, which Slack requires to send edits. Reinstall the Slack app to grant them. With these events, the default handler also answers DMs without extra setup, and an authored `onEvent` receives every message event in channels the app has joined. ([#5796](https://github.com/vercel/eve/pull/5796))
- Add the Tavily MCP integration to the registry, so `eve add connection/tavily` connects web search, extraction, crawling, and URL mapping through Vercel Connect OAuth. ([#5731](https://github.com/vercel/eve/pull/5731))
- Dynamic functions can read the session's sandbox with `ctx.getSandbox()`, the same handle tools and hooks get.
  eve runs dynamic functions before every model call, so read the sandbox inside `ctx.memo`, keyed on what would change the files, such as the latest checkout call in `ctx.view`. `ctx.getSandbox()` isn't available while choosing the model. ([#5802](https://github.com/vercel/eve/pull/5802))
- `eve add channel/telegram` now offers guided setup with Vercel Connect or portable credentials.
  With Connect, it stores the bot token in a Telegram connector and routes the connector's triggers to `/eve/v1/telegram`, so Connect registers and verifies the webhook. With portable credentials, it writes the bot token and a generated webhook secret to `.env.local`. ([#5810](https://github.com/vercel/eve/pull/5810))
- Session events can now record a call or a content part that its turn made without a model run: `call.requested` accepts an `owner` of `{ turnId }`, and `content.completed` leaves out `runId`, with `scope.turnId` naming the turn.
  The fold, the client's conversation, and the Slack channel place both under their turn. `ContentCompletedData.runId` is optional and `CallOwner` has a third variant in TypeScript, so code that reads `runId` as always present or switches over owners needs a default branch. Stream version 27 also now allows a later release to add call owners, and a reader treats a call whose owner it doesn't know as the session's. ([#5771](https://github.com/vercel/eve/pull/5771))

### Bug Fixes

- `eve dev` now resolves a string agent model through a custom `globalThis.AI_SDK_DEFAULT_PROVIDER`, as `eve start` does, instead of routing it to the local AI Gateway connection. ([#5789](https://github.com/vercel/eve/pull/5789))
- Only sign-ins the runtime starts can hold a turn.
  A tool result shaped like a sign-in request, such as JSON from an MCP or OpenAPI connection, no longer opens a sign-in or changes who the turn runs as. ([#5790](https://github.com/vercel/eve/pull/5790))
- Deliver Slack DM thread replies posted with "Also send to direct message" to the agent.
  Thanks @dohooo for reporting this in #5774. ([#5776](https://github.com/vercel/eve/pull/5776))

## 1.0.0-rc.1

Released 2026-10-31 · [Compare with 1.0.0-rc.0](https://github.com/vercel/eve/compare/eve%401.0.0-rc.0...eve%401.0.0-rc.1)

### Features

- Removed the Build an Agent tutorial from the docs, and the link to it from the README that `eve init` writes; the old tutorial URLs redirect to the matching guides. ([#5717](https://github.com/vercel/eve/pull/5717))

### Bug Fixes

- Default scaffolded projects to `@vercel/connect@2.7.0` and require `^2.7.0` for the optional `@vercel/connect` peer.
  Earlier `@vercel/connect` releases reject eve 1.0 prereleases as a peer, which made `npm install` fail with `ERESOLVE` on freshly scaffolded projects. ([#5733](https://github.com/vercel/eve/pull/5733))

## 1.0.0-rc.0

Released 2026-10-30 · [Compare with 0.91.0](https://github.com/vercel/eve/compare/eve%400.91.0...eve%401.0.0-rc.0)

### Breaking Changes

- eve 1.0 puts stable APIs under semantic versioning: they change incompatibly only in a major release, and a deprecated API keeps working until the next one.
  The [stability policy](https://eve.dev/docs/reference/typescript-api#stability-policy) lists which APIs are stable and which are experimental. To move an existing project, follow [Upgrade to 1.0](https://eve.dev/docs/guides/upgrade). ([#5620](https://github.com/vercel/eve/pull/5620))

### Features

- Setup prompts for coding agents from a prerelease eve CLI now use its dist-tag, such as `npx eve@rc init`, instead of `npx eve@latest`. ([#5620](https://github.com/vercel/eve/pull/5620))
- `eve add` now installs a registry item on an eve prerelease, such as `1.0.0-rc.0`, when that version meets the item's minimum eve version.
  Previously no prerelease satisfied a requirement such as `>=0.62.0`, so every item that declared one failed with "This registry item requires eve". ([#5620](https://github.com/vercel/eve/pull/5620))

### Bug Fixes

- A `HEAD` request to a channel path that declares `GET` but not `HEAD` now gets `405 Method Not Allowed` with an `Allow` header instead of `404`, and the `GET` handler doesn't run.
  Declare `HEAD()` on a path to answer `HEAD` requests there, under any parameter name: `HEAD("/items/:itemId")` answers for `GET("/items/:id")`. Paths that already declare `HEAD()`, such as `/` and `/eve/v1/health`, are unchanged. On a CORS-enabled path, the `405` carries the CORS headers, so a browser can read it.
  `eve build` and `eve dev` no longer merge the app root's `nitro.config`, `.nitrorc`, or `.env` files into eve's own Nitro host, and no longer serve an app-root `server.*` or `index.html` as a catch-all in front of eve's routes. A Nitro app that shares its root with an eve agent, such as a TanStack Start host, keeps its Nitro configuration to itself. eve still loads `.env`, `.env.local`, `.env.development`, and `.env.development.local` for `eve dev` through its own environment handling, and still serves files in an app-root `public/` directory as static files.
  `eve dev` now rebuilds its host when a connection turns on events or an extension mount changes the package export it imports. Before, those edits reused the running host, so the event receiver route or the new mount stayed missing until `eve dev` restarted. ([#5692](https://github.com/vercel/eve/pull/5692))
- Background work a channel route registers with `waitUntil` while its streamed response is still being sent now runs to completion on hosted platforms, instead of being dropped.
  Channel route `params` keep encoded path separators (`%2F` and `%5C`) encoded, so a param can no longer contain a `/` or `\` that the request path never had. Other percent-encoded characters are still decoded, so `/files/caf%C3%A9` gives `café`; a handler that expected `%2F` decoded to `/` must now decode it itself.
  Agent text that mentions a Nitro build constant such as `import.meta.dev` now reaches production builds unchanged, instead of being rewritten to its value or failing the build. Skill files are embedded in the server bundle instead of Nitro server assets, so hosted output no longer ships Nitro's storage layer unless authored code imports Nitro storage itself.
  A channel path that declares both `GET()` and `WS()` now accepts WebSocket upgrades, which the `GET` route used to answer as a plain HTTP request. WebSocket routes register for `GET` only, the method an upgrade uses. Because one handler serves both, the two routes must name their path parameters the same way; `eve build` rejects a pair such as `GET("/rooms/:id")` and `WS("/rooms/:room")`.
  Vercel service builds keep the schedule consumer function and its queue trigger, so dynamic schedules deliver their occurrences.
  `eve start` now runs the server's shutdown hooks, such as flushing instrumentation, when it stops the server in an environment that sets `CI`. The built server no longer inherits `CI` or `NITRO_UNIX_SOCKET` from `eve start`.
  A server without eve's workflow program runtime installed now fails a generated workflow program with an error that explains why, instead of importing the runtime from a path hosted output can't resolve. ([#5698](https://github.com/vercel/eve/pull/5698))
- Show the expected GitHub-side result as the gh tool's activity label instead of the generic tool name. ([#5668](https://github.com/vercel/eve/pull/5668))

## 0.91.0

Released 2026-10-30 · [Compare with 0.90.0](https://github.com/vercel/eve/compare/eve%400.90.0...eve%400.91.0)

### Breaking Changes

- `session.clear()` now cancels a running turn and every working task before it clears history, instead of waiting for the turn to finish.
  Previously a clear sent while a turn waited on tasks didn't run until the tasks finished, and never ran if one hung. Tasks a clear stops end with `task.ended` `outcome: "cancelled"`, and no task result the cleared conversation hadn't read reaches the next turn. ([#5619](https://github.com/vercel/eve/pull/5619))

### Features

- Hooks can start a session's next turn with `ctx.continue()` from `turn.settled` and `*` handlers.
  Other handlers don't receive it. It continues a completed turn, or a turn the same hook cancelled, and hooks that continue one turn share its next turn. It takes `MessageContent` with `session.send()`'s `context` and an optional `auth`, returns `{ queued }` synchronously, and yields to any other turn, cancel, clear, or reset that comes first. `delivery.admitted` records `source: { channel, hook }`. ([#5555](https://github.com/vercel/eve/pull/5555))

### Bug Fixes

- The `bash` tool now keeps only the last 50 KiB of each output stream while a command runs, so a verbose command no longer holds its whole stdout and stderr in memory.
  Very large output no longer fails with `Cannot create a string longer than 0x1fffffe8 characters`. Output past the limit is noted as `earlier output omitted`, as it already was for commands left running.
  Thanks @mrud for reporting this in #5651. ([#5653](https://github.com/vercel/eve/pull/5653))
- HTTP Basic auth now compares the username and password in constant time on every request, so response timing no longer reveals whether the username matched. ([#5521](https://github.com/vercel/eve/pull/5521))
- Anthropic agents no longer fail with a 400 when the model calls a server tool, such as `web_search` or programmatic `code_execution`, beside a local tool.
  Anthropic runs that server tool after the local results arrive and returns its result at the start of the next response, so the next request must end on those local results. Until that result arrives, eve now holds a message that steers the turn for one model step, holds changed catalog or skill announcements, sends an empty-response retry's note as a system instruction, and keeps compaction from separating the deferred result from its call or adding a resumption message after the local results. When the result can no longer arrive, because the turn was cancelled, failed, or retried, or a new turn starts, eve answers the server call as one whose outcome is unknown, so the model reads the new message right away.
  Thanks @jam3gw for reporting this in #4890. ([#4891](https://github.com/vercel/eve/pull/4891))
- A Discord `display: "select"` request with an option `id` longer than 100 characters now fails with a clear error instead of posting a select whose truncated value came back as an id the request never offered, which dropped or mismatched the user's choice. ([#5533](https://github.com/vercel/eve/pull/5533))
- Sessions now fail controls their eve version does not support, so the control's delivery settles `failed` instead of never settling. ([#5622](https://github.com/vercel/eve/pull/5622))
- A provider tool result that arrives in the response after its call, such as an Anthropic tool search the model started beside a local tool, now settles the call the earlier step introduced.
  Previously eve published that call a second time, so with the session-event checker on (`eve dev`, `eve eval`, or `EVE_CHECK_SESSION_EVENTS=1`) the step failed with `introduced-twice`, and without it the session log recorded one call introduced twice. ([#5648](https://github.com/vercel/eve/pull/5648))
- A turn cancellation raised while the model is being resolved now cancels the turn instead of failing the session with `MODEL_SELECTION_FAILED`, even when it arrives before the turn's abort signal fires.
  Thanks @burn2delete for reporting this and proposing the fix in #4273. ([#4274](https://github.com/vercel/eve/pull/4274))
- Session steps now return only the session projection rows they changed, instead of every row of each changed table, so a step's stored output no longer grows with the calls and parts the turn already settled.
  Thanks @mrud for reporting this in #5635. ([#5642](https://github.com/vercel/eve/pull/5642))
- Slack approval and question cards now show their prompt, tool input, and answer as literal text.
  A model-written `<!channel>` or `<url|label>` in a prompt or tool input no longer notifies the channel or hides a link's real destination from the approver. `Card(...)` rendering is unchanged. ([#5517](https://github.com/vercel/eve/pull/5517))
- A connection in `agent/connections/*.ts` now keeps an `approval` written as `{ request, response, prompt }`, so its tools ask for approval and run its `response` policy.
  Previously only the function form was kept and the object form was dropped, so the connection's tools ran without asking anyone. A malformed `approval` now fails resolution instead of being ignored. ([#5632](https://github.com/vercel/eve/pull/5632))
- Teams approval and question cards now show the prompt, tool input, and answer as literal text.
  A model-written `[docs](https://evil.example)` no longer renders as a link whose label hides its destination. The cards use `RichTextBlock` text runs, and the message text is sent as plain text. ([#5529](https://github.com/vercel/eve/pull/5529))
- Teams inbound verification now accepts only RS256-signed Bot Connector tokens, as Microsoft documents, instead of using the algorithm named in the token header. ([#5530](https://github.com/vercel/eve/pull/5530))
- `ctx.turn.input` keeps the turn's input after the turn pauses for an approval, a question, a sign-in, or a budget answer.
  Dynamic values no longer see empty input after the pause, including `auto()` if its per-turn memo was invalidated. ([#5628](https://github.com/vercel/eve/pull/5628))
- `web_fetch` now rejects a `timeout` of zero or less as invalid tool input, instead of throwing an opaque `RangeError` or aborting the request immediately. ([#5532](https://github.com/vercel/eve/pull/5532))
- `eve` setup now opens browser URLs on Windows through `rundll32` instead of `cmd /c start`, so `&` or `|` in a URL is no longer interpreted by the shell. ([#5522](https://github.com/vercel/eve/pull/5522))

## 0.90.0

Released 2026-10-29 · [Compare with 0.89.0](https://github.com/vercel/eve/compare/eve%400.89.0...eve%400.90.0)

### Breaking Changes

- `GET /eve/v1/info` now serves only operator principals and returns 403 to end users.
  The route answers `service` and `runtime` principals and callers a configured `localDev()` admits, and returns `403` with code `info_forbidden` to everyone else. To give another credential access, return `principalType: "service"` from its `AuthFn`, or `allowAgentInfo: true` from an `EveAuthFn`; `allowAgentInfo: false` denies a caller that would otherwise qualify. The payload stays at version 5 with every field, and `client.info()` now ignores unknown fields and reads unknown enum strings as `"unrecognized"`, so handle that value when switching on fields such as `mode` or `sourceKind`. `kind` discriminants stay closed, so a new variant needs a version bump. ([#5542](https://github.com/vercel/eve/pull/5542))
- Tool-stub grants on Vercel OIDC subjects move from `vercelOidc` to the new `eveVercelOidc` helper in `eve/channels/eve`.
  `vercelOidc` and `AuthResult` from `eve/channels/auth` now carry identity only. Rename grant-bearing `vercelOidc` calls to `eveVercelOidc`; the options are unchanged. `vercelOidc` now throws when a `subjects` entry is not a string. Type custom callbacks that return `allowToolStubs` as `EveAuthFn` from `eve/channels/eve`. ([#5542](https://github.com/vercel/eve/pull/5542))

### Features

- A connection's `headers` and `toolCall.providedArguments` callbacks now receive `ctx.approval.responder` while an approved tool call runs, so an MCP or OpenAPI server can act for the person who approved it.
  As in a `defineTool` tool, `ctx.approval.responder.getToken(provider)` resolves the approver's token without starting a sign-in. The call still runs as the requester, and its `auth` token stays the requester's. `ctx.approval` is absent for calls that needed no approval and while eve lists the connection's tools. ([#5605](https://github.com/vercel/eve/pull/5605))

### Bug Fixes

- `eve build` no longer fails with `Cannot access '<name>' before initialization` while evaluating authored modules whose shared bundle chunks import each other.
  Compile now keeps top-level evaluation in source order. Thanks @blaesild for reporting this and pinpointing the fix in #5514. ([#5516](https://github.com/vercel/eve/pull/5516))
- Resumed sessions now fill in top-level channel `state` fields that a later deploy added to the `defineChannel` seed (or to a built-in channel's state), instead of leaving them `undefined`.
  This runs at every step boundary, so a seed field a session deletes from `channel.state` comes back at the next step. Set the field to `null` (or `undefined`) to clear it instead. ([#5549](https://github.com/vercel/eve/pull/5549))
- A connection tool call with an approval policy now runs once the sign-in it stopped for completes, instead of failing as if its connection had changed.
  Thanks @exbald for reporting #5564. ([#5570](https://github.com/vercel/eve/pull/5570))
- A connection tool call no longer fails with `Instance type "null" is invalid` when the model omits an argument whose schema declares a `null` default it does not allow, such as Pydantic's `{ "type": "string", "default": null }` for `x: str = None`. eve fills schema defaults once, when the call runs, instead of filling them before approval and rejecting them on the second check. ([#5510](https://github.com/vercel/eve/pull/5510))
- The GitHub channel now applies the state a later webhook brings to an existing session, so a turn after a push (or a comment after a push) checks out the new PR head instead of the old one, and reacts to the comment that triggered it.
  Thanks @blicksky for reporting this in #1554, and @haydenbleasel for reporting the reaction symptom. ([#4874](https://github.com/vercel/eve/pull/4874))
- Messages a schedule sends with `to()` on Vercel now carry the deployment that ran the schedule, so an idle session they continue hands off to the new deployment like one a route reaches.
  Thanks @dohooo for reporting this in #5598. ([#5599](https://github.com/vercel/eve/pull/5599))
- `eve dev --agent <name>` in an agent workspace now uses the model connection saved by `/login`.
  Previously the dev host looked for it under the member directory, so a Vercel account sign-in failed every model call with "The model connection is unavailable". Thanks @cnaccio for reporting this in #5505. ([#5506](https://github.com/vercel/eve/pull/5506))

## 0.89.0

Released 2026-10-29 · [Compare with 0.88.1](https://github.com/vercel/eve/compare/eve%400.88.1...eve%400.89.0)

### Breaking Changes

- Client `messages` now show only the session's current conversation, so messages from before a clear no longer appear.
  `messages` and `transcriptOf()` follow each turn's `follows` and a completed context change's `selects`, as `conversation(view)` does, and leave out turns outside the conversation. The session `view` still holds every retained turn. ([#5597](https://github.com/vercel/eve/pull/5597))
- The `gh` tool takes an optional `repository` instead of `permissions`, runs any `gh` or `git` subcommand, and leaves every access decision to `github.authorize`.
  `github.principalType` is now required and decides what `authorize` receives: `{ argv, auth, owner, repository, token }` for `"app"`, and `{ argv, auth, repository, token }` for `"user"`, where `repository` may be `null`. eve no longer matches `--repo` and other explicit targets against the declared repository or limits `git` to `fetch`, `ls-remote`, `pull`, and `push`; check `argv` in `authorize` if your policy depends on them. ([#5595](https://github.com/vercel/eve/pull/5595))
- `history` passed to `send()`, `create()`, or the eve channel's `onMessage` now rejects an entry with a field other than `id`, `role`, or `text` instead of dropping it.
  `InvalidSessionHistoryError` names the entry and its unknown fields. Map stored messages to `{ id, role, text }` before passing them, so fields a later release accepts never change what an existing caller sends. ([#5597](https://github.com/vercel/eve/pull/5597))

## 0.88.1

Released 2026-10-29 · [Compare with 0.88.0](https://github.com/vercel/eve/compare/eve%400.88.0...eve%400.88.1)

### Features

- Approval spans now record who approved or denied the call as `agent.approval.responder.type` and `agent.approval.responder.id`, an approved call's tool span records its approver as `agent.tool.approver.type` and `agent.tool.approver.id`, and the `interaction.settled` instrumentation event carries the same `responder`.
  An approved call runs as the requester, so until now traces showed only the requester and an audit had to read the session stream to find the approver. The responder's id follows the same rule as the turn's principal ids: it is recorded only when the trace policy records both inputs and outputs and the conversation is public or running in development. ([#5596](https://github.com/vercel/eve/pull/5596))
- The MCP channel's `agent_get` now returns an optional `statusMessage` while an invocation is `working`.
  It names the tool call that is running, using the tool's activity label when it has one, so MCP clients can show progress instead of a bare `working`. ([#5314](https://github.com/vercel/eve/pull/5314))

### Bug Fixes

- Release notes now list breaking changes first and use plain headings, one paragraph per change, and a single compare link.
  A `minor` changeset always appears under Breaking Changes, so breaking changes merged with an internal PR title are no longer left out. The 0.86.0 and 0.87.0 notes now include the two breaking changes they missed. ([#5588](https://github.com/vercel/eve/pull/5588))
- Upgrade `undici` to `8.12.3` for the security fixes published in `8.12.2`.
  A TLS 1.2 server that renegotiates to a certificate for another host now fails the `web_fetch` request instead of crashing the process. Thanks @pedro757 for reporting this in #5589. ([#5591](https://github.com/vercel/eve/pull/5591))

## 0.88.0

### Release eve@0.88.0 | 2026-10-29 | minor

### 🚀 Features

- `git({ github })` now requires an `authorize` callback as its only repository access control, drops `org`, and adds `principalType: "user"` to run `gh` commands with the caller's own GitHub permissions. [#5562](https://github.com/vercel/eve/pull/5562)

  To migrate, remove `github.org` and move the restriction into `authorize`, for example `authorize: ({ repository }) => repository.toLowerCase().startsWith("acme/")`. Each command still declares one `owner/name` repository; app tokens are scoped to that repository in its owner's installation.

  With `principalType: "user"`, the `gh` tool resolves the caller's token through `ctx.getToken`, so eve signs the caller in once for every repository and again when GitHub rejects the token.

- Slack channels can add each sender's display name, real name, and email to model-visible message metadata with the new `messageContext.users` option. [#5536](https://github.com/vercel/eve/pull/5536)

  `users: true` adds names, `users: { email: true }` adds emails too, and `users: { name: false, email: true }` adds emails only. The triggering author's profile is also written to `message.author` and the default Slack auth attributes. Pass `resolve(user, next)` to own caching around eve's `users.info` lookup.

  Slack message metadata is now grouped into `<sender>`, `<bot>`, and `<thread>` blocks. `sender_type` and `sender_id` become `type` and `id` inside `<sender>`, `bot_user_id` and `is_mentioned` become `id` and `mentioned` inside `<bot>`, and the team, channel, and timestamp fields move into `<thread>`.

### Other Changes

See the [full list of changes](https://github.com/vercel/eve/compare/eve%400.87.0...eve%400.88.0).

### Contributors

- [@ruiconti](https://github.com/ruiconti)

## 0.87.0

Released 2026-10-28 · [Compare with 0.86.0](https://github.com/vercel/eve/compare/eve%400.86.0...eve%400.87.0)

### Breaking Changes

- Typed `eve/client` errors now extend the new `EveError` (from `eve/client` and `eve/sessions`) with a stable snake_case `code`, and `session.snapshot()` now returns the full session state, including the opaque `inbox` value.
  Match `SessionNotActiveError` on `session_not_active` or `session_not_ready` instead of `EVE_SESSION_NOT_ACTIVE`, expect `ClientError.code` to be `http_error` when the response had none, and narrow with `ClientError.is(error)` and friends instead of `instanceof`. Persist the `session` that `snapshot()` returns as is to keep `inbox` across restores. ([#5479](https://github.com/vercel/eve/pull/5479))
- Rename the terminal display flags on `eve dev` and `eve remote connect` to `--show-tools`, `--show-reasoning`, `--show-subagents`, and `--show-connection-auth`.
  The old `--tools`, `--reasoning`, `--subagents`, and `--connection-auth` display flags are no longer accepted, and rendering defaults are unchanged. Model reasoning effort still uses `--reasoning` on `eve init` and `eve set model`. ([#5479](https://github.com/vercel/eve/pull/5479))
- Rename `reset()` to `end()` on client sessions, frontend stores/hooks, and channel/Slack handles, and the HTTP retirement endpoint to `POST /eve/v1/session/:sessionId/end` (upgrade the server before using the new client).
  Ending keeps the retired ID: use `newSession()` or `client.sessions.create()` for a fresh conversation, or `clear()` to clear context in place; remote-agent and session-history compatibility encodings remain unchanged. ([#5479](https://github.com/vercel/eve/pull/5479))
- eve's authoring and configuration types no longer expose AI SDK, zod, OpenTelemetry, or channel-adapter types, so import eve's own types where you named the third-party ones.
  Agent `model` fields accept `EveLanguageModel`, `DecisionModel` requires specification `v4`, memory providers return `MemoryToolSet` instead of the removed `MemoryToolDefinition`, `TokenUsage` is exported from `eve`, and `eve/instrumentation/otel`, `eve/channels/linq`, and `eve/channels/photon` export eve-owned span processor/exporter, `LinqWebhookVerifier`, and `PhotonIMessageWebhookVerifier`/`PhotonProjectCredentials` types. Any AI SDK language model or OpenTelemetry processor still type-checks wherever eve accepts one. ([#5479](https://github.com/vercel/eve/pull/5479))
- Import durable primitives from `eve/workflow` and run/hook operations from `eve/workflow/api`, because bare `workflow` imports now fail in authored modules.
  Both entries declare eve-owned types: `start(workflow, args?)` takes no options, runs expose only `runId`, `status`, `returnValue`, and `cancel()`, and `getHookByToken` is removed, so pass a deterministic `token` to `createHook` and call `resumeHook(token, payload)`. Ambient Workflow types are no longer needed, though existing `eve/workflow-modules` tsconfig entries can stay through 1.x. ([#5479](https://github.com/vercel/eve/pull/5479))
- The just-bash escape hatches and the Discord Gateway relay move to experimental entries, so update their imports.
  Pass `customCommands` and `filesystem` as `JustBashSandbox.environment({ experimental: { customCommands, filesystem } })` and import their types, such as `JustBashCommand` and `JustBashFilesystem`, from `eve/experimental/sandbox/just-bash`. Import `runDiscordGatewayRelay` (formerly `experimental_runDiscordGatewayRelay`) from `eve/experimental/channels/discord/gateway` instead of `eve/channels/discord/gateway`. ([#5479](https://github.com/vercel/eve/pull/5479))
- Import `defineWorkspaceAgent`, `WorkspaceAgentDefinition`, and `WorkspaceAgentTransport` from `eve/experimental/workspace` instead of `eve`.
  The helper is experimental; workspace layout and `eve/vercel` remain stable. ([#5479](https://github.com/vercel/eve/pull/5479))
- Builds now reject agent and connection definitions that don't come from eve's helpers.
  Export `defineAgent({...})` from every local `agent.ts` (and return it from dynamic subagents), wrap static connections in `defineMcpClientConnection` or `defineOpenAPIConnection` (plain objects no longer default to MCP), and create sentinels only with `defineDynamic()`, `disableTool()`, and `disableRoute()`. Move an `agent/sandbox.ts` that sits beside `agent/sandbox/` to `agent/sandbox/sandbox.ts`. ([#5479](https://github.com/vercel/eve/pull/5479))
- Remove the undocumented public exports `isDisabledToolSentinel`, `isDisabledRouteSentinel`, `isInstrumentationDisabled`, `answerFromText`, `failureOf`, and Linear's `defaultOnAgentSession`.
  Use `failure(view, turnId)` from `eve/events` on a folded view, or check raw `turn.settled` and `session.ended` events for `outcome === "failed"`. Omit `onAgentSession` to keep Linear's default handler. ([#5479](https://github.com/vercel/eve/pull/5479))
- Flatten client stream retry settings into `reconnect?: false | ReconnectOptions`.
  Replace `streamReconnectPolicy: { reconnect: false }` with `reconnect: false`, move `streamOpenReconnectPolicy` fields under `reconnect`, and rename `retryableErrorStatuses` to `retryableStatuses`. The `StreamReconnectPolicy` and `StreamReconnectRetryPolicy` types are removed in favor of `ReconnectOptions`. ([#5479](https://github.com/vercel/eve/pull/5479))
- Rename `compaction.thresholdPercent` to `compaction.threshold`, which takes a 0–1 fraction.
  The old key now fails with migration guidance. Set `limits.sessionUsage: false` to disable usage limits, including limits inherited from a parent agent. ([#5479](https://github.com/vercel/eve/pull/5479))
- Built-in channel state types no longer publish the default handlers' bookkeeping, so keep custom handler data in your own state keys.
  Hidden fields include Slack `taskCards`, `threadStatus`, and the code-channel reply fields `replyThreadTs` and `pendingReplyThreadTs`, Chat SDK streaming fields, `pendingSignIns`, prompt-card fields, and Discord's `interactionToken` (read it from the Discord handle), and `TelegramHitlState` is no longer exported. `SendTurnPayload` is now exported from `eve/client`. ([#5479](https://github.com/vercel/eve/pull/5479))
- Slack `initialMessage` now accepts Markdown, text, raw blocks, or a card, with optional files uploaded into the root message's thread.
  Remove unsupported `Modal*`, `ExternalSelect*`, `TextInput*`, `CardJSXElement`, `CardJSXProps`, `isCardElement`, and `cardChildToFallbackText` exports, plus the card builders' JSX-props overloads and their `*Props`, `ContainerProps`, and `ChatElement` types. Call builders with their data forms such as `Button({ id, label })`, use `CardText` for labels, native Slack view data for modals, and `cardToFallbackText` for whole cards (see [Slack cards](https://eve.dev/docs/channels/slack#cards)). ([#5479](https://github.com/vercel/eve/pull/5479))
- Memory document backend `read()` and `write()` inputs use `signal` again, restoring the pre-0.84.0 contract.
  Only backends and direct calls using the `abortSignal` input from `0.84.x` need updating; memory and tool execution contexts still expose `ctx.abortSignal`. ([#5433](https://github.com/vercel/eve/pull/5433))

### Features

- Clarify that Next.js `servicePrefix` supports manually configured Vercel services and production proxying; it is not a legacy option. ([#5479](https://github.com/vercel/eve/pull/5479))

## 0.86.1

Not published; these changes shipped in 0.87.0.

### Bug Fixes

- Resolve catalog dependencies in staged packages so npm can install them. ([#5554](https://github.com/vercel/eve/pull/5554))
- Restore current release notes to `CHANGELOG.md` at the package root. ([#5552](https://github.com/vercel/eve/pull/5552))

## 0.86.0

Released 2026-10-28 · [Compare with 0.85.0](https://github.com/vercel/eve/compare/eve%400.85.0...eve%400.86.0)

### Breaking Changes

- Remove the disabled scaffold agent helper and the legacy root-tool registry setup handoff.
  Old scaffold imports must migrate to `eve/extensions/self-modification/local`; the current local and remote extensions and the old-layout migration error remain unchanged. ([#5518](https://github.com/vercel/eve/pull/5518))

### Features

- `EVE_CALLBACK_TRUSTED_ORIGINS` now accepts a leading `*.` label, such as `https://*.preview.example.com`, so a remote agent can trust preview parents whose deployment URLs change on every deploy.
  The wildcard matches exactly one subdomain label, and `*.vercel.app` and trailing dots are rejected. ([#5539](https://github.com/vercel/eve/pull/5539))
- Hide `eve init --channel-web-nextjs` from `eve init --help` in favor of `eve add channel/web`.
  The flag still works. The README and coding-agent setup instructions now point to `eve add channel/web`, which also sets up sign-in. ([#5474](https://github.com/vercel/eve/pull/5474))
- Ship current release notes at `dist/CHANGELOG.md` with a version-pinned link to the full changelog. ([#5446](https://github.com/vercel/eve/pull/5446))

### Bug Fixes

- The experimental Vercel schedule provider bundles Schedules SDK alpha.19 and identifies eve to the Schedules API with an `x-vss-framework: eve` header. ([#5528](https://github.com/vercel/eve/pull/5528))
- A file returned by a tool now becomes a "could not be stored" note when the session's sandbox rejects the write, instead of failing the step and replaying its model call and tools. ([#4843](https://github.com/vercel/eve/pull/4843))
- A turn's principal no longer changes while it runs.
  Only the turn's own principal can answer a pending `ctx.ask()` or `ask_question` by typing, whether a workflow tool, a subagent or a remote agent asked; another person's text waits and runs as their own turn instead of answering the question under the asker's auth. A typed answer updates the claims on `ctx.session.auth.current`, so its `delivery.consumed` hook and the rest of the turn see the request that sent it. Someone else's button answer still settles the request as its responder. ([#4925](https://github.com/vercel/eve/pull/4925))

## 0.85.0

### Minor Changes

- 24c6b9f: Client requests now reject redirects by default, including session writes and event streams. Update redirecting base URLs to their final destination, use `redirect: "manual"` to stop at redirects, or explicitly opt into `"follow"` only when every redirect destination is trusted.
- c8328f8: Protected cross-project callbacks now require reciprocal Vercel Trusted Sources and an explicit `EVE_CALLBACK_TRUSTED_ORIGINS` allowlist on the remote deployment. Callback URLs no longer include the parent's deployment-wide bypass secret; listed origins instead receive the remote's short-lived OIDC credential.
- 5cfec0e: Slack renderers can restyle approval, question, and budget prompt cards with a new `interactionCard(card, next)` hook, while eve keeps routing, batching, action IDs, and card updates. Cards now update from the session for every request kind, so a question answered by a typed reply or withdrawn, or a settled budget prompt, no longer keeps live buttons.
  
  Breaking changes:
  
  - `SlackChannelState.pendingApprovalCards` is replaced by `interactionCards`. Cards posted before the upgrade keep their buttons.
  - `SlackTaskCard` is renamed to `SlackCardMessage`, which both `taskCard` and `interactionCard` return.
  - Clicking a question no longer rewrites its card from the webhook. The buttons stay until the session admits the answer, and apps that post eve's controls themselves no longer get that rewrite.
  - An approval's buttons disappear once its answer is admitted, so a later click can't change it. A denied approval reads **Deny** instead of **Cancel**, and a direct-message request's thread note reports the same outcome as its card.

### Patch Changes

- f20a7a1: Bind native Teams activities to the verified Bot Connector token's service URL before dispatch. Connector requests require HTTPS and reject redirects, keeping bearer credentials on the validated destination.
- 4f290a7: Sessions whose deployment runs eve 0.69 through 0.83 now move to a v27 deployment the next time they receive a message while idle, or earlier when a channel prepares them for the next message, instead of staying on their original deployment until they time out. eve compacts the earlier conversation as the session moves, so the model continues from a summary; the stored transcript stays intact, and new turns continue after it. Remembered tool approvals and usage limits start over.
- 0553a67: Keep continuation capabilities out of session lookup and child-interaction failure logs, including capability values embedded in error messages and causes. Failure diagnostics retain correlation fields and non-secret error details.
- e54f078: Render Teams mention display names and fallback IDs as literal text, preserving names that contain ampersands or angle brackets without changing mention identity.
- ba52da4: Remove the deprecated internal setup type alias `RunPnpmOptions`. Setup tooling should use `RunPackageManagerOptions`; package-manager command behavior is unchanged.
- 5b8a34b: `to(channel, target).send()`, Slack's `onEvent` `ctx.send()`, dynamic schedules' `to().send()`, and channel `receive` hooks now accept the same options as `from(address).send()`, including `history`, `idempotencyKey`, and `title`. Slack derives a threadless target's session from `idempotencyKey`, and a dynamic schedule's keyed send reaches the session its earlier attempt started, so a retried send no longer starts a second thread or session.
- 6ea94da: Set `codeChannels: true` on `slackChannel()` to serve Slack code channels as one session per channel. The agent answers un-mentioned messages, replies top-level or in the thread a person wrote in, and follows Slack's session status and stop. The option also adds the code channel scopes and events to the app manifest. A code channel session has no thread: `threadTs` is empty or `null`, and `ctx.slack.codeChannel` marks it. Address its session with `{ channelId, codeChannel: true }` in `onEvent` targets, or with `slackCodeChannelContinuationToken(channelId)`.
  
  Two changes also reach agents that don't enable code channels: a cancelled turn now clears the Slack thread status by default, and `SlackSessionTarget` is now a union, so code that reads `target.threadTs` must handle the `{ channelId, codeChannel: true }` variant. `SlackHandle` also gains a required `codeChannel` field, which affects code that builds a handle by hand.
- 2764e1e: Add `openCodeChannel(ctx, slack, message, { name })` to `eve/channels/slack`, which a tool calls to move the Slack conversation it was called from into a new Slack code channel and continue the work there with the conversation so far. Wrap it in your own tool with your own description and inputs, and pass your Slack channel. It finds the conversation from `ctx.channel`, so it works when message hooks return their own auth. To write your own variant, Slack receive targets accept `codeChannel`. Message hooks can open a code channel without the model through `ctx.openCodeChannel()`.
- cb14c32: Reject framework-owned adapter attachment references in HTTP messages and restrict Linq attachment downloads to bounded public HTTPS destinations. Thanks to HackerOne researcher ryota for reporting the attachment-reference boundary issue.
- 412b077: Tools can start or reach sessions on the agent's channels with `ctx.to(channel, target).send(message, options)`, the same call route handlers and schedules use, such as forking a conversation into a new Slack thread. Ordinary tools call it directly, and workflow tools call it in a `"use step"` helper. Pass `` idempotencyKey: `${ctx.session.id}:${ctx.callId}` `` so a retried call reaches the same session once. `ctx.to()` throws in a subagent, a root copy, or a remote agent call. Tools also get `ctx.channel`, the calling session's channel `kind`, `continuationToken`, and `metadata`, as hooks and dynamic resolvers read it.

## 0.84.1

### Patch Changes

- 41916a5: Dynamic models, dynamic subagent configs, and `ctx.agent(name, { model })` overrides now read context windows from the AI Gateway model catalog recorded at build time instead of downloading it at runtime; a model that catalog doesn't list fails until you return `modelContextWindowTokens` or rebuild. Builds no longer carry built-in limits for `anthropic/claude-opus-4.7`, `openai/gpt-5.4`, and `openai/gpt-5.4-mini`, so a static model needs the catalog, a cached copy, or `modelContextWindowTokens` to compile offline.
- b322096: A compaction that fails during a turn, for example on a provider 429 that outlasts its retries, now fails that turn with `MODEL_CALL_FAILED` and leaves the session waiting with its history uncompacted. Previously the error escaped the turn step, so eve replayed the step and then ended the session. Thanks @gshost1 for the report and reproduction in #5350.
- 4276727: Messages a route forwards with `ctx.to()` now carry the deployment and request that accepted them, so an idle session reached that way hands off to the new deployment like one reached with `from()`. Thanks @haydenbleasel for reporting this in #5408.
- bea10fd: Model calls that AI Gateway rejects with a 402 because it temporarily throttled the credit balance check now retry with backoff. They previously reported "AI Gateway credit balance exhausted", told users to add credits, and parked the session without retrying.
- 105bf60: `eve init apps/my-agent` now creates missing parent directories such as `apps/` instead of failing with `ENOENT` from `mkdtemp`. Thanks @otakusboy for reporting this in #5422.
- 5bb6d43: Nuxt apps that call the auto-imported `useEveAgent()` now hydrate in `nuxt dev`. The `eve/nuxt` module pre-bundles `eve/vue` with Vite, which previously served its CommonJS dependencies to the browser unbundled and failed with `does not provide an export named 'getContext'`.
- cb1db12: Sending a message from a web client served over plain HTTP on a host other than `localhost` no longer fails with `crypto.randomUUID is not a function`. Thanks @KingAmo for reporting this in #5415.
- 5458bc4: Reuse signed inbox routing information between client turns when the Workflow SDK and adapter support guarded resumes and `EVE_INBOX_HANDLE_SECRET` is configured. Refresh stale routing after a confirmed refusal without retrying uncertain deliveries.
- a5328b4: `sandbox.spawn({ stdin: true })` returns a process with a writable `stdin` stream; closing it sends EOF. The Vercel and Docker sandboxes support it, and just-bash and custom providers without stdin support reject the call.
- 66103be: `eve dev` on Windows no longer opens a console window for each Docker command, dev build process, or optional package install. Thanks @satish860 for reporting this in #5291.
- 040519a: The browser client no longer triggers a Content Security Policy `eval` violation on pages whose `script-src` omits `'unsafe-eval'`. eve's bundled Zod now skips its `Function("")` probe and always uses its interpreted parser. Your app's own Zod and `z.config()` are not affected. Thanks @wasimxyz for reporting this in #5365.

## 0.84.0

### Minor Changes

- 4a4951e: Tools and connections now share the `Approval` policy contract; `approvalKey` and `ApprovalContext.approvedTools` are removed. `once()` remembers the latest approval or denial per resolved tool for the session; custom policies must return its decision unchanged to reuse or record consent.
- 4a4951e: Session commands now return `Delivery` receipts with independent `stream()` and `result()` reads; the eve HTTP message route accepts `idempotencyKey` for retries within a session's recent-key window. Session creation returns `{ session, delivery }` when a message is supplied and `{ session }` otherwise; import shared contracts from `eve/sessions`.
- 4a4951e: Public APIs now use eve-owned contracts for history, decisions, channel integrations, and sandboxes; legacy aliases and internal helpers are no longer exported. `decide` takes `signal` instead of `abortSignal` and returns only `answers` and `usage`; update other imports using the [v27 upgrade guide](https://eve.dev/docs/concepts/upgrade-to-v27-events).
- 4a4951e: Define dynamic capabilities with `defineDynamic(ctx => value)` instead of lifecycle maps, and use ordinary functions and schemas instead of `defineDurableCallback` and `defineDurableSchema`. Cache external JSON observations with `ctx.memo(key, fn)`.
- 4a4951e: Extension distributions now record the eve version they were built with and a distribution generation instead of per-capability epochs. Extensions built with the old epoch-based manifest must be rebuilt with this release and republished; eve rejects old manifests with rebuild guidance before loading extension code.
- 4a4951e: Recalled memory is supplied to the model outside durable conversation history, and dynamic user instructions are added only when their content changes. Memory no longer supports compaction recall or `visibility`, and compaction fails if memory capture fails.
- 4a4951e: Sends, channels, and schedules now accept eve-owned `MessageContent`; images use file parts, and Chat SDK's `messageToUserContent` is renamed to `messageContentOf`. File parts sent through `ctx.agent().send()` must contain HTTP(S) URLs, not inline bytes or base64.
- 4a4951e: `SessionStore` replaces `EveAgentStore`, and clients and frontend bindings use `baseUrl` instead of `host`. Frontend bindings expose `view`, `messages`, and `agents` directly with native tool and interaction parts; use `followWhile(view)` instead of `followIdle`, and `activeTurn(view)` rather than busy status for Stop controls.
- 4a4951e: `followAgents: true` now observes child sessions recursively, including workflow-created children, with predicate selection, bounded traversal, and per-session positions and progress. `SessionStore.observe()` supports headless capture; child readers require source-positioned opening events to verify each hop through its parent.
- 69346ff: Remote agents no longer serve callers on eve 0.66 through 0.68 (remote agent protocol 1), and callers no longer accept remote agents on those releases. Calls in either direction now fail at start with `REMOTE_AGENT_PROTOCOL_MISMATCH`; upgrade both deployments to the same eve release. The `/eve/v1/task-input/:token` route is gone. It accepted unauthenticated answers that settled approvals and added turn input as the session's current user.
- 4a4951e: Replace `eve remote invoke` and its resumable JSON workflow with `eve remote connect --print <prompt>` for one-shot requests that print the final assistant text and exit. Interactive `eve remote connect` is unchanged; use `eve/client` for scripted multi-turn sessions and input responses.
- 8efe110: eve's default sandbox image is now tagged by its Dockerfile contents instead of the eve version, so upgrading eve reuses existing sandbox templates unless the image itself changed. Expect one template rebuild on the first upgrade to this release.
  
  The default sandbox image no longer includes pnpm or pip, which makes it smaller. Install them in your sandbox `prepare` callback when your agent needs them: run `npm install -g pnpm` for pnpm, and use a Python virtual environment for pip.
- 4a4951e: The eve HTTP channel now rejects unknown top-level fields on session creation, message, and control requests with HTTP 400 and a list of accepted fields. Correct unsupported options and misspellings instead of relying on them being ignored.
- 4a4951e: Channel delivery hooks now receive typed `ChannelDelivery` payloads and return replacements; use `channel.state` for state changes. `kindHint` is removed; use path-derived `channel:<name>` identities, `audience()` visibility classification, and the renamed CORS options described in the [v27 upgrade guide](https://eve.dev/docs/concepts/upgrade-to-v27-events).
- 4a4951e: Slack's `renderers.taskCard` now receives `TaskCard` instead of `TaskCardView`; use `callState` and `callLabel` from `eve/events` for call rendering. Teams channel state replaces `pendingAuthActivityId` with `pendingAuthActivityIds`.
- 4a4951e: Evals now use v27 facts and interaction projections, with call matchers such as `turn.waitForToolCall()` and renamed helpers such as `calledAgent()` and `awaitingInput()`. The `remoteUrl` field and matcher are removed; use the [v27 upgrade guide](https://eve.dev/docs/concepts/upgrade-to-v27-events) to migrate legacy assertions.
- 4a4951e: Hooks and channel handlers now receive v27 facts with coordinates in `event.scope` and session state in `ctx.view`. Update channel handlers to `(event, ctx)` with `ctx.channel`, and migrate instrumentation providers to `InstrumentationEvent<K>` and the new lifecycle names.
- 4a4951e: Approvals, questions, sign-ins, and budget prompts now share the `Interaction` model, with answers shaped as `{ interactionId, optionId?, text? }` and approval choices `approve` / `deny`. Turns pause only for human input, and cancelling an agent task retires it.
- 4a4951e: Remote agents now use protocol 3 and can still relay approvals, questions, and sign-ins from protocol-2 children. Upgrade callers before their remote agents, or both together: protocol-3 children cannot relay human-input requests to older callers.
- 4a4951e: Session streams now use v27 facts, line-based cursors, and immutable `SessionView` snapshots queried through `eve/events`. Checkpoints require version 18; keep older sessions on their original deployments and follow the [v27 upgrade guide](https://eve.dev/docs/concepts/upgrade-to-v27-events) before updating event consumers or restoring persisted history.

### Patch Changes

- 4a4951e: Deliver concurrent messages to the same `ctx.agent()` session in send order, preventing out-of-order delivery from leaving calls waiting indefinitely for a reply.
- 4a4951e: Parent session streams now record accepted child deliveries as `child.sent`; use `agentCallActivity(state, callId)` from `eve/client` to inspect per-call child activity, including shared turns.
- 4a4951e: An unhandled hook error now fails the running turn instead of only being logged. Cancellation requested with `ctx.cancel()` takes effect only if the handler returns successfully.
- caa9172: The bundled `eve dev` self-modification subagent is now offered only to the local developer: sessions authenticated by `localDev()` or by the linked project's Vercel development token. Chat users and principals from authored authenticators, including HTTP Basic operators, no longer get the editor and must edit files directly; there is no local authorization override, and callers forwarded by a same-machine tunnel can still get the editor if the channel uses `localDev()`.
- 4a4951e: Remote child sessions no longer fail solely because the parent has already consumed their result or stopped waiting for it, such as after a lost acknowledgement.
- 4a4951e: Remote session stream proxies now reject unexpected content types and prevent upstream responses from being served as executable content. Error responses with unexpected content types are replaced with generic JSON while preserving the error status.
- e7453f1: Session callbacks now reach only public addresses. The eve channel rejects callback URLs with a non-HTTP scheme or a loopback host, and callback delivery refuses to connect when a callback hostname resolves to a loopback, private, link-local, or reserved address. Loopback callbacks still work on local development servers (`eve dev` and `vercel dev`).
- 4a4951e: Built-in channels keep sign-in links and codes out of shared messages; when private delivery is unavailable, they show a credential-free status instead.
- 4a4951e: Interrupted durable steps recover from recorded outcomes without automatically replaying observed tool calls. Exhausted step retries fail the turn without closing the session, but external effects with unrecorded outcomes still require application-level idempotency.
- 4a4951e: v27 deployments can read v26 session history through the v27 client and stream APIs. Convert previously saved legacy events with `convertLegacyEvents` from `eve/internal/legacy-events`, a temporary migration aid.
- 4a4951e: `eve dev` now validates session event lines before writing them and rejects lines larger than 8 MiB. Set `EVE_CHECK_SESSION_EVENTS=0` to disable validation or `=1` to enable it outside development.

## 0.83.3

### Patch Changes

- 3e96a14: An optimistic message no longer stays in the `submitted` state when its turn is cancelled or fails before the agent reads it. `EveAgentStore` now marks that message `failed`, so it keeps its own text, and later messages reconcile against their own submissions. A steered message the cancelled turn never read now also lets its `send()` settle. Thanks @brettcrane for reporting this in #3102.
- 8077f2d: With `otel({ traceChannelRequests: true })`, the `agent.channel.request` span now ends when the response body finishes, fails, or is cancelled, not when the route handler returns. Session stream requests no longer log `You can only call end() on a span once.` for `workflow.stream.read.connect`, and request spans now cover the full streaming time. Thanks @ahcarpenter for reporting this and proposing the fix in #4256.
- 54adf15: `chatSdkChannel` now reports failed final reply delivery with an error-id notice and a note to the model, avoids reposting streamed replies, and skips unchanged final edits after state restoration. Thanks @diegojohnsonl for reporting this in #4801.
- 4280d51: A hook that cancels the turn at `compaction.completed` no longer drops the compaction's summary call from the session's usage. `session.waiting` and session limits now count it.
- 181caed: Compaction no longer re-runs on every step when the current user message is most of the context window. After a compaction, eve keeps at most 20,000 tokens of the latest conversation word for word next to the summary, with tool results shortened to 2,000 characters; a current message larger than that keeps its start and end, and the cut-out middle is summarized. A compaction that cannot bring the history under the threshold now fails the session, without retrying the step, with an error that says to start a new session or send a smaller message.
- cea4eb0: Declare `next` as an optional peer dependency, so `eve/next` types resolve the app's own `next` in pnpm workspaces that install more than one `next` version. Thanks @laugharn for reporting this in #5341.
- 80db4b3: A session started before eve 0.57 now imports on its next message instead of failing with `IncompatibleStateLayoutError` for `eve.mode`. The import drops the framework context keys that those builds saved and the current build no longer defines. Thanks @sunlanchang for reporting this in #5213.
- 200d2d8: `localDev()` now refuses requests that a browser sends for another website: a non-loopback request host or `Origin`. A web page open in the developer's browser can no longer start sessions or run the agent's tools on an `eve dev` server, including through DNS rebinding. Frontends served from any loopback host and port still authenticate.
- 243a4a4: `localDev()` now refuses callers on other machines. Before, an `eve dev` server started with `--host 0.0.0.0` gave every LAN caller the `local-dev` principal, so they could run the agent and its local editing tools, which write to the project's `agent/` source. Callers on the same machine are unchanged, including the developer's own clients when `--host` names a LAN address.
- da515dc: OpenAPI `operations.allow` and `operations.block` now match an operation's `operationId` as written in the spec, as well as its generated tool name. Before, an `operationId` with characters such as `.` or `/` never matched, because eve compared the filter only against the sanitized tool name, so a blocked operation stayed callable.
- 9a55d23: OpenAPI connection tools no longer reject valid deeply nested input, such as a Notion page title. eve now keeps the spec's referenced schemas under `$defs` instead of copying them inline up to a depth limit, so validation applies at every depth and shared schemas no longer grow exponentially. Thanks @lildesert for reporting this with a minimal reproduction in #3267.
- b8b36a8: Preserve the original session output stream’s public encryption metadata during deployment handoffs, avoiding repeated run metadata and encryption-key lookups before later turns.
- 7cf27bb: Text a root session's model writes before `eve__task_wait` in the same step now posts as a reply. Before, Slack showed it only as the thread status, and Telegram, Teams, and other channels dropped it.
- f3e3140: Fixed a denial-of-service issue in `webFetch` with `format: "text"`: HTML text extraction now runs in linear time, so malformed pages, such as ones with unclosed `<script>` tags or stray `<` characters, can no longer block the event loop. Content after an unclosed `<script>`, `<style>`, `<noscript>`, or `<!--` is now dropped, as browsers do. Thanks @not2face for the report.
- de1b9aa: Workspace packages bundled from TypeScript source can now import their own files with `?raw` and other relative asset imports. Before, `eve build` failed with "resolves outside package root" when an agent imported such a package. `?raw` now also works for `.json` files and files without an extension, such as a `Dockerfile`.

## 0.83.2

### Patch Changes

- 8329939: A parent agent's message to a subagent no longer answers the subagent's pending tool approval or session-limit prompt. Before, a follow-up such as `approve` or `continue` settled the prompt as if the person had answered it. Now only a person's structured answer settles it: the parent's message is delivered as an ordinary message, so a pending approval resolves as `ignored` and a session-limit prompt keeps waiting for the person. Thanks @devon-seitz for reporting this in #5075.
- 084b2bf: When compaction runs partway through a turn, notices the framework sends again, such as the deferred tool catalog notice, now go before the turn's input instead of after the latest tool result, where the model read them as the newest message.
  
  Thanks @hrayn3 for reporting this in #5198.
- c37d279: The connection sign-in page now says "Authorization not completed" instead of "Authorization complete" when the provider redirects back with an OAuth error, such as the person declining consent. Thanks @dretanacr for reporting this in #5105.
- 4853062: Connection tool calls now fail after 5 minutes without an answer, instead of holding the turn until it is cancelled. eve cancels the request and returns a tool error the agent can report, so a tool that takes longer than 5 minutes now fails. Thanks @dretanacr for reporting this in #4977.
- 697741e: Record the input the model sent to an agent tool in eval facts, so a subagent or remote agent call in `turn.toolCalls` no longer shows `input: {}` and `t.calledTool(name, { input })` can match it. Thanks @dretanacr for reporting this in #5063.
- 6447c36: Evals keep an input request pending after a `respond()` that answers only some of the open requests. `session.pendingInputRequests` still lists the unanswered ones, and `parked()` holds (and `succeeded()` fails) while the run waits on them. Thanks @elrumordelaluz for reporting this in #5157.
- 3b9ceef: An expired session is no longer reported as failed when writing its final `session.completed` event fails. Before, channels such as Slack posted a `session.failed` error after they had already handled `session.completed`. Thanks @bisak for reporting this in #5261.
- 3d7eb49: A session stream request that does not report the durable tail no longer looks it up. Default opens and client reconnects now check that the session exists with one run lookup, instead of a tail lookup that on the local world opens every chunk file. Unknown and expired sessions still answer 404 and 410 before the stream starts. Thanks @KingAmo for reporting this in #5016.
- 7d653ef: MCP connections now fall back to the highest mutually supported legacy protocol version when `server/discover` returns `-32022`. Thanks @zico-io for reporting this in #4406, and @bluepegasus123 for proposing the fallback.
- 9b24d70: PDFs that store their pages in compressed object streams, as phone scans and `pdf-lib` output usually do, now get a per-page token estimate instead of one based on file size. A multi-megabyte scan no longer requests compaction on the first step of a session. Thanks @DLME2024 for reporting this and suggesting the fix in #5090.
- 1a735c6: `git({ github })` and the deprecated `code({ github })` register their authenticated `gh` tool at session start again, as do dynamic tools built with `defineGhTool` from `eve/extensions/git/sandbox`. Thanks @seahiLin for reporting this in #4986.
- 653a257: Slack apps that set `onInputResponse` or `approvalChannel` no longer let a message typed in the thread answer an open question. Before, the typed message answered it without running `onInputResponse`, and the answer was the whole `<slack_message>` envelope. The message now reaches the agent as a new message instead.
- e14685b: On Vercel Sandbox, aborting a `sandbox.run()` or `sandbox.spawn()` command after it starts now kills it, and `run()` rejects instead of waiting, as the `abortSignal` option documents. Before, the command kept running until it exited by itself, including after a turn was cancelled. Thanks @voidhrithik for reporting this in #5301.
- 64b5d06: Workflow and step modules can now use `?raw` and other relative asset imports. Before, `eve build` failed with `UNLOADABLE_DEPENDENCY` when a module reachable from a workflow imported a file this way, even though the same import worked in a tool. Thanks @gmstevenson for reporting this in #5269.

## 0.83.1

### Patch Changes

- 25c9fff: Dynamic tools now accept an `endsTurn` function, as static tools do. eve replays it from a durable descriptor like `execute`, so a tool returned by a `defineDynamic` resolver can decide from its output whether the call ends the turn.
- eda6122: Eval artifacts now record client timing for each captured session: when each request was sent and accepted (including time spent retrying `session_not_ready`) and when each event arrived. `eve eval --keep-state` keeps the local eval server's state, including its Workflow data, after the run.
- 77f4473: `eve eval --repeat <n>` and the `repeat` option in `evals.config.ts` run every eval `n` times to measure repeatability. Each attempt is reported as its own result with a 1-based `attempt`, with its own artifact files, Braintrust row, JUnit test case, and Datadog run iteration, and the console summary shows a per-eval pass rate such as `3/5 passed`.
- 6f551a7: Model calls no longer resume the session sandbox just to render attachment labels. Images and PDFs that eve staged or already read for the session are served from a bounded in-memory cache, so the sandbox is resumed only when eve needs bytes it doesn't already hold.
- d77462d: Non-module files under `agent/lib/`, such as a JSON file imported by a helper, no longer fail discovery. eve ignores them like it does in `tools/`, `channels/`, and `hooks/`, and the bundler resolves them when imported.
- 3fbef89: Sandbox work no longer delays the model call. Prewarmed sessions start the sandbox in the background, turns resume a sandbox the session already uses as they begin, and dynamic skill files are written in the background; a tool that uses the sandbox waits only for what remains. A first message sent to a prewarmed session no longer waits for prewarming, and its `defineSandbox()` selector runs with the auth of the request that created the session.
- 0a9f857: Add correlated OpenTelemetry events for session handover forwarding and inbox unblocking. Receiver observations include a replay-stable Workflow timestamp and are exported by the next existing turn step without adding tracing-only Workflow steps.

## 0.83.0

### Minor Changes

- 12a1e90: `DefaultSandbox` now selects its provider once, when eve prepares the sandbox, and records the choice in the build: Vercel Sandbox on Vercel, then Docker when a daemon is reachable, then just-bash only in `eve dev` and `eve eval`. The runtime uses the recorded provider instead of probing the host again, so a build and its server can no longer select different providers. A production `eve build` with neither Vercel nor Docker no longer falls back to just-bash: the build succeeds, and opening the sandbox fails with an error that asks you to start Docker and rebuild, deploy to Vercel, or select a provider explicitly.
  
  `DefaultSandbox.environment().open()` now accepts `networkPolicy`, and its sessions expose `setNetworkPolicy()`. eve forwards the policy to the selected provider. Docker rejects any policy other than `"allow-all"` or `"deny-all"` when it opens the sandbox, instead of starting the container with open network access, and just-bash rejects any policy other than `"allow-all"`.
  
  Sessions now record their sandbox under the provider name `"default"` instead of `vercel`, `docker`, or `just-bash`. Sessions saved by an earlier eve under the provider that `DefaultSandbox` selected resume the same sandbox. When a session's recorded state belongs to another provider or state protocol, for example after you change providers, eve now starts a fresh sandbox instead of failing; the old sandbox is not deleted. This upgrade is one-way: if you roll back to an earlier eve release, sessions created on this release fail to open their sandbox, because earlier releases reject state recorded under `"default"`.
  
  `VercelSandbox.environment()` no longer captures a snapshot when the environment has no `prepare` callback, no managed workspace or skill files, and no `source`. Session sandboxes start from the image and install the base runtime themselves, as `DefaultSandbox` already did on Vercel. Such sessions now apply a `networkPolicy` set on the environment after base setup; before, only a policy passed to `open()` applied, so `VercelSandbox.environment({ networkPolicy })` and `DefaultSandbox.environment({ vercel: { networkPolicy } })` could leave a session with open network access.
- 62112b5: The just-bash sandbox provider now runs on the public `defineSandboxProvider()` API, and `customCommands` and `filesystem` use eve-owned types from `eve/sandbox/just-bash`, such as `JustBashCommand` and `JustBashFilesystem`, that still accept just-bash's `defineCommand()` results and filesystems. Local just-bash templates rebuild once after upgrading, since their keys no longer include custom commands or the filesystem; reading a directory now rejects instead of returning `null`, and a command ending in a `# comment` runs in any working directory.
- 8b68a92: Remove the microsandbox sandbox provider. The `eve/sandbox/microsandbox` export and the `microsandbox` option on `DefaultSandbox.environment()` are gone, and `DefaultSandbox` now selects Vercel Sandbox on Vercel, then Docker when a daemon is reachable, then just-bash. To migrate, switch `MicrosandboxSandbox.image()` and `MicrosandboxSandbox.dockerfile()` to `DockerSandbox.image()` and `DockerSandbox.dockerfile()` from `eve/sandbox/docker`, and remove the `microsandbox` dependency. A session that recorded a microsandbox sandbox starts a fresh sandbox from its current provider on its next `ctx.getSandbox()`.
  
  eve no longer cleans up what microsandbox left on your machine. Before you uninstall `microsandbox`, use its tooling to remove sandboxes and snapshots whose names start with `eve-sbx-`. Then delete `.eve/sandbox-cache/microsandbox` in each app. If you used `MicrosandboxSandbox.dockerfile()`, also run `docker rm -f eve-sandbox-registry` to remove the local image registry it started, and remove the local images tagged `127.0.0.1:51921/eve/…`.
  
  Deployed self-modification (`eve/self-modification/remote`) now requires deploying on Vercel. Builds still succeed on any host, but in a deployment outside Vercel the deployed subagent fails with an error that names this requirement when it opens its sandbox.
- 5b27aa8: **Breaking for custom sandbox providers.** `defineSandboxProvider()` now takes a byte-level `SandboxConnection` (`spawn`, `readFile`, `writeFiles`, `removePath`, `stop`, optional `close` and `extensions`), and eve derives the full sandbox session from it. Built-in providers are unchanged. See the [custom sandbox providers guide](https://eve.dev/docs/sandbox/custom-providers). To migrate a provider:
  
  - Return `{ connection, state }` from `start()` and a connection from `resume()`. `onSandboxStop()` and `onRuntimeShutdown()` become `connection.stop()`, and `onSandboxDelete()` folds into `onSessionEnd()` with `reason: "deleted"`.
  - Replace `ctx.resources` and `ctx.sourceRevision` with `ctx.templateKey()` and `ctx.populate()`, and remove your own `prepare` option, which eve now runs. `environment()` receives `{}` instead of `undefined` when no options are passed. Set `toolSessions: true` to support keyed `invokeTool` calls.
  - Rename `SandboxPreparedArtifact` to `SandboxJson`, `SandboxProviderSessionContext` to `SandboxSessionContext`, and `SandboxProviderPrepareContext` to `SandboxPrepareContext`. `SandboxProviderHandle` and the `SandboxProviderResource*` and `SandboxProviderTargetFile` types are removed, as is `ctx.host`.
  
  `eve/sandbox/provider` also exports `SandboxSessionGoneError`, `SandboxTemplateNotProvisionedError`, and `SANDBOX_AGENT_ENV`. In `eve/sandbox`, `SandboxSession` gains a required `writeFiles()`, so hand-built sessions such as test doubles need one, and `SandboxNetworkPolicy` is now an eve-owned type rather than the Vercel Sandbox SDK's `NetworkPolicy`.
- 3f698dd: Sandbox providers now key each sandbox by its session: `start()` must return the existing sandbox for `ctx.session.id` when one exists, and the required `onSessionEnd(ctx, state | null, { reason })` takes no artifact and must delete by key when `state` is `null`. Session end now removes a sandbox even when the session never recorded it, such as one a subagent sharing the sandbox opened first. Built-in providers keep a session's sandbox across rebuilds and open-option changes.
- 950409f: `VercelSandbox` now runs on the public `defineSandboxProvider()` API, keeping existing sandbox names, session state, and snapshots. Breaking: a relative `workingDirectory` now resolves from `/workspace`, and `eve/sandbox/vercel` no longer re-exports `Drive`, so import it from `@vercel/sandbox` instead.

### Patch Changes

- bd050f8: Clearer sandbox error messages. Sandbox errors now say what went wrong and how to fix it, for example when the build and the runtime select different providers, a prepared template is missing, a session's sandbox came from another provider, or the sandbox file does not export its environment.
- 95571f1: Fix discovery of extension mounts written as `export { default } from "<pkg>"` inside a packaged extension, which `eve extension build` compiles to `import x from "<pkg>"; export { x as default };`.
- 7066b20: `eve dev` memory no longer grows with every save. Each rebuild now compiles and bundles your agent in a short-lived child process, and each new version of your code is served by a fresh worker, so old copies of authored modules no longer stay loaded. Modules imported by relative path now keep their package's `sideEffects` setting, so identical source bundles the same way on every save; in `"type": "module"` apps, default imports of older CommonJS packages that set `__esModule` now follow Node's rules. Thanks @callicles for reporting this in #5203.
- dff87bc: `eve dev` now rebuilds once per edit to a source-backed workspace extension. Before, the temporary `.eve-extension-build-*` files from the extension build started a second, unnecessary rebuild.
- 2b07d0a: The Discord channel can now answer DMs, mentions, and thread replies. `discordChannel({ gateway: {} })` accepts messages forwarded from the Discord Gateway, and `experimental_runDiscordGatewayRelay` from the new `eve/channels/discord/gateway` entry point holds that connection, for example in a Vercel Daemon. In text channels, a mention starts a thread that holds the conversation, and a reply to any bot message continues the session that posted it; set `gateway.startThread: false` to answer in the channel, or return `conversation` or `startThread` from `gateway.onMessage` to decide per message. `defaultDiscordMessageAuth` gives a message's author the same principal `defaultDiscordAuth` gives them for commands and button presses.
- 87962a0: `eve add channel/discord` now first asks whether people reach the agent through DMs, mentions, and threads, or a slash command. The first scaffolds the Discord Gateway relay in `daemon/`, registers it as a Vercel Daemon in `vercel.json`, enables `gateway` on the channel, turns on the bot's Message Content intent when Discord allows it, and skips registering `/ask`; the second keeps today's slash command setup and is what `--yes` picks. Non-interactive runs answer `discord-messages` with `"gateway"` or `"commands"`.
- acc76d5: The Discord channel now shows connection sign-ins. In a DM it posts the sign-in link and any confirmation code; in a server it posts a **Sign in** button that shows the link only to the person who has to sign in, in an ephemeral message. The message updates once the sign-in completes or is cancelled.
- 4db529f: `DockerSandbox` now runs on the public `defineSandboxProvider()` contract. Container names, recorded session state, and template image references stay the same, so running sessions and prepared images from earlier builds keep working. A few behaviors change: `sandbox.delete()` removes the session's container by its session-derived name, honors the caller's `abortSignal`, and succeeds when the container is already gone; eve normalizes relative paths such as `logs/../out.txt` to `/workspace/out.txt` before they reach the container; and a Docker environment's `prepare` callback is typed with `DockerSandboxSession`.
- 5cf30b6: A dynamic model resolver's `step.started` event now carries the index of the step it selects a model for. From the second step of a turn on, it used to carry the previous step's index, so per-step work keyed on `stepIndex` was attributed to the wrong step.
- 3c25e62: A dynamic skill that stops returning `files` but is still returned now keeps the files already written to the sandbox, so files the sandbox provides another way, such as from its snapshot, stay in place. If you dropped `files` to take files away from some callers, stop returning the skill for them instead: a skill the resolver stops returning still has its files removed. On Vercel Sandbox, eve now writes a dynamic skill's files in one batch, with one path lookup and one upload instead of two round trips per file.
- 1bbe939: `eve eval` artifacts now record each eval's `startedAt` and `completedAt` in `summary.json`, `results.jsonl`, and the per-eval detail file.
- 448804d: An eval's `derived.usage` now takes each session's latest usage by time. An eval that captured a session again with an earlier snapshot reported that snapshot's lower total. Its `costUsd` is now absent when a counted session reported no cost, instead of summing only the sessions that did.
- 94784e1: Validate idle session state inside the workflow before starting a deployment handoff, avoiding unnecessary successor starts when durable work is still pending. Preserve inbox ownership and the original session stream throughout the move.
- 580417f: Fix repeated horizontal rules and question text accumulating in terminal scrollback during human-in-the-loop prompts. Question and approval drawers now fit small terminals, keeping the focused choice or text editor visible.
- b848a51: Avoid an extra setup command when creating a Vercel sandbox from a prepared snapshot of the standard eve image without Drive mounts. eve now checks the base runtime again after authored preparation, so a `prepare` callback that breaks it fails the build; existing sandboxes, resumes, custom images or sources, Drive mounts, and sandboxes without a prepared snapshot keep their setup checks. Vercel templates rebuild once so every snapshot has passed the new check.
- 39a8b4c: A session whose sandbox is gone (for example after a removed Docker container, a deleted Vercel Sandbox, or a deleted just-bash session directory) now starts a fresh sandbox on its next `ctx.getSandbox()`. Previously every sandbox call in that session failed with the same resume error until the session ended. Thanks @bradhallett for reporting this in #5113 and @moinulmoin for the just-bash case in #4440.
- bb4afff: New sessions start their first model step sooner, and later turns no longer wait for their cancellation hooks to register before their first step. Thanks @Lukavyi for reporting the startup latency in #876.
- 798a91e: The Linq channel now rejects inbound webhooks with a 401 whenever its webhook verifier returns any falsy value, including the `null` that `vercelOidc()` returns for a missing or invalid token. Previously only `false` rejected a request, so Vercel Connect setups without a `signingSecret` accepted unsigned webhooks.
- aaae448: Self-hosted `eve start` servers now reject requests to `/.well-known/workflow/v1/flow` that did not come from the server's own workflow queue, so a client can no longer forge a workflow delivery with a chosen run context or principal. Startup always recovers pending and running local workflow runs through the authenticated queue, ignoring `WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS`; queue deliveries must stay on the process that enqueued them.
- 9d1998f: Export `agentWithModel` for `agent/tools/agent.ts` to opt into a root-copy tool whose model-facing input selects the AI Gateway model for each task.
- cbc87ae: OpenAPI connection tool calls now follow redirects only within the base URL's origin. A redirect to another origin is returned as the tool result, with its target in `location`, instead of followed, so credentials in custom headers, such as an `apiKey` security scheme's header, no longer reach the redirect target. A same-origin redirect loop now fails after 10 hops with an explicit error.
- 7a908f5: Compaction summaries now run on the AI SDK model instance set as `compaction.model`. Before, a direct model instance there was ignored and summaries ran on the agent's top-level `model`.
- 84daf59: Compiles now prune `node_modules/.cache/eve/authored-modules` in the background, deleting cached bundles that no running eve process can still import, so the directory no longer grows without bound locally or in persisted Vercel build caches. Thanks @ryantbrown for reporting this in #847 and @kevludwig for reporting the Vercel build-cache impact.
- 9bd75df: `server-only` and `client-only` imports now load as empty modules in every eve bundle, so tools, channels, workflow steps, and shared workspace packages that import them build and boot without `--conditions=react-server` or a direct dependency. Thanks @jakeleventhal for the original implementation in #3752.
- b9f984c: Update the bundled Workflow runtime to reduce redundant history reads during concurrent hook registration and avoid unnecessary input/output reads when resuming hooks. Include replay-ordering fixes and the local-world fix for deliveries that race a session handoff.
- f5b36b3: Repair orphaned local tool calls in saved history before the next model request with an explicit unknown-outcome error. The repair never reruns tools or moves recorded results, and leaves provider-executed calls, approval requests and duplicate call IDs alone.
- 1fe0d91: Dynamic skills with supporting files are written into a sandbox that eve recreates after the old one was gone, at the start of the next turn. Before, the recreated sandbox got the same identity as the old one, so its skills were missing their files until the skill changed.
- b3ede07: The Linq and Photon channels' default webhook verification now only accepts Vercel OIDC tokens from the same project and environment.
- 00aa593: eve now runs every sandbox provider, including `DefaultSandbox`, directly on the public `defineSandboxProvider()` contract, and calls `connection.close()` when the step that opened a connection ends, so the next step resumes through a new connection. Server shutdown stops only connections eve still holds, so a custom provider that defines `close()` and runs remote compute should bound idle compute itself, for example with an idle timeout.
- c3bbae4: Relative symlinks in an agent's `sandbox/workspace/` files, in skill packages, and in sandbox templates now stay relative in build output and in each sandbox session. Before, eve rewrote them as absolute host paths: `just-bash` sessions rejected them with `EACCES ... resolves outside sandbox`, and they did not resolve inside Docker, microsandbox, or remote sandboxes.
- 00aa593: Custom sandbox providers can declare `workspaceRoot` on a connection, and eve resolves relative paths, the default working directory, `resolvePath(".")`, and build-time workspace seeding from it; built-in providers keep `/workspace`. The `read_file`, `write_file`, `glob`, and `grep` tools now accept paths relative to the workspace root, and the workspace and skills prompt sections no longer name `/workspace`.
- db18149: `eve start` and the `withEve` production server for Next.js now fail fast with a clear "port is already in use" error when another process holds the port, instead of reporting a server they did not start and leaving the built server running in the background. Thanks @KingAmo for reporting this in #4938.
- 9d804f2: A sandbox that was stopped and then ended no longer stays registered for server shutdown, so long-running eve servers stop accumulating ended sessions and shutdown no longer stops their connections again.
- f1656a5: Tools can now hand the model a file by URL. `toolOutputPart.fileUrl(url, { mediaType })` from `eve/tools` returns a `{ type: "file", data: { type: "url", url } }` content part from `toModelOutput`, so a large file such as a presigned PDF link reaches the model without being base64-encoded, staged into the sandbox, or stored in session history. Only `https:` URLs are accepted, and the URL must stay readable for the rest of the session because every later model call sends it again.
- ea3a387: Calling `prewarm()` on an existing session can now prepare an idle owner on the Vercel deployment accepting the request before the next message. Apps can trigger it when typing starts; it preserves the session, history, stream, and expiry, and does not block Send or run the model.
  
  Preparation uses the existing `POST /eve/v1/session/:sessionId` endpoint with no body or `{}`. Requests with messages or input responses keep their existing behavior.
- 07dbdef: Each start or resume of a `workflow` tool program may now run up to 30 seconds of JavaScript and take up to 5 minutes in total, and time spent waiting for child agents counts toward neither limit.
- dd0aac6: A `"use step"` helper in a workflow tool can now call `ctx.getSandbox()` to open the sandbox of the session that called the tool, on any sandbox provider, so a task can prepare files the session's later tool calls read. When the session had not recorded its sandbox when it called the tool, the step opens it with the owning session's sandbox definition; the step never owns the sandbox, and the session removes it when the session ends.

## 0.82.0

### Minor Changes

- c543585: Breaking: replace `limits.maxInputTokensPerSession`, `limits.maxOutputTokensPerSession` and `limits.maxTokenCostUsdPerSession` with one `limits.sessionUsage` function. It receives the session's `total` usage and its `window` since the last approved continuation, and returns `true` when the limit is reached; Continue starts a new window. The default is 40M new input tokens (input minus cache reads) per window. Subagents now check their own window with their own `sessionUsage` or the root agent's instead of receiving a share of the parent's remaining quota. Sessions that can't ask now fail with `SESSION_USAGE_LIMIT_REACHED`, replacing `SESSION_TOKEN_LIMIT_REACHED` and `SESSION_TOKEN_COST_LIMIT_REACHED`.

### Patch Changes

- baf3030: Attach the agent trace session ID to auto-instrumented child spans on Vercel so Agent Runs can include network and other third-party spans in a session trace.
- 91b3183: The session input-token limit now counts only new input (uncached input plus cache writes). Cache reads no longer count toward the limit, the grant after Continue, or the quota shared with subagents, so long cache-heavy sessions stop hitting continuation prompts for replaying their own history. Usage telemetry still reports raw input and cache totals. Providers that report no cache details count exactly as before.
- 8aba0f6: Allow authored workflow tools to select an AI Gateway model when they open a local session with `ctx.agent()`. The child keeps the target agent's other configuration, and the selected model applies for the session's lifetime.
- 0aea7fc: `eve eval` now runs while an `eve dev` session for the same agent is open, instead of failing with "A dev server is already running for this eve agent." The eval server keeps its runtime generations, local Workflow data, and server record in a per-run directory under `.eve/eval-servers/`, so it never swaps or prunes the dev session's state.
- a9f5065: Channel and session sends and responses now accept `idempotencyKey` to ignore retries across replay and owner handoffs. Photon supplies message IDs automatically; deduplication requires a shared Workflow World and only covers keys in the session's recent-key window.
- 6752c95: Fix a workflow tool task running twice when the session was interrupted while publishing `task.started`, for example during a slow `task.started` hook. The session now records each task's run before it publishes the event, so a retry only publishes `task.started` again and never starts a second run.
- 964a41f: `limits.sessionTimeoutMs` is now an idle timeout: the window restarts each time a turn settles, so a session in active use no longer ends 30 days after it was created. Idle sessions still complete when the window elapses, and the next channel message at their address starts a fresh session as before.
- dd8c231: Linq and Photon iMessage channels now tell the model when a message is a reply, and include the text of the message it quotes.
- cf824a8: The Photon and Linq channels can now pass tapbacks to the agent with a new `onTapback` hook, which can also answer the approval or question posted in the message the tapback is on, for example approving with a like. `channel.tapbackTool()` gives the model a tool that reacts to the latest message with a standard tapback or any emoji. Tapbacks stay ignored unless you opt in.
- 743b498: `eve start --no-schedules` and `EVE_SCHEDULES_DISABLED=1` start a server that does not fire authored cron schedules, so only one process runs them when you scale out.
- b34844b: Channel `send()`, channel message hooks, and a new `create()` on channel addresses accept `history` to add prior user and assistant messages, such as a stored transcript, as real turns. `create()` starts a session that waits for its first message and reports with `created` whether it did. A new `history.imported` stream event publishes added messages; the default client reducer renders them, and `transcriptReducer()` includes them. Slack `threadContext` now adds earlier replies as history when a message starts the thread's session; later messages keep the existing transcript.
- e40d7d7: `eve build` and `eve dev` now evaluate a module shared by several tools, channels, or other authored files once per compile instead of once per importing file. Compile memory now grows with the code an agent actually has, not with the number of files that import it, so agents with many tools over a shared SDK or workspace package no longer run out of memory on smaller build machines. Authored modules transpiled to CommonJS with an `__esModule` marker, such as a `tools/*.cjs` file with `exports.default = …`, now also compile and run correctly instead of resolving to the whole `exports` object. On Windows, CommonJS authored modules can now `require()` eve and other external packages.
- 62d3227: Skip the final Slack reply when the message that started the turn was deleted, instead of letting Slack post it as a top-level channel message.
- ee5e8e9: Self-hosted `eve build` output now carries a build identity derived from its contents. eve exposes it to Workflow Worlds as `WORKFLOW_DEPLOYMENT_ID` unless that variable is already set, and records it in `eve build --profile` reports.
- 7b8a520: Fix unnecessary `eve dev` runtime-generation changes when Nitro installs newer Rolldown versions. No-op rebuilds and environment-only reloads now keep the active runtime snapshot unchanged instead of treating bundler debug comments as runtime changes.

## 0.81.1

### Patch Changes

- e4e0cd1: Fix activation trace-content markers to respect the resolved session policy, provider capture settings, and live audience ceiling. Metadata-only sessions now report withheld content accurately without removing content allowed by an explicit trace policy.
- 54d63fd: A session keeps accepting messages during a deployment or compaction handoff, so the first message after a handoff reaches the model sooner and messages sent mid-handoff no longer retry or return `409 session_not_ready`; messages already waiting when a compaction finishes now run before the session moves. Sessions started on an earlier eve release still move to this release: their first move uses the previous handoff, and every move after it uses the new one. On Workflow worlds without hook force-claim support, sessions no longer move between runs, so their run history keeps growing for as long as the session lives.
- fc4dbd0: Cancelling a turn while the model is responding no longer marks its `agent.step` span as an error, so user-initiated stops stop showing up as failures in error tracking.
- 299db19: Connections now accept the documented `auth.displayName` field instead of failing validation with `Unknown key "displayName"`.
- 09b423a: `agent.step` spans for AI Gateway model calls now record the Gateway's session affinity report: the session ID, where that ID came from, the affinity outcome, and the pinned and displaced providers. Use these attributes to match a step to its session in the AI Gateway logs Sessions view.
- f9ea546: The eve channel's `onMessage` can now read the request's `clientContext` as `ctx.eve.clientContext` and return its own `clientContext` to replace it for that turn, so the model sees server-checked context without it being kept in session history.
- 4d9fc9f: iMessage voice notes now reach Photon agents. Photon's webhook leaves out a voice note's attachment id, so eve refetches the message by id to download it. Across Chat SDK channels, an attachment the platform gives no way to download now reaches the agent as a short note instead of being dropped, so an attachment-only message still gets a reply.
- 02bb7c4: `ctx.thread.postEphemeral()` on a fresh top-level Slack message now posts to the channel instead of an empty thread, where Slack hid it. Replies inside an existing thread stay threaded.

## 0.81.0

### Minor Changes

- e3d1497: Add `github.attribution(ctx)` to `eve/extensions/git` and the deprecated `code({ github })` config. When it returns a `{ name, email }` co-author, the `gh` tool ends every `gh-signed-commit` message and `gh pr create` body with that person's `Co-authored-by` trailer.

### Patch Changes

- 5c53f1f: An approval answer that is neither Approve nor Cancel now gets feedback instead of being dropped, and a repeated answer to an approval that was already decided is discarded before the requester check, so it no longer warns whoever's delivery carried it.
- 4bc7106: Stop reading the parent session's event stream once the remote subagent stream route finds the child's `agent.started` binding. Opening a remote subagent stream no longer replays the rest of a long parent session on every request and retry.
- 932a561: MCP connections close their remote session when the step that opened it ends, instead of leaking one session per step until the process exits. A step that ends while its connection is still connecting, or a sign-in that finishes after its step, can still leave one session open. HTTP MCP connections keep at most one inbound SSE stream per session: the stream opens only after the session exists, and reconnecting never opens a second one while a stream is attached, so servers that allow a single stream no longer answer `409`. Ending a session is bounded best effort: its `DELETE` gives up after 5 seconds, so a server that stops answering doesn't stall the step.
- 5c53f1f: The first answer to a tool approval now decides it. A repeated answer, for example from a double click, no longer leaves the session waiting when the tool has an approval response policy, and no longer overrides an earlier answer when it doesn't: Cancel followed by Approve stays cancelled. The note sent with the deciding answer, such as why it was cancelled, still reaches the model. An unauthenticated answer to a call that has a requester is rejected with feedback instead of settling it, so it can't pre-empt the requester's own answer. When the call has no requester, an unauthenticated answer is recorded as the anonymous principal that `none()` gives unauthenticated callers.
- 86b9c42: Resolve MCP credentials before each request so live clients use refreshed tokens after expiry. Retry a rejected bearer once through the token provider before requesting sign-in, while preserving existing permission errors.
- 0d45099: Pressing a human-in-the-loop button whose session is no longer active, for example after its run was cancelled outside eve, now retires the prompt the same way on Slack, Teams, Telegram, Discord, and Chat SDK: its buttons are replaced with `No longer active`, as a resolved prompt reads, and the person who pressed is told to send a new message: privately on Slack, Discord, Chat SDK and Telegram, and on Teams by the retired card itself, or the reply to an invoke. Before, the press was only logged (or, on Chat SDK, thrown) and the prompt stayed live.
- c1a6fb1: A sign-in that fails with `retryable: false` now stops the turn from starting the same sign-in again. A later tool call in the same turn that needs the same grant for the same principal gets that failure back instead of a new `authorization.required`, and the next turn asks again. `authorization.required` and `authorization.completed` now carry `grant` and the connection principal's identity (no attributes), and a `failed` `authorization.completed` carries `retryable`. A failure without `retryable`, from an older eve, is treated as retryable.
- 6210b1d: A call a sign-in stopped now waits in its step and runs itself once the sign-in calls back, instead of the model being asked again. `authorization.completed` is reported by that call's outcome, just before its `action.result`: `authorized` when the call returns, `failed` (with the error's `reason`, such as `access_denied`) when it throws. Steering a held turn fails the waiting call and declines its sign-in, and cancel stops it with the turn. A turn needing a sign-in now makes one model call fewer. A session already waiting on a sign-in when this ships keeps reporting `authorized` when its callback arrives.
- b05d8e5: Connections or tools that share a `toolResultFrom` fallback identity, such as two MCP connections with the same URL and description, no longer log the "could not assign a unique toolResultFrom identity" warning at startup. eve now warns once, only when a `toolResultFrom` lookup actually needs that ambiguous fallback.
- 63b1daa: Concurrent builds that need the same new Vercel sandbox template no longer fail with a 400 "sandbox with the name already exists" error. Each build now prepares its template in a private, non-persistent sandbox and records the finished snapshot under the shared template name only after the snapshot exists, so a build that fails, is killed, or times out never leaves half-prepared work where another build would reuse it.

## 0.80.1

### Patch Changes

- a3654ef: Compaction now keeps the start and end of an oversized tool result instead of only its start, so failures, errors, and the `bash` exit code at the end of the output survive.
- 5666d2f: Hosted builds now fail with a clear error when the build output imports a `build.externalDependencies` package, or a subpath of one, that Node's ESM resolver does not resolve to a file inside the output. Previously the build succeeded and the deployed function crashed at boot with `ERR_MODULE_NOT_FOUND` (for example when only a workspace package installed the dependency) or `ERR_PACKAGE_PATH_NOT_EXPORTED` (when the copied version does not export the imported subpath). The error names the import and the app `package.json` to add the package to.
- c1b079c: Publish framework-neutral tracing as `@vercel/agent-runs` with singular `createAgentRun` and `AgentRun` APIs; eve still bundles it without a new runtime dependency. Also fix a development-server build failure in npm-installed apps when generating source maps.
- 0857ff4: Reject OpenAPI path parameter values equal to `.` or `..` before sending requests, so URL normalization cannot change the intended route. This validation also applies to application-provided arguments.

## 0.80.0

### Minor Changes

- 4210766: `git({ github })` accepts an optional `authorize` callback that runs once per `gh` tool invocation with the caller, declared repository, and repository-scoped token; returning `false` blocks the command. It gates caller/repository access, not individual API requests or operations, and allowed commands use the app token's permissions rather than the caller's GitHub permissions.
- 3fea287: Dropped traces and policies excluding either content direction now request Workflow data deletion when the run ends; set `experimental.workflow.retention: "default"` to retain completed transcripts independently of tracing. Expired session-history reads return `410 session_expired` before streaming, including when the World retains purged chunk records.

### Patch Changes

- a5e33ec: Root sessions now accept empty model responses with `finishReason: "stop"` without retrying them or reporting a model-call failure. Recovery for delegated sessions, incomplete streams, and empty non-`stop` responses is unchanged.
- aa3d3fc: Scheduled sessions and their locally delegated tasks can now use dynamic scheduling tools and the schedule client to manage schedules, including conditional updates or disabling future occurrences. Collection scope authorization and tool approval policies still apply.
- b1de5d3: eve now vendors chat 4.42.0 and requires the optional `chat` peer at `^4.42.0`. chat 4.41 broke Workflow DevKit workflows in host apps (vercel/chat#969).
- 1f410e9: Dynamic schedule collections can defer their generated management tools to the catalog with `tool: "deferred"`, keeping them out of the model's initial tool list while still making them searchable and callable.
- a475f2d: Dynamic tools now capture locals bound by an array rest element (`const [first, ...rest] = ...`) or a rest parameter (`(...args) =>`). Before, the hoisted callback threw `ReferenceError` and the resolver's tools were dropped.
- 6d67e9a: Add experimental MCP connection event callback definitions and preserve the Connect runtime events bridge while keeping compiler metadata serializable.
- 3aa7dc5: Add experimental Connect-managed event subscriptions and per-connection webhook receivers. Durable event handlers run independently of conversation sessions; only an explicit `attachSession(...).send(...)` enters a session. Each watch saves its binding before subscribing, and each delivery runs independently under that binding. Subscribe with `ttlMs` in milliseconds or `null` to watch until stopped; `expiresAt` is returned as the calculated deadline. Requires `@vercel/connect@2.5.2` or later.
  
  Return immediately from the durable sleep tool when steering has already interrupted its execution.
- 6d67e9a: Keep a session's deadline stable across workflow replay and compaction handoffs.
- 5243d1d: `web_fetch` now converts HTML pages served without a `Content-Type` header instead of returning truncated raw source.

## 0.79.2

### Patch Changes

- 910705c: An agent or `serve` tool call with an empty `taskId` now starts a new task instead of failing with `UNKNOWN_TASK`. Some models send `""` for the optional `taskId` rather than omitting it.
- 3ac1bd0: `eve start` no longer keeps the server's stdout and stderr in memory after startup. Output is still forwarded, and an unexpected exit no longer repeats the full log history in its error.
- 4c8ffa6: Keep successful tool calls completed when their output includes `code` and `message` fields.
- ee0c6c0: `ctx.cancel()` in a `message.received` hook now cancels the turn when the message is a plain-text answer to a pending `ask_question` or `ctx.ask()` question. The question resolves as `cancelled` and the tool call never receives the text. Before, eve logged a warning and delivered the answer. `ctx.cancel()` in an `action.partial` hook for a workflow tool's report now cancels the turn waiting on that tool too.
- bc4edd9: Attachments no longer fail a step when the session's sandbox cannot be resumed, for example when a follow-up lands on another replica. Earlier attachments and tool-result files in history reach the model as a "FileNotFound" note, and new inbound attachments and tool-returned files become a "could not be stored" note. Tools that use the sandbox still report the resume error.
- 2de4011: Fail fast with an actionable error when the project has an unsupported `microsandbox` version (such as 0.7), instead of every sandbox operation throwing `isInstalled is not a function`.
- 394ed22: Start built, managed eve agents when a local production Next.js server loads its configuration, so `next start` can serve eve routes.
- f6bf73e: Keep every property name in `eve__search` tool signatures that run past the length cap. A long signature now drops its property descriptions before any property name, so the model no longer misses fields a large MCP tool such as Linear's `save_issue` supports.
- b382594: Compaction no longer re-caps a tool result it already capped. A capped result now fits the size limit it was measured against, so later compactions leave it as it is instead of nesting another truncation notice and keeping less of the original content. A summary written after a cap also sees the whole content the capped result kept.
- a1c18f5: Teams group chats and channels no longer show connection sign-in links or confirmation codes in the shared thread. The card now has a **Sign in** button, and Teams shows the link only to the person who has to sign in, so another member can't connect their own account under the requester's identity.
- 9f3a634: Snapshot retained tracing arguments and errors so later mutations cannot introduce private content into telemetry or checkpoints. Apply accepted delegation capture ceilings when re-entering durable turns, including through `resume()`.
- ec2862e: When a tool throws, the error on its `tool.call.failed` instrumentation event now keeps the thrown error's `name`, such as `QuotaError`, instead of always reading `Error`. The `action.result` stream event reports the same name as `error.name`.
- c1880f4: Parse a workflow tool's result as JSON when its run completes, the way a local tool's result already is. A tool that returns `ctx.ask()`'s answer directly, after the person picked an option, no longer fails the turn with `Cannot convert undefined or null to object`: undefined properties are omitted, a tool that returns nothing reports `null`, and the same applies to `ctx.reply()` in `serve` tools. A result JSON can't carry, such as a `Date` or `Map`, now fails the call with a serialization error instead of reaching the model as `{}`.

## 0.79.1

### Patch Changes

- 68b9d58: Approved `defineTool` calls can read who approved them: `ctx.approval.responder` is the approver and `ctx.approval.responder.getToken(provider)` resolves their token, while the call still runs as the requester.
- 620022b: The Braintrust eval reporter no longer aborts the run when an eval produces no agent output. Those evals are now logged with an empty output.
- 2e45423: Allow `eve/client` to use an `AbortSignal` that does not implement `throwIfAborted`, including the signal provided by React Native.
- afa7741: Sync dynamic skill files to the sandbox about 7× faster by writing them concurrently.
- 70f75ed: Connection sign-in callback URLs no longer include `VERCEL_AUTOMATION_BYPASS_SECRET`, so the secret stays out of the links shown to users and the `redirect_uri` sent to providers. On a deployment behind Deployment Protection, the person signing in now passes protection on their own, for example through Vercel Authentication or a Deployment Protection Exception.
- 4c6fc60: Record `agent.input.messages.omitted` on model spans when the oldest prompt messages are dropped to fit the 32 KB content cap, so a long conversation no longer looks like it starts partway through.
- 7f5a5e6: Reading a session stream whose history passed the World's retention now returns `410` with `code: "session_expired"` instead of a retryable `503` or `404`. The TypeScript client fails on the first response instead of retrying for about 38 seconds.
- 624be47: Pass `followIdle: false` to `useEveAgent()` (React, Vue, and Svelte) or `EveAgentStore` to close the session stream while the session is idle instead of reconnecting it indefinitely. The stream reopens from its cursor on the next send, answer, or resume, and a prewarmed session opens no stream until its first message.
- 4bf1efa: Propagate configured trace context at each AI Gateway model request.
- 7921fb0: Self-modification now rejects target branch names Git rejects: path components starting with `.` (such as `.hidden` or `feature/.hidden`) and names containing the DEL character.
- 71479ce: Let a message sent with `turnPolicy: "queue"` right after a tool approval or sign-in appears steer the held turn again. A message that arrived while the step raising the request was still finishing was treated as sent before the request, so it stayed queued behind a turn that could not end until the person acted.
- 0fd4240: Honor explicit OpenTelemetry trace policies that enable inputs or outputs for DMs, private channels, and unknown audiences. Default capture remains audience-aware, and inherited capture limits and destination redaction still apply.
- 3aa9a3a: Expose the live Vercel Sandbox name on `VercelSandboxSession` so tools can create Vercel git-credential-broker grants scoped to their session sandbox.
- 9d046f8: Memory provider tools are now offered on a turn whose message carries a file attachment. Before, the agent lost its memory tools on exactly that turn.
- 8d5b75f: `eve build` now works for apps with mounted extensions on filesystems without hard-link support, such as some NFS and FUSE mounts. It no longer fails with `Unknown system error -524` while writing the authored module map.
- d8414ad: OpenAPI connections whose operation names collide at 64 characters now keep the suffixed tool names within the 64-character provider limit.
- 8f336b8: Prewarm new Web Chat sessions when the user starts typing, so durable session startup overlaps with composing the first message.
- 0dea0de: Keep a message sent with `turnPolicy: "queue"` before a tool approval or sign-in was requested in the queue, so it can no longer answer a prompt the person had not seen. Messages sent after the prompt still steer the held turn.
- d7fef87: Import skills with structured or non-string metadata without failing, treating metadata outside eve's modeled shape like other unmodeled frontmatter.
- f2e0f67: Vercel sandbox creation now reads `VERCEL_TOKEN`, `VERCEL_TEAM_ID`/`VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID` from the environment, like sandbox lookup and deletion already do. A CI runner without a linked project can now create sandboxes.
- a4af301: Labeled assertions now report to Braintrust and Datadog under their label, so `t.score(x).label("grounding")` logs as `grounding` instead of `score [grounding]` or `score_grounding`. Display names in the console and run artifacts are unchanged, and labeled metrics start a new series under the bare label.
- d91d27c: Keep the answer a turn already wrote when it waits on tasks and resumes without new text, so `MessageResponse` results, `eve invoke`, and eval turns no longer report an empty message.
- 57d4272: Connections that share a host, such as Jira and Confluence on one Atlassian domain, no longer trigger the "could not assign a unique toolResultFrom identity" warning, and `toolResultFrom` now accepts OpenAPI connections, including ones without a `baseUrl`.
- 0e6bc96: `eve build` now reports why an extension mount failed to resolve, for example an extension that requires an unsupported tool contract or a package that isn't installed. Before, the build stopped with `Selected module binding "extensions/<name>.ts" has no compile or runtime usage.` and hid the cause.

## 0.79.0

### Minor Changes

- bc2be45: Adds `t.score(evaluation)` for recording a score from 0 to 1, named with `.label(key)` and gated with `.gate()` or `.atLeast()`. `AssertionResult` gains `key`, and `score`, `threshold`, and `passed` are now optional: `score` is absent when the scorer threw, and `threshold` and `passed` are absent when no rule applies, so custom reporters should treat `passed === false` as the failure signal. `eve eval` warns when soft assertions in one eval share a name with different scores.

### Patch Changes

- 76f6854: eve's agent spans now come from the shared tracing library, and durable turns recover from one checkpoint per turn. Each tool call is still one `execute_tool` span, a local subagent's first turn still nests under its caller, and trace schema version 4 is unchanged.
- f5e5183: Connection approval policies now receive `toolAnnotations`, the hints an MCP server declared for the called tool (such as `readOnlyHint` and `destructiveHint`), so a policy can skip approval for read-only tools. It is `undefined` when the server declares none.
- 302a4d3: Tools can now define `approval.prompt` to show a human-readable, input-aware summary in approval requests. Slack keeps the complete tool input available in a collapsed block below the approval card.
- 422b628: Extract reusable agent tracing with wrapped execution, model stream completion, remote delegation, and durable turns that save and resume themselves through a checkpointer. Preserve trace schema version 4 while sharing one span lifecycle with eve.
- 485d0f5: The agent tracing library now writes schema 4's `agent.action.kind`, `agent.action.name`, and `agent.action.outcome` on tool and approval spans itself, so hosts other than eve render correctly in Agent Runs. eve's trace output is unchanged.

## 0.78.0

### Minor Changes

- 9559de8: Approved calls now always run as the requester. This closes a privilege escalation: when another person approved a call, it ran with the approver's identity and credentials, so a requester could get a tool to act with access they don't have. The call now keeps the identity and credentials of the person whose turn requested it, and approved workflow and agent calls are rechecked before dispatch. This reverses the execution-identity rule from #4368. Tools that should only proceed for certain approvers can still check `response.principal` in their `approval.response` policy.

### Patch Changes

- db71190: A dynamic resolver no longer adds the catalog tools (`eve__search`, `eve__tool`, and `eve__skill`) on its own. eve adds the catalog tools once a session reaches something they find, call, or load, such as a deferred entry a resolver returns, and keeps them for the rest of the session. Agents whose resolvers return only listed tools no longer see these tools or spend steps searching.
- 4ef1ad9: Workflow tools and the agents they open start faster. Tasks begin work sooner, `ctx.agent().send()` no longer waits for the agent's session to boot, a model step that starts several workflow tool runs starts them in parallel, and a fan-out's agent starts, progress, and results reach the session in batches instead of one at a time.
- f3dbd0c: Keep an over-budget turn waiting for input until its continuation question is answered. Continue resumes the same turn, queued messages wait for the answer, and cancellation withdraws the question.
- 7f87e28: Emit sign-in requests for executing tools even when a sibling call in the same model step needs approval.
- 3e7bbb2: Emit `turn.waiting` with `on: "tasks"` when a model step parks on blocking workflow execute calls, including calls dispatched after approval. Task and agent receipt dispatches do not emit a wait; their actual task waits report the park.
- 3445e89: Sandbox commands now run with `AI_AGENT=eve` by default, so agent-aware CLIs such as `vercel` switch to their non-interactive agent mode. Set `AI_AGENT` in the environment's `env` option, or in the `env` of one `run()` or `spawn()` call, to override it.
- db71190: `eve__search` results now include `searched`, the number of entries the query covered, and `remaining`, the number of matches past `limit`, so the model can tell after one search how much is left to find. Its description now tells the model to search only when nothing in its tool list fits the request.

## 0.77.0

### Minor Changes

- 0248e69: eve now downloads attachment links itself instead of handing them to the model provider. When a channel's `fetchFile` returns `null`, or the channel has none, eve fetches a public `https:` link with the 25 MB upload cap and a 30-second timeout, at most 10 links per message and one at a time, and any other link or failed download reaches the model as a note. A private or expired link, such as a Google Drive file shared in Slack, no longer fails every later model call, and sessions that already hold such a link recover.
- 0248e69: `read_file` now shows PDFs up to 20 MiB to the model as files, so the agent can reopen an attached PDF after compaction, or read one that a tool or `bash` wrote to the sandbox. Its output's `image` field is now `file` and carries `pages` for PDFs. `read_file` also refuses images over 8000 pixels per side, which providers reject.

### Patch Changes

- b6b353f: A custom channel's `fetchFile` can throw `attachmentError(message)` from `eve/channels` to tell the model why a file didn't arrive, such as a size limit, while the original error stays in operator logs. `fetchFile` now types the `session` it already receives, and `eve/channels` exports the `FetchFileFunction`, `FetchFileContext`, and `FetchFileResult` types for resolvers written in their own module.
- 0248e69: Every attachment now reaches the model with a label that names its sandbox path, including images and PDFs that also arrive as bytes, so the agent can pass a visible file to `bash` or open it again. eve checks image and PDF media types against the file's bytes. Only PNG, JPEG, GIF, and WebP images up to 3 MiB and 8000 pixels per side, and PDFs up to 20 MiB, go to the model as bytes, and tool results follow the same rule. A HEIC photo, an oversized screenshot, or a mislabeled file renders as its label instead of failing the model call. Live sessions pay one prompt-cache rewrite after upgrading.
- 0248e69: A turn cancelled before its first model call now stages its attachments, so a photo sent just before a follow-up message no longer breaks every later turn. File parts eve can't stage become a note instead of entering session history. Byte-valued file parts cross the queue as `data:` URLs, a string with any URL scheme reaches the channel's `fetchFile` instead of being decoded as base64, and `message.received` reports an inline file's size instead of echoing its `data:` URL.
- caf61ff: `cancel()` from `useEveAgent()` and `EveAgentStore` now stops a turn that an approval or other input answer resumed. Previously it sent no cancel request and the resumed turn ran to completion. `MessageResponse.cancel()` on a `ClientSession.respond()` response now targets that resumed turn too.
- 351f66d: Memory recalled on `compaction.completed` during a turn now joins history before the turn's latest user message, where `turn.started` recall goes, instead of after it. The question stays the last user message the model reads, with client context between the recalled memory and the question. Compaction between turns still appends the recall.
- 8f50d9d: A connection tool call no longer fails with `Unrecognized key` when the model sends a key the connection supplies through `toolCall.providedArguments`. eve drops the model's value and the provided value is used, as documented.
- b6b353f: `eveChannel()` accepts `fetchFile`, so a web client can upload a large file to its own storage and send only the URL. eve loads the file inside the workflow step, past the platform's request body limit. `defineChannel` and `eveChannel` take an `uploadPolicy` that eve now applies to every staged file, including URLs it downloads itself, on the final bytes and their verified media type. Slack, Telegram, and Teams apply their own `uploadPolicy` the same way. A file over the cap or of a disallowed type reaches the model as a note. An `eveChannel` with `uploadPolicy` or `fetchFile` reports its instrumentation kind as `channel:eve` instead of `http`, as one with `events` already does.
- 66ed5f9: Importing `eve/next` from a `node -e` script, such as the loader `vercel dev` uses for `next.config.*`, no longer throws `ERR_INVALID_ARG_VALUE` for `"[eval]"`.
- 15177c6: Fix a second, never-settling `web_search` part under AI Gateway. eve no longer streams input for provider tools such as `web_search`, so each search shows up once, under the call id it runs and settles with.
- 2eb861a: `eve/vue` and `eve/svelte` no longer export the internal session projection types `SessionAuthorization`, `SessionCall`, `SessionCallStatus`, and `SessionProjection`, matching `eve/react`. Use `ToolCallStatus` and `toolCallState()` to read a tool call's status.
- 88edd75: just-bash sandboxes now start when the app runs from a different path than the one it was built in. The prepared artifact stores the template key, and eve resolves it under the runtime sandbox cache, so copying `.output` and `.eve/sandbox-cache` to a new root no longer fails with `SandboxTemplateNotProvisionedError`.
- dd4374e: Agents that use `mockModel` from `eve/evals` now compile without `modelContextWindowTokens`. Before, the documented one-line `mockModel` example failed with a missing AI Gateway context window error; mock models now default to a 1,000,000-token window.
- 85d1fcb: Slack now removes the buttons from every settled tool-approval card when one step posts many approvals. Before, a grouped message could grow past Slack's 50-block limit as cards settled, Slack rejected the update, and settled cards kept their Approve and Cancel buttons. A settled card now shows the outcome and who answered on the card itself instead of in extra lines below it.
- 13998d2: The Slack channel now collects every file posted in a thread since the previous mention of the app, up to 10 messages back, instead of only the newest message's files, so a file shared before a follow-up question reaches the agent. It skips Google Drive, Dropbox, and other remote files, whose links stay in the message text, keeps audio and video attachments, and stops a file download after 30 seconds.
- b56b4ff: A model stream that stops sending output without closing no longer holds the turn forever. After 10 minutes without output eve abandons the stream and retries the model call, and the turn fails normally once retries run out. Time spent running tools does not count toward the timeout. eve now requires `ai` 7.0.137 or later.
- 5d37843: When a failed turn ends the session, built-in channels now post one notice telling the person to start over, instead of a "please try again" notice followed by a "start a new session" notice for the same error. `turn.failed` events now carry `terminal: true` when `session.failed` follows (and `false` when the session waits for the next message), so custom channel handlers can make the same choice.
- 11392bd: `eve link --non-interactive --project <name>` and `eve deploy --non-interactive --yes --project <name>` now link a multi-agent workspace from its root instead of failing with "No eve agent in this directory", so a fresh CI checkout can link and deploy every agent without a prompt.

## 0.76.3

### Patch Changes

- 592f773: Fix `eve build` failing with "Identifier has already been declared" when a tool callback's destructured parameter or local declaration shadows a variable from an enclosing scope. This also fixes building agents that mount `eve/extensions/git`.

## 0.76.2

### Patch Changes

- 91f4b68: Add `modelOptions.promptCache` for models eve calls directly. `promptCache: { anthropic: { ttl: "1h" } }` switches eve's Anthropic cache breakpoints to a 1-hour lifetime. `promptCache: { anthropic: {} }` turns breakpoints on for an Anthropic model eve can't recognize from its id, such as a Bedrock application inference profile.
- c160b22: A session that replaces a retired stranded session names the session it replaced in `ctx.session.predecessor` (also on dynamic resolver contexts) and `session.started` `data.predecessor` (`{ sessionId }`). The new `transcriptReducer()` in `eve/client` folds a session's stream into its user and completed assistant text since the last clear; combine it with `sessions.attach(predecessor.sessionId).stream()` from `eve/server` in a `session.started` user-role dynamic instruction to give the replacement the earlier conversation.
- 89bd625: Add `eve/tanstack`, a Vite plugin that runs an eve agent inside a TanStack Start app: Nitro proxies `/eve/v1/**` to a local eve server in development, and Vercel builds deploy eve as a sibling service. Set `devServerTimeoutMs` to wait longer for a slow eve dev server to start. `eve build` and `eve dev` now always use Nitro's Rolldown builder, so an agent that shares its root with a TanStack Start app no longer fails to start.
- b664838: `eve add channel/web` now asks which framework Web Chat uses and can install a TanStack Start app under `apps/web/`, hosted as a separate Vercel service or inside the app through `eve/tanstack`; non-interactive installs keep Next.js unless you pass `--answer 'web-framework="tanstack"'`. Web Chat setup also checks for authored configuration before writing, removes the `vercel.ts` and scripts it wrote when you switch hosting modes, and renders text in the loaded Geist fonts.

## 0.76.1

### Patch Changes

- fcbd479: A denied tool approval that carries `text` now passes that note to the model in the denial reason instead of dropping it.
- 9626748: Use build-stamped package metadata in bundled runtimes so serverless functions can start without resolving `eve/package.json` at runtime.
- 25b3f35: `/login chatgpt` now lists current subscription models such as `gpt-6-luna`, and the default `chatgpt()` model (`gpt-6-luna-fast`) works: eve sends it to Codex as `gpt-6-luna` on the priority service tier, since Codex rejects `-fast` model IDs.
- 416e63e: Direct OpenAI and `chatgpt()` model calls now send a per-session `promptCacheKey`, which helps OpenAI route a session's calls to the cache holding its prompt prefix. `chatgpt()` calls also send it as the `session-id` header the Codex backend routes on. An authored `providerOptions.openai.promptCacheKey` still takes precedence.
- b04acbb: On worlds without per-deployment routing, incompatible subagent sessions and workflow tool runs (including tasks) are now cancelled when their queue deliveries arrive, instead of attempting replay on the new eve version. Top-level sessions remain available for replacement or reset, and session timeout workflows continue to run.
- b04acbb: Sessions whose workflow run cannot execute after an eve upgrade (a stranded session) are no longer accepted and left unanswered, and the local World and Postgres stop replaying and failing them with `CORRUPTED_EVENT_LOG`. eve treats every World other than Vercel as running one eve version at a time, so the next message through a channel address (Slack, `from(address).send()`) ends a stranded session and starts a fresh one. Sends by session ID throw `SessionStrandedError` (`ClientSessionStrandedError` in `eve/client`), and the eve HTTP channel returns `409 session_stranded`; `reset()` ends a stranded session while `clear()` refuses one, and recorded history stays readable with `stream({ follow: false })` or `follow=false` on the stream route. On Worlds other than Vercel, a retired session's own session timeout now ends it at its deadline, so a retired session no longer stays active forever when no message arrives.
- cf72486: Agents whose OpenAI model is served by an endpoint without OpenAI web search, such as Amazon Bedrock through `createOpenAI({ baseURL })` or AI Gateway, now retry the step without `web_search` instead of failing every turn.

## 0.76.0

### Minor Changes

- 8c55ea7: Skills now load through `eve__skill({ name })`, which every agent with a skill has in place of `load_skill`, and a skill with `deferred: true` (in `SKILL.md` frontmatter or on `defineSkill`, static or dynamic) leaves the system prompt and is found with `eve__search` instead.
  
  - The `load_skill` tool and the `eve/tools/load_skill` export are removed. Delete any `agent/tools/load_skill.ts` override or approval policy that names it; an authored `agent/tools/load_skill.ts` is now an ordinary tool.
  - A skill load's `load-skill` action now carries the skill's `name`, and its `input` is the model's `{ name }` instead of `{ skill }`. Its result is a `load-skill-result` with the same `name` instead of a `tool-result` named `load_skill`. Its client message part has the `toolName` `eve__skill` instead of `eve:load-skill`, with the skill's name in `toolMetadata.eve.name`. Sessions recorded by earlier versions replay with `name` filled in from `input.skill`.
  - Eval facts report skill loads in `skillLoads`, which `t.loadedSkill` reads. They no longer count toward `toolCallCount`, `usedNoTools`, or `maxToolCalls`.
  - Skill names must use only ASCII letters, digits, underscores, and dashes, start with a letter or digit, and have at most 64 characters. The compiler rejects a static skill with another name, and eve skips a dynamic skill resolver that returns one.
- 8c55ea7: An agent with deferred entries or connections now has `eve__search` to find tools marked `deferred: true`, agents marked `tool: "deferred"`, and every connection tool, and `eve__tool` to call them, without growing the model's tool list. An agent with skills has `eve__skill` to load them, and `eve__search` also finds deferred skills. An agent with none of these gets no catalog tools, so its tool list is unchanged apart from `load_skill` becoming `eve__skill`. They replace `connection_search` and `connection_execute`, and stream events, approvals, hooks, and traces now name each connection tool call `<connection>__<tool>`. `eve__search` never asks the user to sign in: it lists a connection that needs sign-in under the connection's own name, and `eve__tool` on that name, such as `eve__tool({ name: "linear" })`, asks the user to sign in. `eve__search` takes a required `query`; a query such as `linear__` searches only that connection's tools.
  
  Breaking changes:
  
  - The tools eve adds itself now live in the `eve` namespace: `task_wait` is `eve__task_wait`, `task_cancel` is `eve__task_cancel`, and `final_output`, the tool a session with an output schema calls to deliver its structured result, is `eve__reply`. The catalog tools are `eve__search`, `eve__tool`, and `eve__skill`. Update evals, approval policies, hooks, and channel code that match `task_wait`, `task_cancel`, or `final_output` by name. A turn held on `task_wait` when you upgrade stays held until the next message or a cancel.
  - eve reserves the `eve` namespace. A tool, subagent, skill, connection, or extension mount named `eve` or starting with `eve__` now fails to build, or fails when the agent loads or a dynamic entry resolves; rename it. `search`, `execute`, `task_wait`, `task_cancel`, and `final_output` are ordinary names again.
  - A connection owns its name and every name starting with `<name>__`. A tool, subagent, or connection under another connection's prefix is rejected at build time, and a dynamic one when it resolves.
  - Dynamic tool map keys must be legal tool names: ASCII letters, digits, `_`, and `-`, starting with a letter, up to 64 characters.
  - Connection approvals are keyed by `<connection>__<tool>` instead of a `[connection, tool]` pair, so saved "always approve" decisions for connection tools reset.
  - A `connection_execute` call still waiting for approval when you upgrade fails when someone answers it, with "The tool "connection_execute" is no longer available, so the call didn't run."
  - Eval tool-name helpers (`calledTool`, `notCalledTool`, `toolOrder`, and `requireToolCall`) now throw, saying what to assert instead, for `eve__tool` and `eve__skill`, whose calls are reported under the entry they reach and as skill loads, and for a retired eve tool name (`load_skill`, `task_wait`, `task_cancel`, `final_output`, `connection_search`, `connection_execute`) unless the root agent declares a tool by that name or has a dynamic tool resolver. Before, `notCalledTool` on one of these names always passed. `usedNoTools` and `maxToolCalls` count `eve__search` calls; skill loads no longer do.
  - Removed: the `parentCallId` field on `tool-call` actions in `actions.requested` events, and the `agent.action.parent_call_id` span attribute. The subagent `parentCallId` on `session.started` invocation metadata is unchanged.
- 2cc43ca: GitHub work moves out of `eve/extensions/code` into a new built-in extension, `eve/extensions/git`. The code extension used to tell every agent that "GitHub credentials are not available to ordinary `bash`" and to route GitHub work through its `gh` tool, which only works with Connect-brokered `github` config. Agents whose shell already has `gh` credentials were steered to a tool that could not authenticate.
  
  `git({})` adds the GitHub instructions and a `git__pr` skill that commits, pushes, and opens a draft with the shell's `gh pr create --draft`. `git({ github })` adds the Connect-brokered `git__gh` tool and switches `git__pr` to the signed-commit workflow. The tool and sandbox helpers are exported from `eve/extensions/git/tools` and `eve/extensions/git/sandbox`.
  
  Deprecated: `code({ github })`. While it is set, the code extension still contributes `code__gh`, its GitHub instructions, and the signed-commit `code__pr` skill. Without it, `code({})` no longer contributes `code__gh`, `code__pr`, or any GitHub instructions; mount `eve/extensions/git` for the pull request skill. `gh` from `eve/extensions/code/tools` and the GitHub shell helpers from `eve/extensions/code/sandbox` still work but are deprecated.
- 14f2af0: Add dynamic schedule updates for timing and complete payload replacement, with prepared-payload approval for model calls. Payload replacement makes the updating caller the new creator; custom schedule providers must implement `update`, and `preparePayload` now receives a `create` or `update` operation.
- 0ef5c4c: `eve add channel/slack` now resumes interrupted setup, reopens workspace installation for existing connectors, fixes stale routes without detaching, and avoids sharing a Slack app with another project or creating one with a taken name. The `eve/setup` Slack provisioning API now takes a connector selection from `inspectSlackbotConnectors` rather than inspecting a second time; a failed Vercel create reports its original error instead of a misleading cleanup failure.

### Patch Changes

- 32aaf68: Accept create-session responses from remote agents on eve 0.66–0.68 (protocol 1). A newer parent no longer fails a call that the older remote already accepted and is running.
- 8c55ea7: Catalog calls now read as what happened: `eve__search` shows `Search tools for “linear issues”` and then how much it found, a skill load shows `Load skill <name>` and then `Loaded skill <name>`, and a connection's sign-in entry shows `Sign in to Linear`. Linear activities, Chat SDK typing indicators, and ACP tool calls now show each call's label instead of its raw tool name, and `eve/client` tool parts carry that text as `toolMetadata.eve.label`.
- 47f1f18: `grep` and `apply_patch` in `eve/extensions/code` now work in sandboxes whose workspace is not `/workspace`, such as `/app`. `apply_patch` no longer requires a git checkout: `root` is optional and defaults to the workspace root, and outside git it still reports whitespace problems the patch introduced. It also accepts unified-diff range headers such as `@@ -118,8 +118,8 @@ def second():`, using the function context to pick between identical blocks.
- afe7058: `eve__tool` now runs a tool from the agent's tool list, other than eve's own catalog and task tools and tools a provider or client runs, instead of returning an error, so a model that routes a listed tool through it no longer wastes a step.
- f8ea556: `webSearch({ provider: "native" })` uses the model vendor's own hosted search for AI Gateway models: OpenAI web search for OpenAI models, Anthropic web search for Anthropic models, and Google Search grounding for Gemini 3 and later, instead of Exa. Other Gateway models don't get `web_search` with this setting unless you set `fallback`, for example `webSearch({ provider: "native", fallback: "exa" })`. Gemini models before Gemini 3, including direct ones, no longer get Google Search, which made the model drop every other tool.
- 73adcdf: Dynamic schedules now use Vercel's local scheduler and queue delivery under `vc dev`, so cron and one-time occurrences fire automatically. The local consumer loads only for Vercel-backed dynamic collections; standalone `eve dev` keeps its in-memory scheduling backend.
- f15eaa6: Remove the stream-writer WebSocket default added in 0.73.0, which never took effect. Behavior is unchanged.
- 192732a: Remote-agent create requests now report that work may have completed when a successful response has an incompatible protocol or unreadable body. These failures stop automatic workflow retries, and protocol mismatches include the remote session ID for checking the outcome.
- c25caf3: Datadog Experiment reports now link each eval to its sampled runtime traces using Datadog-indexed IDs. Linked traces include classified structural spans and, when capture is enabled, turn-level task input and output; zero-duration Experiment spans are normalized to a positive duration. Canonical runtime spans remain unchanged.

## 0.75.1

### Patch Changes

- 6189eea: Context compaction now calls its model the way a step does: it streams the summary, retries transient provider failures with the same policy, and counts the summary call's tokens and cost toward session usage limits. Automatic compaction reports that usage with the turn it ran in. Manual compaction runs between turns, so it counts toward session totals without being added to the next turn's usage.
- 8c7bb64: Provider options, web search, and prompt caching now read one description of the resolved model. A dynamically selected model gets provider-specific options, such as OpenAI and Anthropic safety identifiers, for the model actually called rather than its catalog id.
- 30c88ee: Configure 100% trace sampling when eve creates a Vercel project during `eve link`, `eve deploy`, or integration setup, so traces appear in Agent Runs. Existing projects keep their sampling settings, and `eve deploy --no-trace-sampling` still skips configuration.
- eb06c04: The `/add` picker and `eve registry list` now load the full official registry, so instrumentation items (Braintrust, PostHog, Sentry, and others) appear again instead of being cut off after the first 100 entries.
- 13059ba: Session stream requests now open the event stream while the tail index lookup is in flight, and the event stream reads its durable source only as fast as the client consumes it instead of buffering the whole history in memory.
- ee4b14f: Generated Web Chat apps now render `ask_question` prompts with the shadcn `Questionnaire` component from `@shadcn/react`. Pick an option by clicking it or pressing its number, or type your own answer, then submit with Answer or Enter.
- a4d38b3: Update eve's bundled Workflow SDK packages to the stable 5.2 release family.

## 0.75.0

### Minor Changes

- 32af96d: Rename custom sandbox provider handle hooks from `onSessionStop()` and `onSessionDelete()` to `onSandboxStop()` and `onSandboxDelete()` so handle lifecycle names describe the sandbox resource they operate on.

### Patch Changes

- 84793ed: Schedule creation no longer accepts an initial state: schedules are created active by default (or completed if a one-time schedule is already past). Use the existing enable and disable operations to change a schedule's state after creation.
- a3c2f40: Add explicitly authorized, session-scoped JSON tool stubs with argument matching and outcome sequences that continue across turns within the same session. Each rule specifies `outcome` or nonempty `outcomes`, with a JSON `response` in each outcome; eve's internal workflow recovery reuses recorded outcomes without consuming another entry.
  
  Rules use first-match-wins ordering and explicit slash-separated paths for local child tools. Grant replacement permission on individual `vercelOidc` subject entries or in a custom authenticator's result; existing sessions follow normal channel authentication.
  
  Invalid static tool paths and unsupported matcher features fail session creation. Unused rules produce eval warnings. Deployment handoffs use a new checkpoint version for all sessions, so sessions cannot hand off to deployments running an older version.
- 20c1317: Keep a tool approval answered before a cancelled response resolved, instead of restoring it and resolving it again on the next message. An approved call the cancellation interrupts while it runs gets an interrupted result and is not run again, and a message sent with the answer is kept once.
- 04d47bc: A typed reply now answers a tool approval or session-limit prompt proxied from a subagent, the same way it answers a subagent's `ctx.ask()` question. On text-only channels such as Linq, Twilio, and Linear, replying `approve` or `continue` resumes the subagent instead of reaching the parent model while the subagent stays parked. When a subagent raises several prompts at once, each reply answers the first open one.
- bf82cfa: Keep conversation sessions available after a dynamic connection resolver fails, so a later message can retry once the dependency recovers.
- 89704cb: When a registry item's setup needs a logged-in Vercel CLI, `/add` in `eve dev` now offers to run `vercel login` and then finishes setup without reinstalling the item. Items whose setup fails after their files are installed now show as "setup not finished" with the reason, instead of "Couldn't add". `eve add --non-interactive` reports a `vercel login` prerequisite (exit 2) instead of a raw `vercel connect` failure. eve now detects a logged-out Vercel CLI from `vercel whoami --format json`, so newer CLIs that print only "Logged out." are no longer misreported as a transient error. The self-modification agent no longer describes an item as added before its setup panel has run.
- 6ab30a5: A subagent's tool approval now stays open on the parent until the subagent settles it. If the subagent's response policy refuses the person who answered, someone else can still answer it, by text or button, instead of the prompt disappearing while the subagent waits. The parent closes the prompt when it relays the subagent's own `input.resolved`, so channels such as Telegram and Discord clear its buttons.
- 33a95cf: Invoke sandbox provider cleanup when a durable session completes, expires, or fails. Custom providers can implement `onSessionEnd()` to release session-owned resources directly from persisted state.
- 1cfb212: Tool stubs can now throw an error immediately or mix errors and responses in an outcome sequence. Evals can assert expected tool failures and recovery without treating injected errors as broken stubs.

## 0.74.0

### Minor Changes

- bc101b5: Add experimental `defineDynamicSchedules` with direct operation tools, optional `preparePayload` creation preparation, top-level per-operation approval, and creator-bound execution. Create approval receives prepared data and rejects changed results before writing; `ctx.session.schedule` exposes scheduled-turn provenance without auth attributes.

### Patch Changes

- 51648e3: Manual compaction now resolves step-scoped dynamic models before summarizing a session.
- 880dd8b: Record offered tool definitions on GenAI chat spans and expose them to lifecycle handlers when input capture is enabled.
- f528669: Settle tool calls when a model call is retried and remove unresolved tool parts when a turn ends.
- 8751775: The experimental Vercel schedule provider includes Schedules SDK alpha.11 in the published package without adding a runtime dependency. Provider requests receive the operation's abort signal, and failed disable calls after inactive creation report that the schedule may remain active.
- b9470fe: `Shift+Enter` now inserts a newline in the `eve dev` prompt in Warp, which sends a bare line feed for it. `Ctrl+J` inserts a newline too, instead of sending the message.
- 8751775: Schedule subscriptions default to Vercel Schedules in production and process-local storage under `eve dev`, so an explicit `provider` is no longer required. Pass a provider to override the backend, or use `vercelScheduleProvider` from `eve/experimental/schedules/vercel` to customize the Vercel endpoint.
- 0b5bb5b: Workflow tools in an `agents/<name>/` workspace member now compile with the workflow ID that the deployment registers, so calls no longer fail with "is not registered as a workflow in this deployment". Members can also import workflow and step modules from the shared root package, such as `lib/`, and `eve dev` rebuilds when shared modules imported from outside the agent directory change.

## 0.73.0

### Minor Changes

- 9de88f7: Split self-modification into separate `eve/self-modification/local` and `eve/self-modification/remote` mounts, so `eve dev` no longer loads deployed sandbox dependencies. `eve/self-modification` remains an alias for the local mount and now rejects the `deployed` option; move that configuration to its own mount, for example `agent/extensions/self-modification-remote/extension.ts`, with the former `deployed` fields at the top level.

### Patch Changes

- a549cb6: Enable Workflow stream-writer WebSockets for eve's Vercel world. The upgraded SDK disposes released and aborted writer sessions, and falls back to HTTP when the server declines a WebSocket upgrade.
- 83b97e6: Chat SDK channels now send a sign-in started in a shared thread to the person signing in, as an ephemeral message or a direct message, and show a link-free status in the thread. Adapters that support neither still post the existing "continue in a direct message" notice.
- 7c60065: Discord button presses, selects, and modal submissions now answer as the Discord user who made them instead of anonymously, so requester-only and other approval response policies work on Discord. The new `onInputResponse` option on `discordChannel` chooses an answer's auth or drops it, and its context carries the presser's `defaultAuth`. Apps with a custom `onCommand` must also set `onInputResponse`; until they do, eve drops presses and logs a warning.
- 90972b6: Start the first model call without waiting for session-title metadata persistence, while still completing the title write before the durable turn step finishes.
- 933996c: `invokeTool` now accepts a `key`: calls from the same caller with the same key share one session id and keep their sandbox between calls, on Vercel Sandbox and just-bash. `mcpChannel({ tools: true })` advertises the `dev.eve/tool-sessions` extension, so MCP clients that declare it can join a tool session with `_meta["dev.eve/tool-session"]`. A forwarded caller's session also covers the verified forwarder, passed as `invokeTool`'s `forwardedBy` (`mcpChannel` passes the router its `auth` verified), so one user reached through two routers gets two sessions. Tool sessions need an authenticated caller: a keyed call from the anonymous principal `none()` gives is denied. On Vercel Sandbox, a tool session's saved filesystem expires a day after its last use, so the next call with the key starts a fresh sandbox; a deploy that changes the agent's sandbox definition also starts a fresh sandbox for each key.
- 279e2b6: `mcpChannel({ skills: true })` serves the agent's skills as SEP-2640 skills under `skill://`, with each file's size and SHA-256 digest. Files are served byte for byte, except that a `SKILL.md` without conforming `name` and `description` frontmatter is served with generated frontmatter. Channel routes also get `listSkillFiles(skill)`, which lists a skill's files with their sizes, and `readSkill(skill, path?)`, which returns one skill file's bytes; `describe()` lists each skill's name and description.
  
  Production builds now ship skill files as eve-owned server assets and drop Nitro's default `server` asset entry, which bundled the app's `assets/` directory. An app that read `assets:server` storage in production finds it empty; eve reads only its own asset bases.
- 866cb41: Tools published with `mcpChannel({ tools: true })` can now run as the user a trusted caller forwards. Set `trustedForwarders` on the channel to accept the `eve-forwarded-principal` header, and `forwardPrincipal: true` on a `defineMcpClientConnection` to send the turn's user to another eve agent. A channel without `trustedForwarders` refuses requests carrying the header with `403`. `invokeTool` also accepts an `initiator` option.
- 282802a: Reduce new-session startup latency by overlapping session creation with timeout startup and first-turn cancellation and steering hook registration after inbox ownership is ready.
- 64301d1: Remote evals now resolve Vercel deployments using the owner and project from the environment or local project link, allowing protected deployments owned by a different team than the CLI's current team. Ambient credentials are withheld when the deployment does not match the expected project.
- f8bf204: Add the Sanity MCP integration to the registry. Use `eve add connection/sanity` to connect an existing Sanity account through Vercel Connect OAuth.
- 0d6e2e2: `eve add` and `eve registry` now use `@shadcn/registry` instead of the full `shadcn` CLI package. The vendored registry bundle shrinks from 9.7 MB to 3.8 MB, and registry items install the same files, env vars, and dependencies as before.
- 3c8919a: Slack `onInteraction` actions now include `triggerId`, so a button on a message can open a modal with `views.open`.
- 17d5b11: When a turn waits on several questions or approvals, a typed reply now answers the first open one instead of none, so people can answer them one message at a time. Twilio, GitHub, Linear, and Chat SDK channels (including Linq and Photon) show one prompt at a time and post the next once it is answered. An approval raised alongside a workflow tool call such as `ask_question` is now requested after that call finishes, since it can't take effect before then.
  
  On Twilio, GitHub, and Linear, the built-in prompt queue spans the `input.requested`, `input.resolved`, and `approval.settled` handlers. If you override any one of them, override all three, or the built-in handlers will post prompts twice or stop posting later ones. If you render prompts yourself from `input.requested`, make `input.resolved` and `approval.settled` no-ops.
- 7f559ac: The TUI now prints a connection sign-in URL on its own line and makes every wrapped row an OSC 8 hyperlink to the full URL, so Cmd-clicking the link opens the whole URL in a narrow terminal.
- 17d5b11: Typing `approve` or `cancel` now answers a tool approval that has an `approval.response` policy. The policy checks the person who typed the reply, just as it checks someone who presses a button. Before, the reply reached the model as an ordinary message and the approval stayed pending.

## 0.72.1

### Patch Changes

- c230e94: MCP connections now ask the user to sign in only when the server asks for it. When a connection has `auth` but no token yet, eve connects without an `Authorization` header, so servers that allow anonymous `initialize` and `tools/list` have their tools listed by `connection_search` and run by `connection_execute` with no prompt. Sign-in starts when a call returns HTTP `401` or an error result with a `_meta["mcp/www_authenticate"]` challenge, and the call runs again with the token once the user signs in. Servers that reject every request without a token behave as before, and connections that already have a token are unchanged.
- e3c509f: `mockModel` responders see tool-result files again as `{ type: "file", data: { type: "data", data } }` parts in `toolResults[].output`. Since `ai@7.0.116`, they had received legacy `file-data` parts, so a scripted model that looked for an image from `toModelOutput` could miss it and keep calling the tool.

## 0.72.0

### Minor Changes

- 198d6f5: Breaking: follows the AI SDK rename from evaluation to decisions and updates to `ai@7.0.128`. `evaluate` from `eve/ai` is now `decide`, and `auto` and `t.judge(...)` accept `Experimental_DecisionModel` instances such as `provider.decisionModel(...)`. Replace `evaluate` imports with `decide` and `evaluationModel(...)` calls with `decisionModel(...)`. Extensions built against the previous `tool` or `dynamicTool` capability must be rebuilt against this release.
- 28136be: Tool calls now export one `execute_tool` span instead of an `agent.action` wrapper and a tool child. Durable outcomes, approvals, execution metadata, and subagent trace correlation stay on the tool span; the trace schema remains version 4.
  
  `defineInstrumentation` no longer supports `action.*` handlers or `InstrumentationAction*` types; use `tool.call.*`, `InstrumentationToolCall*`, and `InstrumentationToolOutput` instead. Tool events now describe one durable call lifecycle, and start handlers read `event.toolName` instead of `event.name`.

### Patch Changes

- 9d42f05: Approvals without a `response` policy can now be approved or cancelled only by the principal whose turn requested the call, so a shared thread no longer lets another person run a tool under the requester's turn. Calls requested by unauthenticated or anonymous callers are unchanged. Tools that need other approvers define `approval.response`, which replaces the default.
- 8f7001b: Add Browserbase web search through AI Gateway, using existing Gateway credentials.
- 1921221: Files people send now reach the agent on more channels. Telegram keeps a file's real type instead of `application/octet-stream`, Linear reads uploaded files linked in a prompt (not only images) and leaves a note for one it can't download, and Twilio passes MMS media to the agent. Slack, Telegram, Twilio, and Linear stop a file download at the upload limit instead of reading the whole file into memory.
- bc45ddf: Files people send over Chat SDK adapters that download attachments, such as Slack, Google Chat, WhatsApp, and Twilio, now reach the agent instead of a URL the model provider can't open. eve downloads each one in the step with the adapter's credentials, rebuilt through the adapter's `rehydrateAttachment`; a failed download, or a file over 25 MB, reaches the agent as a short note.
- cebbc9b: Discord and Teams now pass files people send to the agent. Discord reads files from slash-command attachment options, and guided setup registers an optional `file` option. Teams accepts files by default from Bot Connector and SharePoint hosts; set `files: { enabled: false }` to opt out, and `allowedHosts` now adds hosts instead of replacing them. Downloads on both stop at the upload limit.
- dfdb685: Fix a TypeScript build error caused by a duplicate duration field in direct tool-call tracing. Direct tool spans now include the same non-framework classification as conversation tool spans.
- dd902e2: Mark eve-provided tools on tool execution spans, and emit tool execution spans for task controls and deferred workflow calls. Local and remote agent tool calls retain their dispatch kind, including background tasks.
- 4bef05e: The harness step is now a short pipeline over focused modules: the model call, its recovery, and the human-in-the-loop lifecycle each live in their own module. Behavior is unchanged.
- 4bef05e: Restoring a session no longer loads the workflow runtime up front. It now loads when a subagent forwards an approval, sign-in, or question to its parent.
- a2c2687: `mcpChannel` can now publish the agent's own tools next to the `agent_*` tools. Set `tools: true` to list every tool the agent can run outside a conversation, with its JSON schemas, and run each `tools/call` as the route-authenticated caller. Set `agent: false` to stop serving the `agent_*` tools. Both default to what the channel served before, so existing channels do not change.
- bc45ddf: Photon iMessage now passes files people send to the agent. eve downloads each attachment from Photon by its id, since the webhook carries no bytes; a failed download reaches the agent as a short note instead of being dropped.
- 4bef05e: Approved local tools execute through eve's tool wrappers instead of AI SDK approval-history replay. Execution retains schema and authorization rechecks, concurrent siblings, the originating tool bindings, and the AI SDK's tool telemetry in the step's first attempt; approval markers are replaced by ordinary tool results before the next model call.
- 4bef05e: Pending input is withdrawn when cancellation, context clearing, or a finished workflow removes its owner. Messages behind a session-limit prompt enter a held turn once and resume after a grant without duplicate receipt, and a typed approval or budget answer no longer passes the channel context of its consumed message to the model.
- 4bef05e: The `input.requested` stream event type gains an optional `callId`. On a request relayed from a subagent or workflow tool run, it names the call in the receiving session that the request serves; the request keeps its original turn and step coordinates, and the stream stays on version 26.
- 2359e23: Remove duplicate tool call IDs, error codes, and model provider attributes from agent traces. Runtime context no longer repeats structural channel, session, step, turn, and framework identifiers; trace schema remains version 4.
  Model and activation spans now emit token counts only under `gen_ai.usage.*`; step and tool usage and cost values remain unchanged.
- 4bef05e: Added `toolCallState(conversation, callId, { streaming })` to the client and frontend bindings. Tool parts and ACP tool calls follow task outcomes rather than start receipts (an ACP task call still running when its turn fails ends as failed), withdrawn approvals render as denied, and results marked `isError` render as errors; public conversation fields and eval policy remain unchanged.
- ed98150: Add a Sign in with Vercel option to `eve add channel/web` and the terminal UI's channel picker. Setup offers eligible teams, provisions team-only authentication with production and preview credentials, and explains app limits and name conflicts.

## 0.71.3

### Patch Changes

- a8262be: When someone other than the person who asked approves a tool call, only that call now runs as the approver. Before, the approver became the caller for the rest of the turn, so later tool calls and approvals in that turn also ran with the approver's identity and credentials.
- 8ecfd4f: Show the budget prompt again when someone sends a message after pressing Stop on it. The re-raised prompt reused the earlier prompt's request id, so `eve/client`, the Web Chat template, and the dev TUI treated it as already answered and left it unanswerable.
- 8df6c83: Typing "approve" on a session budget prompt now resumes the session when you had already sent another message while the prompt was open. Before, eve joined your queued message and the approval into a single message that matched neither option, so the agent stayed blocked. The queued message now runs after the approval.
- a2453a9: `chatgpt()` now sends `serviceTier: "fast"` to the Codex backend as `priority`, the value the Codex CLI uses for Fast mode, instead of failing with `400 Unsupported service_tier: fast`.
- dcb995c: Select web search backends using the resolved model provider so dynamic models from non-Gateway providers do not receive AI Gateway tools.
- 61e20b2: Return a not-found or transient error before opening an unavailable session stream, and close streams after terminal failures.
- 77c2d3e: Include a new message in the first model step after cancelling a turn that was waiting for tool approval, instead of first replying to the cancelled call alone.
- 1066932: `eve build` keeps the named exports of the Nitro preset entry. Builds with presets such as `NITRO_PRESET=node-middleware` export `middleware` and `handleUpgrade` again instead of only `default`.
- 55d4604: Channel route handlers now receive `invokeTool(name, input, { auth })`, which runs one of the agent's tools as the given caller outside any conversation, with a sandbox that lasts for the call. Tools whose approval policy asks a person resolve to `approval-required` without running.
- 61e20b2: Fix channel `session.completed` handlers throwing when a session expires, resets, or closes between turns. The handler's `ctx.session.turn` reports the session's last turn.
- dd36ab3: Fix nested connector actions appearing as unrelated model tool calls in traces: they now carry their parent call ID and nest beneath the calling action. Action spans also retain their request start time and cover tool execution when SDK telemetry arrives first.
- 3d78c3e: The Web Chat template now shows every question a tool call asks at once. Before, when a workflow called `ctx.ask` twice in parallel, the second question replaced the first, so the first question couldn't be answered and the tool stayed blocked.

## 0.71.2

### Patch Changes

- 76e9079: Return a not-found or transient error before opening an unavailable session stream, and close streams after terminal failures.
- 52ebf7d: Discord now posts session budget prompts instead of failing on a button ID over 100 characters. Slack sends its private sign-in prompt for sign-ins that only have instructions. Teams sign-in cards show the confirmation code and instructions, Twilio texts sign-ins and their outcome, and the dev TUI labels a sign-in with its display name. Discord buttons posted before this update stop working once it's deployed.

## 0.71.1

### Patch Changes

- 28f4063: Telegram, Discord, Teams, and `chatSdkChannel` now remove a question's or approval's buttons once it's answered and show the outcome, such as `Approved` or `Answered: Saturday`. This covers pressed buttons, typed replies, and requests withdrawn when a turn is cancelled. Adapters that can't edit messages keep the original prompt.
- cdad50a: A follow-up message cancelled before its first model call now keeps its own sender as `ctx.session.auth.current`. Previously the cancelled turn reverted to the previous caller, even when the follow-up was anonymous, so `turn.cancelled` hooks saw the wrong identity.
- b842fe0: Discord buttons now answer every pending request when a turn asks more than one at once, such as two questions, two tool approvals, or a question beside an approval. Before, only the first request's buttons reached the session; pressing another request's buttons failed with "the target session was not found via continuation token".
- 440b2f2: Fix Docker sandbox template pruning so `eve dev` removes stale template images again, and drop the intermediate `eve-sandbox-dockerfile` image once its template is committed.
- 8c026ee: Sessions saved before eve 0.64 that used a sandbox no longer fail every sandbox call with `Sandbox session state belongs to provider "undefined"` or the `Session checkpoint sandbox provider state is incompatible` handoff error. A sandbox record without a provider is treated as no sandbox, so the next sandbox call starts a fresh one.
- 58a68dd: Keep MCP connections over HTTP on the `2026-07-28` protocol when the server is slow to answer `server/discover`. Previously eve gave up after 1 s and fell back to the legacy handshake, which servers that only speak the new protocol reject with `Unsupported protocol version: 2025-11-25`.
- 5919154: MCP `tools/call` requests whose arguments don't match the tool's input schema now return `structuredContent.error` with code `invalid_input`, like every other rejected call, instead of only a text message.
- 738c8de: Detect PNG, JPEG, GIF, and WebP files from their bytes in `read_file`, so images with missing or incorrect filename extensions remain viewable. Text files are always read as text, even with an image extension, and unreadable binary files now get a clear error.
- 6c2e941: Channel route handlers now receive `describe()`, which returns the agent's name, description, and the compiled tools a caller can run outside a turn, with their JSON schemas, without the inspection detail of `GET /eve/v1/info`.
- 073281c: Fix a spurious `toolResultFrom` identity warning when one tool definition is mounted under more than one name, such as the code extension's `grep` tool in its worker subagent. `toolResultFrom` now matches results from every name that definition is mounted under.
- b842fe0: Pressing a Telegram question button again after the question is answered now sends that option to the agent as a new message, as it does on other channels. Before, the press was acknowledged and dropped. Button presses also act as the person who pressed them instead of an anonymous caller.
- 12ced99: A plain-text message that answers a pending `ctx.ask()` question is now recorded as `message.received`, stamped with its delivery id, before the `input.resolved` it produces. Clients rendering from the session stream now show what the person typed, and an optimistic copy of the message reconciles instead of lingering. The answer joins the open turn like a steering message, so the turn's later events carry its delivery id too. Model history is unchanged.

## 0.71.0

### Minor Changes

- 8582a36: The `bash` tool no longer blocks on slow commands: a command still running after 30 seconds keeps running in the sandbox and returns `status: "running"` with its process group `pid`, its output so far, and an `outputDirectory` whose `stdout`, `stderr`, and `exit` files the model reads with later commands. Cancelling a turn now stops a command that has not yet returned. `BashToolOutput` now carries `status`, and `exitCode` is present only on `completed` results, so authored wrappers that read the output should check `status` first.

### Patch Changes

- de6b7e1: Memory provider tools now survive a mid-turn restart when the turn's history holds non-JSON tool results, such as dates. eve no longer snapshots history into each tool's replay state; a replayed `tools()` call receives the same `messages` the current process resolved the turn's tools with.

## 0.70.3

### Patch Changes

- 8136e50: Retry session stream opens and reconnects when Safari, iOS browsers, or Firefox reject `fetch()` with `TypeError: Load failed` or `TypeError: NetworkError when attempting to fetch resource.`, matching the existing Chrome and Node behavior.
- 69888f1: Compaction now estimates tokens from UTF-8 bytes instead of string length, so Chinese, Japanese, Korean, and other non-Latin text no longer counts at a fraction of its real cost. A large tool result in those scripts now triggers compaction before the request overflows the context window.
- 4b880a5: The packaged docs now include a Code Extension page for `eve/extensions/code`, with its latest eve-code benchmark results inlined as Markdown tables so agents reading `node_modules/eve/docs` see the numbers.
- 983c375: Answering some of several pending `ctx.ask()` or subagent questions now parks the open turn again with `turn.waiting`, as a partial answer to tool approvals already does, so clients waiting for the next rest point stop reading instead of hanging until the last answer.
- f234b51: Staged attachments are now checked against their content address before each model call. If code in the sandbox overwrote a staged file, the model gets a `FileNotFound` note instead of the replaced bytes posing as the original upload.
- 0c0c1e5: A step interrupted by a steering message now ends with `step.completed` (`finishReason: "other"`, with any usage the provider reported) before the next step starts, instead of leaving its `step.started` open.
- 3b1fe5c: Record `gen_ai.execute_tool.duration` on `execute_tool` spans, as `@ai-sdk/otel` does. Instrumentation providers also receive the tool's run time as `durationMs` on `tool.call.completed`.
- 2c3b781: `useEveAgent` no longer aborts an in-flight turn when React replays its effects during Fast Refresh or Strict Mode. Unmounting still stops the local stream.

## 0.70.2

### Patch Changes

- 43f585c: A model step that ends early, for example at the output token limit, no longer leaves its tool calls unanswered. The AI SDK does not run tools from such a step, so the next model call failed with "Tool results are missing". eve now answers each skipped call with an error, and the model can call the tool again.
- 1360a1f: Chat SDK adapters without card support, such as Photon iMessage and Linq, now show `ask_question` prompts and tool approvals with numbered options, so a person can answer by replying with an option's number or label (for example `approve` or `cancel`). Freeform questions now ask for a typed reply on every adapter instead of pointing to the eve session UI.
- 1062c92: After compaction, eve now moves an idle session to a fresh workflow run on the same deployment, so long-running sessions no longer accumulate an ever-growing workflow event log. The session keeps its ID, event stream, continuation addresses, and deadline.
- 285cbe6: A plain-text reply that answers a pending `ask_question` or `ctx.ask()` question no longer leaves its channel context behind. Before, channels that attach per-message context, such as Telegram, Discord, Teams, and Twilio, added that block to history as a separate message after the answer, and the model replied to it instead of continuing from the answer.
- f9d2071: Fix discovery of packaged extension mounts whose default exports are rewritten during compilation, and of built-in extensions mounted from inside the eve package itself.
- 1062c92: Eval sessions now have `session.compact()`, which compacts the session between turns and resolves to the compaction events through `session.waiting`, so evals no longer need raw `fetch` calls to cover compaction.
- 11e7cad: An installed extension mounted in both the root agent and a subagent now builds when its distribution has shared chunks in `dist/_chunks`. Each mount owns those chunks, so they read that mount's configuration and state instead of failing with `refers to multiple extension mounts`.
- f8ef817: Sessions from eve 0.68 and earlier now hand off to a newer deployment even when the agent or one of its extensions has since removed a `defineState` key. The removed state is dropped with a warning instead of keeping the session on its old deployment.
- bdba125: Avoid repeating the eve header when interactive `eve init` opens onboarding. Standalone init runs still print their header, and all CLI banners now use a single space between the eve wordmark and version.
- 0bf95b0: The default Slack thread status now keeps naming the latest work across model steps, including tool progress, reasoning, and long replies, instead of resetting to `Thinking...`. eve clears it while a turn waits on an approval, answer, or sign-in.
- ef1a6b9: Slack thread replies now answer pending tool approvals and `ctx.ask()` questions by what the person typed, such as `approve` or an option label. Before, eve matched the attributed `<slack_message>` envelope instead, so typed answers never resolved a choice and free-text answers included the envelope.
- 1f81fcd: Update eve's bundled Workflow SDK packages from prerelease builds to the stable 5.0.1 release family.
- 79c4379: Telegram's Approve and Cancel buttons answer a tool approval again. Since approvals started holding the turn, a button press never resumed it and the turn waited until the person typed a reply.
- 0df9bbf: Files that tools return to the model now live in the session sandbox, with only a reference in session history, so workflow state no longer re-stores image bytes on every step; each model call sends the same file, keeping it visible on later turns and the provider's prompt cache valid. Compaction now counts images at roughly what providers bill for them instead of their base64 length, and `read_file` shows PNG, JPEG, GIF, and WebP files to the model as images. Message attachments and tool files now stage under `/workspace/.eve/attachments` instead of `/workspace/attachments`, so they no longer collide with an agent's own files.
- f7b07c1: The `eve dev` TUI's approval drawer now asks the approval's own prompt, such as `Approve Deploy release?`, instead of `Approve deploy_release?` built from the raw tool name. It now matches what channels and the web client show.
- d18970c: Fix blank lines accumulating after model selection in the dev TUI under tmux. The speed marker now uses a single-column glyph so rebuild status lines do not wrap or leave a stray character below the status bar.
- 0bf95b0: The dev TUI now shows readable names for subagents and unlabeled tools, such as `subagent(worker)` for `code__worker` and `List issues` for `linear__list_issues`, using the same naming as the Slack status and task cards.
- 46f8a6e: The Twilio channel now sends `ask_question` prompts and tool approvals by SMS with numbered options, so a person can answer by replying with an option's number or label (for example `approve` or `cancel`). Previously the request was never sent and the session stayed parked.
- beb0dd1: Agents on the Vercel workflow world now write workflow events over WebSocket by default (`WORKFLOW_EVENTS_TRANSPORT=ws`). Set `WORKFLOW_EVENTS_TRANSPORT=http` to keep the HTTP transport.

## 0.70.1

### Patch Changes

- dc50f62: Hosted builds bundle faster: eve no longer re-parses its largest output chunk while adding the Node ESM compatibility banner, and Nitro no longer gzips every output file just to annotate the build log. The repeated `MISSING_CODE_SPLITTING_GROUP_DEBUG_NAME` warning also no longer appears in build logs.
  
  eve no longer depends on `gray-matter`. Frontmatter and YAML files (skills, schedules, instructions, OpenAPI specs, and `loadYaml`) now parse with js-yaml 4, whose schema cannot evaluate code, and each deployed function is about 180 kB smaller. Frontmatter fences must be `---` or `---yaml`; other languages such as `---json` or `---js` now fail with an error instead of being parsed.
- 528483f: Session turns, cancellations, and session endings run fewer durable workflow steps, so replies arrive sooner, especially for subagent sessions and sessions that do not start background work.
- a53f280: Long-lived sessions now move to newer deployments after an eve upgrade: a deployment upgrades handoff checkpoints written by eve 0.66.0 and later instead of leaving the session on its old deployment, and stops idle subagent sessions those releases kept for reuse. Refused handoffs now log why on both deployments. Callbacks from remote agents to sessions created by eve 0.66–0.68 no longer fail with `Unsupported callback kind`.
- 73242f0: In the dev TUI, `/new` now starts a fresh session, and `/reset` is an alias of `/new`. `/clear` still clears the session's model-message history in place, and now confirms with "Session context cleared" instead of disappearing without feedback.
- 6ed6253: The dev TUI no longer shows a follow-up message to a working subagent as a second subagent: it reads `Message subagent` in the transcript, the task panel keeps one entry, and the task ends with a single line. Parallel `agent` tasks are now named `subagent:2` instead of `subagent(subagent:2)`, and sibling tasks in the panel get a blank row between them when there is room.
- dd50d12: Fix three scaffolded web chat issues: links in user messages no longer blend into the chat bubble, approve/deny buttons for tool calls now show below the tool row instead of hiding inside its collapsed details, and typing in the composer or a question answer no longer zooms the page on iOS.

## 0.70.0

### Minor Changes

- ddc8e12: A connection sign-in or tool approval now holds the turn open, like a question or task: the stream emits `turn.waiting` instead of `turn.completed` and `session.waiting`, and the same turn resumes once the person acts. Every `turn.waiting` now carries `on`: `"input"` when a person must act, `"tasks"` when the turn waits on its own work. A message from that person steers the turn and cancels the pending sign-in or approval, messages from anyone else wait for the turn to end, and cancelling the turn withdraws both, so an approval no longer stays answerable after a cancel. A message sent while a session-limit prompt holds the turn waits in that turn and runs once the budget is granted. Slack's sign-in prompt gains a Cancel button.
- 9553b51: The first local subagent turn now uses its caller's trace; remote turns remain separate roots with dispatch links, and later child turns start new traces. Queries that followed local `eve.link.type=agent.dispatch` links must use `parentSpanId` or `agent.parent_run.id` and `agent.parent_call.id`; third-party spans receive the conversation ID only when they do not set one.
- 63f86de: The TUI's `--logs` and `/loglevel` modes are now `none`, `error` (default), `warn`, `debug`, and `all`, replacing the `stderr` and `sandbox` filters. Console warnings retain their severity across local server workers, stay hidden by default, and render yellow when enabled; unclassified output is shown only with `all`, in neutral styling. Complete log records now commit immediately instead of holding completed turns in the clipped live region.
- 8aca3d8: Frontend hooks and `EveAgentStore` now share one conversation client: default hooks return `ConversationState` (messages plus root turns, input requests, tasks, and agent sessions) instead of `EveMessageData`, and every snapshot exposes canonical `conversation` alongside a custom reducer's `data`. Answers to open input requests are accepted while a turn runs, `followSubagents: true` follows each agent tool's session into `conversation.agents`, a held turn stays `streaming` with `turns[turnId].waiting` set, and `EveAgentStore` adds a `client` option plus `compact()`, `clear()`, and `retire()`.

### Patch Changes

- 8aca3d8: A sign-in prompt that eve raises while checking who may answer an approval now includes its `attemptId`, so clients match the completion to that prompt instead of leaving it open.
- ddc8e12: A plain `connection_search` no longer asks the user to sign in: connections they have not authorized appear under `unavailable` with `requiresSignIn: true`, and the model signs in to one connection at a time with `connection_search({ connection, signIn: true })`. A turn waiting on several sign-ins resumes once all of them are done.
- ac77188: The build now fails when a dynamic remote agent's `auth` or `headers` uses a value declared inside the event handler. Before, eve moved the credentials to module scope anyway, so they threw at request time or silently read a same-named module value. Dynamic remote agents imported through an alias or `import * as eve` now compile their credentials too.
- 1094e52: Eval results now list the models their steps started with: `derived.models` on each session holds the distinct model ids in first-use order, and the eval result's `derived.models` merges them in session order. Only the sessions an eval created or attached are covered.
- 8aca3d8: The `eve dev` terminal UI now runs on the shared agent store: the prompt stays open while the agent works, including turns the agent starts on its own, approvals and questions open as soon as they arrive, and slash commands run immediately. `Esc` or `Ctrl+C` cancels the running turn instead of steering with queued messages, and an approval or question names the task that asked. While a sign-in is open, the turn bar names the connection it waits for, and a turn cancelled from another client puts its message back in the prompt.
- 001cc00: Tool, agent, and connection names now read as plain words in activity labels, approval prompts, and the Slack status and task card. An extension or memory namespace before `__` is dropped, and `sync_accounts` or `syncAccounts` shows as `Sync accounts`. A connection call shows as `Linear: List issues`, and its approval asks `Approve Linear: List issues?` instead of naming `connection_execute`. Agent calls read as `Researcher: Find the March incidents`. Labels set with `label.start` are unchanged.
- 8aca3d8: Keep a tool's completed result visible when an approval decision arrives after that result. The TUI no longer shows a finished workflow call as interrupted during subsequent turns.
- 4361876: Extensions mounted inside a contributed subagent can now read the enclosing extension's configuration. Previously the nested mount saw an unbound handle, so deriving its configuration from the parent extension failed with `Invalid extension config`.
- 3f6d9cf: `eve/nuxt` now shares the Next.js dev-server startup: it waits up to 180 seconds by default (configurable with the new `devServerTimeoutMs` option), ignores non-local URLs in eve's startup output, and prefixes eve's logs with `[eve:dev]`. Restarting `nuxt dev` no longer leaves eve requests proxied to a stopped dev server.
- ddc8e12: Tools and connections that share one Vercel Connect connector now ask the user to sign in once. Before, each tool that called `ctx.getToken(connect(...))` and each connection using the same connector posted its own sign-in prompt for the same grant.
- a79fca4: Task starts in the terminal UI now use ordinary tool-call styling. A bounded activity drawer above the prompt shows readable subagent labels, nested work, and the parent's current state and elapsed time. Activity remains visible above questions and approvals when screen space permits.
- 4403122: On Vercel, a remote agent's spans now carry its own session ID as `vercel.session_id` instead of the calling deployment's root session, and its local subagents carry the same ID. Agent Runs in the receiving project lists the remote agent as its own session, with its turns, subagents, and token usage. `gen_ai.conversation.id` still names the caller's conversation.
- 384af57: Session workflow steps that only publish events or update session state, such as a workflow tool's progress report, no longer store the conversation history in their Workflow step input, so their stored size stops growing with the conversation. The session handoff checkpoint changed shape, so an idle session does not move between deployments on either side of this release; its current owner keeps running it.
- ff12e85: `session.waiting`, `turn.waiting`, `session.failed`, and `session.completed` now carry `usage`, the session's running token usage and cost including what the agents it delegated to spent. Eval results expose it as `derived.usage`, per session and summed for the eval, so a delegating eval no longer reports only its own model calls.
- ddc8e12: A completed sign-in now resumes the turn as the user who started it. Before, when someone else posted in a shared thread while the sign-in was pending, the resumed turn ran as that last speaker and failed with "the service rejected the token immediately after authorization".
- ddc8e12: Slack now cleans up after a tool approval. Once it resolves, the separate tool-input post is deleted, a direct-message approval's `Waiting on approval` note in the thread shows the outcome, and the card loses its buttons even when the approval ends without a click. The `Checking whether you can respond to this approval…` notice is no longer posted, since Slack cannot remove it afterwards.
- 490ac0d: Slack no longer drops a final reply without a trace. When Slack refuses eve's default reply as too large or malformed, eve uploads it as a Markdown snippet. When a reply still isn't delivered, including when a custom renderer throws, eve posts a short notice with an error id, without the reply, and tells the model on the next message that the user never saw it. Custom renderers can opt in to the same fallbacks by posting through `postCompletedSlackReply` from `eve/channels/slack`, which tries their blocks, then native Markdown, then a snippet, using only the content they pass.
- ddc8e12: Slack now identifies a person by the app installation workspace on both messages and button clicks, as `slack:<installation team>:<user>`. Before, a Slack Connect or Enterprise Grid user could get one principal from their messages and another from approval clicks, so they were asked to sign in to the same connection again. Their principal changes once with this release, so they sign in to user-scoped connections one more time.
- 19a2b4f: Slack `onMessage` now receives only newly posted messages. Edits, deletions, and other system message events go to `onEvent`, so updating the agent's own HITL card in a DM no longer starts a stray session.
- 001cc00: Channels can now handle `step.started`, which fires before each model call in a turn. The default Slack channel uses it to replace a stale thread status when the model starts another step. The status shows `Reviewing results...` after a task finishes and `Thinking...` after a tool call. Before, `Waiting on 3 tasks...` or a finished tool's label lingered until the model streamed its next output.
- ddc8e12: Slack sign-in prompts now say which service they are for and why. The private message reads `Connect Linear: To continue, I need access to your Linear account` with a `Connect Linear` button, and a device code, when the provider issues one, appears as a short hint below the button instead of leading with `Use code … when prompted`. The thread status names who it is waiting on, as in `Waiting for @alice to connect Linear…`.
- 8aca3d8: The default message reducer gives assistant text and reasoning parts a stable `id` across streaming, completion, and replay, and keeps late-arriving participant messages ahead of their turn's response. Authorization parts match completions by `attemptId` and mark callback-backed sign-ins with `awaitsCallback`; replayed tool events no longer reopen a settled approval, and rejected tool results render as denied.
- b3fc842: Pressing a Telegram inline button for an `ask_question` question now answers it. Since `eve@0.65.0` the press was dropped and the agent kept waiting for an answer.
- e1130dd: Fix generated Web Chat service builds with root-installed pnpm dependencies, and honor Vercel services configuration during project creation instead of prompting to switch to Next.js or eve. Deployment now shows Vercel build logs in the CLI and TUI and provides a command to retrieve them after a failure.

## 0.69.0

### Minor Changes

- efa0869: `ctx.agent(name)` in a workflow tool now returns a session with that agent: `send(message, { outputSchema, signal })` returns a response whose `result()` resolves the turn's `{ data, message, status }`, and the parent stream announces each session with `agent.started`, carrying the opening call's `callId` and `turnId`, which `session.agent(started).stream()` follows. `ctx.agent(name, { message, agentId })` is removed, sessions end when the workflow run finishes, and remote agents now check a protocol version, so upgrade both deployments together.
- c8d38a8: Every agent tool is now a `serve(receive, ctx)` tool built on `ctx.agent`, so every subagent call is a resumable task: the call returns a receipt, the agent's reply arrives as a task result, and the model continues the same agent by passing `taskId` (replacing `agentId`) or stops its current turn with `task_cancel`. The `subagent.called`, `subagent.started`, `subagent.event`, and `subagent.completed` events, their hooks, the `[Agents]` note, and the `AGENT_*` errors are removed; clients, hooks, and evals read `task.started`, `task.settled`, and `agent.started` instead, and `session.agent(started).stream()` follows a child from its `agent.started` event. `task.started` carries `kind: "agent"` for an agent tool's call and `"tool"` otherwise, so `t.calledSubagent` also sees an agent call that failed before its session opened. The default message reducer behind `useEveAgent()` settles a task call's tool part from `task.settled` (output, error, or cancellation).
- 7869f50: The Chat SDK bridge's `send` now takes a message plus channel send options, and a new `respond(inputResponses, { thread })` answers pending input requests. To migrate, replace `send({ message, context }, { thread })` with `send(message, { context, thread })`, and replace `send({ inputResponses }, { thread })` with `respond(inputResponses, { thread })`. Channel send options also accept `outputSchema`, as `Session.send()` does.
  
  Telegram and Chat SDK inbound messages now go through the public channel `send()`, so route wrappers see them. A Telegram reply to a bot message that no session owns now starts a session instead of failing delivery.
- c8d38a8: `session.streamSubagent(started)` is now `session.agent(started).stream()`. `session.agent()` takes an `agent.started` event and returns a `ClientAgentSession` handle with the child's `name`, `sessionId`, and `taskId`; eval sessions get the same `session.agent(started).stream()`.
- cc14b3d: Connection tools no longer break the prompt cache. The model finds them with `connection_search` and calls them with the new `connection_execute` tool, so discovered tools are no longer added to the model's tool list. Connection names now arrive in append-only context messages instead of the system prompt. `connection_execute` returns MCP `structuredContent` or text instead of the raw MCP envelope, and stream events report each call as a nested `<connection>__<tool>` action with a new `parentCallId`. The `eve/tools/connection_search` export is removed, and both tools are reserved names that cannot be replaced or disabled.
- c8d38a8: When eve holds a turn because its tasks are still working, the stream now emits `turn.waiting` for that turn in every session, and `session.waiting` comes only after the turn really ends. In a root session, the model's text before the wait now completes as an ordinary `"stop"` message, so a person sees it right away. Child and schedule turns still report it as `"tool-calls"`, so they post once. `send().result()` and MCP `agent_get` return the final reply, not the text written before the wait.
- 1a5bc56: Approval response policies now run for Cancel as well as Approve (`response.decision` is `"approve" | "cancel"`), so a responder the policy rejects can no longer cancel someone else's request; a policy that only restricts approval should return `{ status: "allowed" }` for `cancel`. The responder moved from `responder` to `response.principal`, alongside `request.principal`.
- b34bab8: Extension configuration and durable state now belong to each logical mount, so duplicate mounts can use independent config and state. Session handoffs across this upgrade boundary are rejected in both directions, including for agents without extensions; keep each session's owning deployment available until it finishes, or start a new session on the deployment you want to use.
- efa0869: Remove background tasks: workflow tools and subagent calls now always block the turn until they settle, `defineWorkflowTool` rejects `execution`, and `taskDeliveryPolicy`, the `task_cancel` tool, `session.cancel({ tasks })`, task receipts and notifications, and `<eve-empty-delivery/>` are gone. Extensions built against earlier capability epochs must be rebuilt.
- c8d38a8: Workflow tools can define `serve(receive, ctx)` to run a resumable task: `receive()` resolves the call that started the task, then each later call the model makes with the task's `taskId`, and `ctx.reply(output)` delivers a result while the task stays available. eve adds an optional `taskId` to a `serve` tool's model input (the build fails if `inputSchema` declares its own), idle tasks don't hold the turn and are listed in the `[Tasks]` note, and `task_cancel` aborts the current work's `abortSignal` while the task stays available for its next call, as long as the body returns to `receive()` within 30 seconds. While the task serves a later call, `ctx.session` describes that call, with its turn and the auth it was admitted with, and `ctx.agents` lists the agents that call may open. A session opened with `ctx.agent` is the child in lineage and trace of the call served when it opens, and each message sent to it carries the auth of the call served when it's sent. The events a call causes, including `task.settled`, `agent.started`, and questions, carry its `callId` and `turnId`.
- 9c36b7c: Slack now shows each turn's tasks in a live task card: one message, updated in place, with a row per task that shows whether it is working or waiting on a person, and how it ended. Slack also acknowledges a mention or DM with `Thinking...` right away, even with a custom `onAppMention` or `onDirectMessage`, and clears it if the hook drops the message. While a turn waits on its tasks, the status names them. Outside DMs and private channels, the card shows a failed task as `Failed` without its error text, and a blocked task without the request's prompt. Channels can now handle `input.resolved` to learn when each question or approval ends, however it ended.
  
  `slackChannel({ events })` is replaced by `renderers`, which wrap eve's default rendering instead of replacing it; without `renderers`, eve renders with its default. Move `events: { … }` to `renderers: [{ events: { … } }]` and handlers behave as before; call the new `next` argument to keep eve's default; `next` also replaces `input.requested`'s `defaultDeliver`. A renderer can also shape the task card with `taskCard(view, next)`, whose view includes the turn's other tool calls and their input, so your own tools, such as a checklist, can appear on the card. The experimental `activity` option, the `experimental_slackActivity*` renderers, and the activity collector behind them are removed, along with the `activityObserver` field on delegated and remote-agent sessions; remote agents ignore it when an older caller still sends it.
- c09c0d6: Slack task cards and typing indicators name work more clearly. A task the agent hands to its own copy shows its brief instead of `agent: …`. Row titles and results use the first sentence, and results are cut to about 100 characters at a word boundary. The typing indicator shows the same labels as the card and says `Waiting on 3 tasks...` instead of naming one task and counting the rest. The `describeActionRequest` and `describeActionRequests` exports from `eve/channels/slack` are removed. A renderer can call `next()` for eve's default status, or read `presentation` from `actions.requested`.
- efa0869: A steering message now aborts the `ctx.abortSignal` of each `execute` workflow tool call the turn waits on, so a waited call stops early and settles with what its body returns, or `{ interrupted: true }` if the body rejects. `ctx.ask(request, { signal })` withdraws the question when the call's `abortSignal` or `signal` aborts, resolving as `cancelled` with an `input.resolved` outcome of `"cancelled"`. `sleep` and `ask_question` now stop early for a new message, and `dismissible` and the `dismissed` status are removed: a question in an `execute` call lapses when the conversation moves on, and a question asked from a `task` stays open.
- c8d38a8: A workflow tool now defines exactly one of `execute(input, ctx)` or `task(input, ctx)`. A `task` tool runs each call as a task: the model gets a receipt at once, the result arrives later in a `task.result` message, the model waits with `task_wait` or stops a task with `task_cancel`, and a turn can't end while its tasks work. `agentRouter()` and the `workflow` tool now run as tasks. The stream reports `task.started` and `task.settled` with each call's `turnId`, `turn.waiting` while `task_wait` waits, and the `taskId` on `agent.started` for a session a task opens; task results are not published as `message.received`. `session.cancel()` also stops working tasks, and `execution` now fails with a pointer to `task()`. Authored tools can no longer be named `task_wait` or `task_cancel`. Consecutive queued messages from one principal now share a turn even when their auth claims changed, and the turn runs with the latest claims.
- 315b353: `eve dev --subagents` now accepts `full`, `collapsed`, or `hidden`, and defaults to `collapsed`. `auto-collapsed` was removed because it rendered the same as `collapsed`; pass `collapsed` instead.
- efa0869: A question or sign-in from inside a running call, such as a workflow tool's `ctx.ask()`, `ask_question`, or a subagent's question or connection sign-in, no longer ends the turn: the stream emits `input.requested` or `authorization.required`, then the new `turn.waiting` event, and the turn resumes under the same `turnId`. The session you answer on now emits `input.resolved` for every subagent or workflow tool question it routes an answer to, and `send().result()` stops at `turn.waiting` only while a question is pending. The message stream version is now 26, which older eve clients reject, so upgrade them with the server.

### Patch Changes

- 0ec0381: Channel activity, such as Slack, now shows each agent task or `ctx.agent` session as its own row under the call that opened it. The row settles as completed, failed, or cancelled when the agent's first turn ends, and a turn cancelled while it waits for an answer, including the caller's own, now settles as cancelled unless its own approval or sign-in can still be answered. Before, a local agent's activity merged into the caller's row and marked it done early, a remote agent's row stayed running until the caller's turn ended, and a later message to a remote agent, such as continuing its task by `taskId`, failed while activity was on. Later turns of the same session, such as a second `send` or a task continued by `taskId`, still appear under its first row.
- c8d38a8: A message sent to an agent task by `taskId` just as the agent's turn ends now reaches the agent and gets the reply of the turn that read it. Before, the message could be settled with the earlier turn's reply without the agent ever seeing it, and a message sent just after a `task_cancel` could be left unanswered.
- c8d38a8: Correcting an agent by `taskId` while it works now gets the agent's corrected reply, and a correction sent during the agent's first turn joins that turn instead of waiting for it to end. Before, a message the agent read only after its turn ended was answered with the earlier turn's reply, and the corrected reply was lost, which could leave the caller's turn waiting forever. The same applies to `ctx.agent(name).send()`: a response resolves with the result of the turn that read its message.
- bbbf9fc: `agent.started` hooks keep the session state and sandbox changes they make. A child session that opens while the parent's model is generating appears on the parent stream when that model step ends.
- c8d38a8: A `ctx.agent` turn that fails now reports why: `result()` returns `error.message` alongside `status: "failed"`. Agent tasks and `workflow` program calls include that reason in their failure, so the parent sees the agent's error instead of "The agent's session ended."
- 66f295e: Approved tools now execute correctly when memory recall and dynamic user instructions run during approval resume.
- efa0869: A `ctx.ask()` question now resolves the way the session decided it: an answer that reached the session before its withdrawal resolves the ask as `answered`, even after the signal aborted, so `ask_question` and the channel never disagree. Cancelling a `task()` also reports its pending questions `cancelled`, and question `requestId`s are now `<runId>-ask-<n>` instead of an internal hook token.
- a402836: `authorization.required` and `authorization.completed` events now include `principalId`, the session principal who started the sign-in, using the same value as `responderPrincipalId` on approval events. Candidate sign-in events also now include their `attemptId`.
- e9dd418: Add an optional `fallback` model to `auto` model routing. When the evaluation model fails, eve now uses the configured fallback for the rest of the turn while preserving cancellation behavior.
- c8d38a8: Cancelling a turn no longer erases the tool calls it was waiting on from the model's history. Each one stays, answered as cancelled, so in the next turn the model sees that the work was started and stopped instead of redoing a request that looks unanswered.
- ce14b1e: `defineChannel` event handlers can now subscribe to `step.completed`, the same event hooks receive when a model step finishes.
- cd3f263: Include channel kind and origin on agent step spans so traces can be classified while a turn is still running or waiting for input.
- aa73bcb: Trace viewers now use the GenAI system-instructions attribute instead of recording a duplicate system prompt attribute.
- 4902e93: The `eve` CLI now finishes writing stdout and stderr before it exits. A parent process that reads large output through a pipe, such as `eve info --json` for an agent with many tool schemas, now receives the complete output instead of output cut off partway through.
- f0a9ee1: The Datadog reporter now records eval content by default and reuses one dataset across runs, so experiments can be compared in Datadog.
- 47c2844: eve now defaults to `openai/gpt-6-luna-fast` with high reasoning when no model is configured, including newly initialized agents; explicit model and reasoning selections remain unchanged. The terminal UI shows compact model labels with dot-separated reasoning and a `⚡︎` speed marker in place of a trailing `-fast` suffix.
- a9da46c: Delegated agents again share and count against the parent's session token and cost budgets: agent tasks started in the same model step split the parent's remaining quota, and delegated usage, including remote agents and nested subagents, counts toward the parent's `maxInputTokensPerSession`, `maxOutputTokensPerSession`, and `maxTokenCostUsdPerSession` and the usage the parent reports. An agent task's usage counts with each reply and when a cancelled turn ends; other workflow tools' `ctx.agent` usage counts when the tool replies or finishes.
- 8149c72: The Braintrust and Datadog reporters now report one score per assertion name, the lowest, instead of numbering repeats like `judge_boolean_2`.
- 4b195e9: Add `eve/server`, whose `sessions.attach(sessionId).stream({ startIndex, follow, signal })` reads a session's durable event stream in process from hooks, tools, schedules, and channel routes, with the same shape as the client and no HTTP round trip.
- 21e11d0: `eve dev` now reaches a ready server about 40% sooner. The bundled self-modification extension no longer re-bundles eve's internals for each module it loads, and dev builds no longer re-parse large output chunks. Installing eve also no longer reports `npm audit` advisories for `undici`, which is now 8.10.2.
- e0dd11e: Fix imports of `eve/extensions/code/sandbox` from ES module consumers when bundled Connect dependencies include CommonJS code.
- 0afae69: Restore completed-turn memory capture by providing memory providers with the settled conversation history.
- f9c785f: When a target deployment cannot read the session checkpoint version, validation returns incompatibility instead of throwing so Workflow no longer retries the step. The turn is processed on the current owner immediately.
  
  Owners running this eve build remember every deployment that reported incompatibility and skip handoff to those targets for later turns in the same run. Sessions whose owner workflow started on an older build still attempt handoff each turn, but each attempt no longer triggers validation retries on the target.
- 5181b14: Approval response policies now receive `request.principal`, the person whose turn requested the call, so a policy can let only that person approve it in a shared conversation. It is `null` when the caller was unauthenticated or anonymous.
- 7869f50: Inbound Slack messages now go through the public `from(address).send()`, so a route wrapper that replaces `send` sees every inbound message and receives delivery failures as errors. Channel `send()` also forwards its `state` option to the `deliver` hook as `payload.state` on every delivery, as `respond()` already did.
- 7869f50: `eve info --json` now includes `toolInputSchemas`: each static tool's input schema, for the root agent and each declared subagent, in the form eve sends to the model. Subagent entries are keyed by their path from the root agent, such as `forecaster/reviewer`, so nested subagents that share a name each get their own entry. `eve/tools` also exports `serializeModelInputSchema(schema)`, which returns that JSON Schema for any tool input schema, so checks no longer need to read `.eve/` build output.
- 7869f50: `eve/schedules` now exports `isScheduleAuth(auth)`, which returns `true` for the app principal that schedules pass as `appAuth`. Use it to tell the agent's own scheduled work from a user's turn without copying eve's internal principal values.
- e6c90d0: Keep slash-command suggestions visible after a command name is fully typed, so the matching command and its description remain visible alongside any inline argument hint.
- 7a33f37: Isolate extension module instances and configuration per logical mount, including directory overrides and their subagents, while preserving asset imports and extension-owned dependencies. Durable extension state still uses package-scoped keys.
- 0e0fa1b: Record canonical logical mount identities in compiled extension metadata and contribution ownership. Flat and directory mounts share an identity, while mounts in different subagents retain distinct paths; this does not yet change extension configuration or state isolation.
- c8d38a8: A `serve` task's `ctx.reply()` that answers several calls, such as an agent's reply to a message and its correction, now settles them together: `task_wait` no longer reports the task as both done and still working, and the model receives the reply once instead of once per call. Each call still gets its own `task.settled` event.
- c8d38a8: A model response that mixes AI Gateway `web_search` results with local tool calls such as `web_fetch` no longer breaks the next model call. eve kept a local call ahead of a later search result, so Anthropic rejected the history with "`tool_use` ids were found without `tool_result` blocks" and the turn failed.
- e0ad9a0: Agents using AI Gateway web search no longer claim on the next turn that they answered before searching. When a reply continues after a search result in the same model call, eve now stores that text as its own assistant message, so AI Gateway replays it after the result instead of before the search.
- cd13d12: The initial `eve dev` composer now suggests concrete changes you can ask your agent to make, based on its instructions and capabilities. Fresh `eve init` agents get the customization hint even when scaffolded channels expose workflow webhook routes; agents with an added channel keep the minimal “Send a message…” placeholder.
- 631122f: The `eve dev` terminal UI now hides Workflow SDK output such as `[workflow-sdk]` lines unless `/loglevel all` is on; the diagnostic log still records every line. eve also no longer warns with "Step execution already in flight in this process" when a queued step delivery loses a normal race with a new inline step.
- 23dc0da: A remote agent on this release now serves callers on eve 0.66 through 0.68 instead of rejecting them with `REMOTE_AGENT_PROTOCOL_MISMATCH`, so you can upgrade remote agents before the deployments that call them. Those callers' turns, results, follow-ups, and resets work as before, and the remote agent's tool approvals and sign-in requests still reach the caller and accept its answers.
- b0b975b: Remote subagents inherit the parent's human-input capability and forward questions and authorization requests through the parent channel, including concurrent workflow questions. Trusted remote receivers can read the replay-stable invocation operation ID in `onMessage`.
- e005932: Traces no longer give each `ctx.agent()` call in a workflow tool its own `agent.action` caller span, and a workflow tool that calls agents stays an `agent.action` span instead of becoming `invoke_workflow <tool>` with `gen_ai.workflow.name`. Sessions opened with `ctx.agent()` now link to the calling tool's `agent.action` span, and their usage no longer appears on a separate caller span; it still counts toward the parent session's usage.
- ba96305: Include provider-reported `costUsd` alongside token counts on terminal subagent action instrumentation events and spans.
- 7e4ceb8: The self-modification `registry_add` tool no longer pauses for approval before installing an official registry item. It now refuses items that would replace the self-modification subagent's own mount, and `search_registry` hides them.
- cd8fb87: The self-modification subagent no longer tries to install `eve/self-modification` when asked to change the agent's own instructions. To change the subagent's own model or reasoning, it now creates or edits `agent/extensions/self-modification/extension.ts` directly.
- e167dd3: `ctx.reply()` in a `serve` workflow tool now withdraws the `ctx.ask()` questions still pending for the calls it settles, so they resolve as `cancelled` and channels stop offering them. Before, such a question stayed pending after its call had a result: it kept steering from interrupting a model step and could take the person's next plain message as its answer.
- 99b4166: Session workflow steps now return only the session state they changed, and the workflow applies that change to the state it passed in. Each step used to return a full copy of the session, so stored step output and the data a workflow replay reads grew with conversation length on every step; they now grow only with what each step changes.
- 138e3b1: The Shopify integration setup now scaffolds a UCP agent profile for protocol version `2026-08-25`, with `spec` and `schema` declared on every capability.
- 8d6cd3e: Slack now sends sign-in challenges and approval feedback privately to the Slack user behind the event's principal, not to whoever spoke last in the thread. Channel state replaces `approvalResponderUsers` and `pendingApprovalCandidateUsers` with a single `slackUsersByPrincipal` map.
- 7869f50: `eve/channels/slack` now exports `renderInputRequestBlocks`, `deriveHitlResponse`, and `HITL_ACTION_PREFIX`, with the `SlackHitlAction`, `DerivedHitlResponse`, and `SlackHitlRoute` types. Apps can render eve's HITL Block Kit controls and decode clicks on them without importing from eve's build output.
- 79fa2aa: `task.settled` for a cancelled call now carries `cancel.reason`: `"task_cancel"` when the model called `task_cancel`, `"turn_cancelled"` when someone cancelled the turn, or `"turn_ended"` when the turn ended while the task still worked. The Slack task card uses it: a task the model cancelled now shows a success check and `Stopped early since it was no longer needed`, and other stopped tasks say why, such as `Stopped by request` or `Stopped when the turn ended`.
- ce19751: The Slack task card now shows how long each task took, as in `Done in 1m 14s: Found three incidents.` or `Failed after 3m`, and the finished plan title includes the turn's total time. A plan whose tasks are all subagent or remote agent calls names them, as in `Asking researcher and reviewer` or `Waiting on reviewer · 1 of 2 tasks done`. The card also keeps one `block_id` for the whole turn, so rows a reader expanded can stay open as the card updates. When a turn you keep messaging starts new tasks after its earlier ones settled, eve marks the earlier card finished and posts a new card instead of updating the old one further up the thread.
- 47c2844: Clarify that `task_wait` should be called sparingly, only to deliberately withhold a user-facing reply while waiting for a task result. Tasks keep running and their results reach the model without an explicit wait.
- 7869f50: Spreading a channel into a new object with replaced routes, such as `{ ...slackChannel(), routes }`, now keeps its build metadata, so the Slack app manifest and Vercel Connect credentials still reach the build. The custom channels docs now describe wrapping an existing channel's routes as supported.
- e5d45dd: A message that steers a turn right after a tool call, such as a question sent while a task works, now gets answered on Anthropic models. Before, the message reached the model in the same turn as the tool results, and Claude often treated it as tool output and kept waiting on its tasks without replying.
- e0ad9a0: A message that interrupts a waiting tool call, such as a `sleep` or `task_wait`, no longer also interrupts the step that reads it. The stream no longer emits a stray `step.started` with no model call before the step that answers the message.
- c8d38a8: Channel activity, such as Slack's activity message, now shows a call to a task as running from its receipt until the task settles, then marks it completed, failed, or cancelled. Before, the receipt marked the call done as soon as the task started.
- c8d38a8: The task system prompt now tells the model it can reply before a task's result when it doesn't need the result yet. Its turn stays open and it gets the result when the task finishes, so a person who says there's no rush gets a reply right away. A question asked while tasks work is now answered before the model waits again.
- 67ae5b5: A question or approval that a task run or workflow tool call relays, from its own `ctx.ask()` or from a session it opened with `ctx.agent`, now emits `input.resolved` with `outcome: "cancelled"` when that run finishes before anyone answers. Every question or approval a session relays does the same when the turn is cancelled. Previously these requests were dropped silently or left in place, so channels and `useEveAgent` UIs kept offering them even though no answer could reach anyone.
- 7869f50: `task.settled` events now carry the task's tool `name` and `kind`, the same values as on the call's `task.started`, so clients and hooks can label a settled task without tracking its start. Events recorded by earlier versions omit both fields.
- ce14b1e: Models now get clearer task guidance: call `task_wait` when there's nothing to say until a result arrives, reply when the person should hear something first, and in child and schedule sessions wait instead of replying. `task_wait` takes `timeoutSeconds` instead of `timeout` in milliseconds, `task_cancel` answers in plain text, and receipts and failed agent results tell the model what happens next.
- 50afc41: Allow `eve remote info` to inspect deployments that report retired kernel-effect options, marking those options as unrecognized instead of rejecting the agent-info response.
- ed2c04b: `ToolContext` now exposes `messages`, the model input for the step that requested the call, so tools can evaluate the conversation that led to them without recording it separately. It matches the `ctx.messages` dynamic resolvers receive at `step.started`.
- 5a5561a: Tools can now end a turn without a reply. Set `endsTurn: true` on a `defineTool` tool whose action is the whole answer, such as a reaction: once every call in the model's step succeeds, the turn completes with no final message, so channels and schedule sends post nothing. With `true`, eve appends a sentence to the tool's model-facing description saying the call ends the turn; pass a function instead to decide from the `execute` output. The new opt-in `no_reply` tool (`eve add tool/no_reply`, or `noReply()` from `eve/tools/no_reply`) uses it to let the agent stay quiet, for example when a scheduled check finds nothing to report. Slack now clears its thread status when a turn completes.
- f442363: System instructions now remain available in traces when JSON encoding would otherwise push them over the span attribute size limit.
- d09e381: The `eve dev` TUI now labels the self-modification subagent as `agent editor` instead of its raw tool name, `self-modification__agent`, and the turn bar reads "Modifying your agent" while it works.
- 315b353: The `eve dev` terminal UI now shows each task, such as a subagent call, as one line when it starts and one when it finishes, fails, or is stopped, with a panel above the prompt showing what every working task is doing. The transcript no longer jumps or rewrites while tasks work, the model's own `task_wait` and `task_cancel` calls no longer appear in the terminal UI or Slack typing indicators, and tools with a `label` show it instead of their raw arguments.
- e0ad9a0: The `eve dev` terminal UI now shows text the model writes after a provider-executed tool such as web search in the same model call. Before, the answer after a search was dropped from the transcript even though the agent sent it.
- bb70743: Workflow tools now wait for approval before starting, and calls denied by a person or policy never run. An approved workflow starts when it is approved.
- efa0869: A workflow tool's `action.partial` updates now reach the channel adapter, stream-event hooks, and instrumentation, like the events a turn publishes, and the `input.resolved` a session emits when a question raised inside a call is answered or withdrawn now reaches the channel adapter and stream-event hooks. Both were previously written only to the session stream.

## 0.68.0

### Minor Changes

- 52a18ac: Computer use moves out of `eve/extensions/code` into its own built-in extension, `eve/computer-use`. Mounting the code extension no longer adds `computer_use`, so agents without a desktop stop sending its schema on every request. Agents that use computer use should mount `eve/computer-use` next to the code extension; mounted as `agent/extensions/computer-use.ts`, the tool is named `computer-use__computer_use`.
  
  The sandbox helpers are now exported from `eve/computer-use/sandbox` and the tool from `eve/computer-use/tools`. The old `eve/extensions/code/sandbox` and `eve/extensions/code/tools` exports still work but are deprecated.
- 2cfcecc: A stream-event hook that throws no longer fails the turn or session. eve logs the failure with the hook and event identifiers, runs the remaining subscribers, and continues execution, including for `turn.started` and `step.started` hooks, which previously ended the turn with `EVENT_HANDLER_FAILED`.

### Patch Changes

- 2998dc1: Turn-scoped dynamic tools now restore their durable callbacks when a turn resumes in a different process, so tools resolved at `turn.started` remain callable throughout the turn.
- 1cfe7e7: Include the authenticated responder identity in answered workflow-tool `ctx.ask()` responses.
- 0ac01f6: Local development leaves previous invocations' workflows dormant by default. `eve dev --resume` attempts to recover runs with valid retained snapshots even when framework or authored workflow sources changed; replay can fail after executing work. Missing snapshots are cancelled, while runs with malformed generation metadata remain stored and dormant. Requests addressed to dormant conversations fail instead of appearing accepted without a response.
- cb5478f: Tools resolved through `defineDynamic` now emit their `label.start`, `label.delta`, and `label.complete` presentation on `actions.requested` and `action.result`, matching static tools.
- c94736a: Filter `/model` reasoning choices to the selected model's supported effort levels from the AI Gateway catalog.
- e590bd7: Record provider-call retries as distinct model-call spans and terminalize failed provider attempts.
- 2cfcecc: Hooks can call `ctx.cancel()` to cancel the running turn after the remaining subscribers for the event run. The turn then settles like `session.cancel()`, with `turn.cancelled` followed by `session.waiting`.
- e574dd3: MCP tools found through `connection_search` now pass the model only their result's `content`, not the full MCP result with its duplicated `structuredContent`, so history grows about half as fast on MCP-heavy sessions.
- c004ac8: `eve dev` now cancels unfinished local Workflow runs whose development snapshots are gone, instead of repeatedly reporting them as startup errors. Runs with retained snapshots still recover across restarts, and cancelled runs record why they can no longer resume.
- dabb8bd: Web Chat's Vercel services setup no longer requires linking a Vercel project. Use `pnpm dev:all` to run the service graph locally; it uses linked project settings when available.
- 7ed1d70: `gh-signed-commit` in `eve/extensions/code` now commits staged files larger than 1 MiB, such as monorepo lockfiles, instead of failing with `spawnSync git ENOBUFS`.
- d6f5f04: Update the generated Web Chat app from Next.js 16.3.0-preview.6 to 16.3.6.

## 0.67.2

### Patch Changes

- 03d1f42: Internal cleanup: helpers that only tests used are moved out of the published runtime or removed, and internal modules no longer export symbols used only in their own file. There is no user-visible change.
- 03d1f42: Cancelling a turn no longer logs "tool execution failed" at error level for the tool that was running. Real tool failures are still logged.
- 03d1f42: Remove more unused internal modules and helpers from the `eve` package. This is internal cleanup with no user-visible behavior change.
- a6ae201: Parallel tool calls from subagents that share a sandbox no longer race to start it. In one process they now wait for a single start, and a Docker sandbox that loses the container name race to another process attaches to the winner's container instead of failing with `Conflict. The container name ... is already in use`.
- 213ba9b: Upgrade the bundled Workflow SDK to `@workflow/core` 5.0.0-beta.57 and the matching `@workflow/errors`, `@workflow/world`, `@workflow/world-local`, and `@workflow/world-vercel` beta releases.

## 0.67.1

### Patch Changes

- aaea9b6: Send the Agent Runs conversation ID as the AI Gateway session ID for model and compaction calls, so Gateway generations from one conversation can be grouped together. Preserve an explicitly configured Gateway session ID.
- 16e2913: eve no longer prints bundler warnings that come only from dependency code when it bundles authored modules, development generations, and workflow code, matching the production server build. Warnings from your own code and unresolved imports still print, and an unresolved import inside a workflow dependency still fails the build.
- 16e2913: Remove unused internal helpers from the `eve` package. This is internal cleanup with no user-visible behavior change.
- 8cac212: Fix `useEveAgent({ resume: true })` crashing with React error #185 ("Maximum update depth exceeded") when a saved session replays more than ~50 events. The store now publishes once after catch-up instead of once per replayed event.

## 0.67.0

### Minor Changes

- 04b6464: Simplify the CLI around explicit local and remote agent workflows. Use `eve remote` to connect to, invoke, or inspect an existing agent; `eve dev` now starts only local development.
  
  Replace `eve dev <url>` with `eve remote connect <url>`, and `eve invoke` with `eve remote invoke <url>`. Replace `eve set --model` and `eve set --reasoning` with `eve set model [model] [--reasoning <effort>]`.
- f9addc3: Remove the `conversation` / `task` run mode. Every session now parks after each turn instead of ending, including markdown schedules and MCP `agent_start` invocations. Sessions that cannot request input, such as markdown schedules, still fail when a tool needs approval. `agent_get` reports `completed` once the turn settles, and a recoverable model failure fails only that turn. The `mode` option is gone from `ChannelAddress` and Chat SDK `send(...)` options, as well as from audience and trace-policy inputs. The eve HTTP channel now ignores a `mode` field on session creation. `outputSchema` is removed from `defineAgent`, `defineRemoteAgent`, `defineWorkspaceAgent`, dynamic subagent configs, agent info, the model-facing subagent and `agentRouter()` tool inputs, MCP `agent_start`, and channel `from(address).send()` / `respond()` options; request structured output per turn through the session API or `ctx.agent()`.

### Patch Changes

- bd71df9: Finish refused approval-response deliveries without leaving clients streaming, and let the dev TUI retry refused approvals. The default reducer now keeps approval, question, and session-limit prompts pending until server confirmation; frontends should disable response controls while the store is `submitted`, `streaming`, or `resuming` instead of relying on the prompt disappearing immediately.
- 0b49e3f: Define the versioned internal snapshot used to hand compiled external resource requirements to build integrations.
- e7d2057: Await instrumentation setup before loading server dependencies in development and production, so OpenTelemetry can instrument external packages such as `pg`.
- e5147e7: Fix project discovery for directories named `agent` that contain their own project manifest. Nested and flat projects now resolve within that directory instead of being assigned to an ancestor or failing because the ancestor has no agent files.
- a58fa96: Run parent stream-event hooks after publishing proxied input requests, authorization events, and their completion/waiting events. Hooks receive the parent context and the published event ID.
- 3a1892d: Add a copy button to the deployment home page so you can copy the `eve dev <url>` command with one click instead of selecting it by hand.
- 5b5f746: MCP connection calls now carry OpenTelemetry context in MCP metadata and add MCP semantic attributes to their tool traces. Tool payload capture continues to follow the configured trace content policy.
- c685f5e: Give memory compaction callbacks a step-specific operation ID so multiple compactions in one turn can return refreshed recall results.
- cd82f57: Compile Connect-backed channels and connections into a generic external-resource snapshot, then delegate final manifest creation to the installed @vercel/connect compiler.
- 32cd5b9: Preserve optional function-tool inputs by explicitly disabling provider strict mode. This prevents OpenAI Responses from implicitly requiring optional fields in authored and connection tool schemas.
- 0cd4239: Limit `/eve/v1/info` model provider options to the priority tier indicator. Other provider options no longer appear in the inspection response, so credentials stored under unexpected keys cannot be exposed there.
- b21efb3: Prevent parent-agent steering text from resolving a delegated child's pending `ctx.ask()` question. Human-facing parent sessions continue to proxy plain-text and structured answers to children by request ID.
- 8c8ef08: Keep inbound Slack link previews alongside the sender's message even when the link has surrounding text. Previously, shorter previews could be dropped when the message included a question or comment.
- 3b6549c: Render terminal approvals and questions in drawers, and simplify the completed-turn stats line.
- 83c5fe2: Restore turn-scoped dynamic connections before authorizing approval responses, including after a cold start. Connection response policies now run instead of failing because their callbacks are unavailable; missing tools or changed connection identities fail explicitly rather than replaying against a replacement connection.
- 01cb6b4: Fix compiling agents on Windows when a mounted extension contributes a subagent. Each subagent's workspace resources now live in one URL-encoded directory under `.eve/compile/workspace-resources/`, so ids that contain `:` no longer produce invalid Windows paths.

## 0.66.3

### Patch Changes

- 15ad358: Allow empty-response recovery to request fresh reads when earlier tool results are stale, while continuing to warn against repeating completed writes and other side effects.
- faab713: `eve dev` now uses a single `*` marker for completed slash commands and excludes picker and drawer commands, including `/loglevel`, from input history. Setup failures keep their invocation visible, and failed registry installs no longer expose installer output in TUI diagnostics.
- 0aad786: `slackChannel` and `callSlackApi` accept an `api` option, `{ apiBaseUrl?, fileBaseUrl?, fetch? }`, that sends Slack Web API calls and attachment downloads to another host. `fileBaseUrl` defaults to `apiBaseUrl`, `fetch` is called only for URLs on those hosts, each base must be an absolute http or https URL with no query string or fragment, and omitting `api` keeps `https://slack.com/api/` and the global `fetch`.
- faab713: Keep setup drawer status content inside its temporary surface, and use the same model-login connection catalog for TUI completion and command handling.
- e148d8f: Upgrade the Workflow SDK beta packages and mark new session handoffs as protocol version 2. Handoffs without a version remain compatible as version 1, so future forced hook claims can be limited to sessions whose previous owner supports them.

## 0.66.2

### Patch Changes

- 306f2ce: Configure 100% Vercel trace sampling across all environments when `eve deploy` creates a new project, with `--no-trace-sampling` to opt out.
- fdf1364: Ignore JavaScript and TypeScript `*.test.*`/`*.spec.*` modules and `__tests__/` directories during agent discovery.
- 8565550: Fix `auto()` model selection when a turn resumes after a question or tool approval.

## 0.66.1

### Patch Changes

- 055f1d1: `eve build` and `withEve` during `next build` now build mounted, source-backed workspace extensions before compiling the agent, as `eve dev` already does. Production builds no longer fail when a package manager skips the extension's `prepare` script, such as on a no-op install with a restored `node_modules` cache. An extension whose distribution is already current is not rebuilt, and a failed extension build names the package and the command to run.
- faacecf: Follow a delegated child's activity from a client with `session.streamSubagent(called, options?)`. Pass a `subagent.called` event from that session. The client reads its `childStreamPath` with the session's host and credentials, so a remote child streams through the parent deployment's proxy route, and the child's cursor stays separate from the parent's. Eval sessions expose the same method with the eval client's credentials.
- a490d88: `eveChannel({ trustedForwarders })` now receives what the forwarder asserts as a second argument. `assertion.principal` holds the stamped `current` and `initiator` contexts the forwarder asserts, so a receiver can limit a trusted forwarder to the identities it may speak for instead of accepting any principal it asserts.
- 6e568dc: Allow Web Chat to scaffold as a peer application for standalone agents and agent workspaces, with explicit Next.js or Vercel services hosting. `withEve()` from `eve/next` can discover either project layout from an explicit `eveRoot`, so the peer application does not need to repeat agent paths.
- d8ddf0d: Add bounded, conversation-scoped trace analysis to self-modification, with filtered search, compact timelines, and batched span payload inspection.
- d6fc658: Keep a delegated agent task open when its model turn yields while background work started in that turn is still running. Deliver the final result after that work finishes, including usage accumulated across the yielded turns, instead of reporting the interim reply as completion.
  
  Propagate task cancellation to a yielded child's nested background work for self, local, and remote delegation, without waking the cancelled child on its nested task notifications. Preserve cancellation across replay and session handoff.
  
  Fail an unanswered delegated task when its yielded child session ends, and preserve the unreported usage in that terminal result.
- 650b309: Use a quieter selected-row treatment and temporary drawer for interactive setup flows in the development TUI. `/add`, `/login`, and `/deploy` now emphasize the focused option with type weight instead of a caret, keep controls below the drawer, and `/login` supports inline connection completion such as `/login openai-api-key`.
- d6fc658: Keep durable MCP invocations open for pending background subagents so clients receive the delegated result.

## 0.66.0

### Minor Changes

- da906b6: Breaking: `ctx.getSkill()` and the `SkillHandle` and `SkillFile` types from `eve/skills` are removed. The model still reads skill supporting files with its sandbox tools; if your own tool or hook code needs that data, import it from a module in `lib/` instead. Existing extension builds keep loading unless they call `ctx.getSkill()`.
- ee286fe: Pass a configured sandbox environment to `ctx.getSandbox(environment)` to preserve its provider-specific session capabilities in the returned eve sandbox handle. The common `SandboxSession` no longer exposes optional `setNetworkPolicy`; use the configured environment when accessing that capability.

### Patch Changes

- c541dec: Leave temperature at the model provider's default when generating compaction summaries so providers that reject explicit sampling parameters can compact normally.
- 1b6366f: Tolerate concurrent Docker sandbox template publication when another Eve application publishes the same deterministic image first.
- d50a774: Add the `eve/extensions/code` built-in extension for coding agents: mount it with `import code from "eve/extensions/code"` to get `apply_patch`, `gh`, `grep`, computer use, coding skills, and a read-only worker subagent. Sandbox, tool, and PR-watch helpers are exported from `eve/extensions/code/sandbox`, `eve/extensions/code/tools`, and `eve/extensions/code/prwatch`.
- 23dda94: `subagent.called` and `subagent.completed` hooks can now call `ctx.getSandbox()` for the parent session, and sandbox changes they make are kept for the parent's next turn.
- 5132625: Add inline, keyboard-navigable catalog completions for `/model` and `/add` in the development TUI.
- 92505dd: Fix `Cannot read properties of undefined (reading 'push')` failures in turns with MCP tools such as Notion, and with the file-memory tools, when an app installs a different Zod version than eve bundles. Tool schemas now reach the AI SDK only as JSON Schema, MCP and other JSON Schema tools are advertised exactly as published and validated with a standard JSON Schema validator, and the `*_INPUT_SCHEMA` and `*_OUTPUT_SCHEMA` constants from `eve/tools/*` are JSON Schema-backed Standard Schemas instead of Zod objects.
  
  eve now ships a single private copy of Zod instead of bundling several. `eve/client` no longer exports `AgentInfoResultSchema`, `HealthResultSchema`, `inputOptionSchema`, `inputRequestKindSchema`, `inputRequestSchema`, or `inputResponseSchema`, and `eve/self-modification` no longer exports `selfModificationConfigSchema`; use the exported types together with `isInputRequest`, `isInputResponse`, and `parseInputResponse`.
- 136d339: Load optional sandbox provider packages consistently from the application during preparation, start, and resume. Providers installed automatically by `eve dev` can now be used immediately without restarting the development server.
- da906b6: Dynamic skills no longer start a sandbox to announce or load instructions. Skills that return supporting files are written only when their contents or sandbox change, and a changed package replaces its previous files instead of leaving stale ones behind.
- 09fed04: The Slack channel's `views.open` and answered-card `chat.update` now go through the channel's own Slack API transport. Slack sees the same calls, and a `views.open` that fails after Slack responds is still logged and acknowledged.
  
  A failed `views.open` is now logged as `Slack views.open failed` with the error attached, where it was `Slack views.open returned non-2xx` with a `status` field. Alerts or log queries keyed on either need updating.

## 0.65.0

### Minor Changes

- 60998d6: Remove the `todo` tool, its `eve/tools/todo` export, and the dev TUI todo panel; delete any `agent/tools/todo.ts`, including one that exports `disableTool()`, which now fails the build because there is no default `todo` tool to disable. Compaction no longer resets `write_file` read tracking, so a file read before compaction can be overwritten without re-reading it; stale-read detection still rejects the write if the file changed since that read.
  
  `ask_question` is no longer a default tool and is now an ordinary workflow tool built on `ctx.ask()`. Add it with `eve add tool/ask_question`, or change an existing `agent/tools/ask_question.ts` to `import { askQuestion } from "eve/tools/ask_question"; export default askQuestion();`. The model now asks one `question` with up to three `{ label, description }` options, can always receive a free-text answer, and gets back `{ status: "answered", answer }` with the chosen label or the user's words. In sessions that cannot request input, the tool is still available and returns `{ status: "unavailable" }`. If you disabled `ask_question` with `disableTool()`, delete that file; it now fails the build for the same reason.
  
  `ctx.ask()` now resolves to `{ status: "answered", optionId?, text? }`, `{ status: "dismissed" }`, or `{ status: "unavailable" }`; check `status` before reading `optionId`. It returns `unavailable` immediately when the session cannot request input. A plain-text message answers a blocking tool's `ctx.ask()` question when it is the only pending question and the message matches an option or the question allows free text. Pass `dismissible: true` to resolve the question as `dismissed` when the user sends an unrelated message instead. An `ask_question` request's `requestId` is no longer its tool call ID; use `action.callId` to relate a request to its tool call.

### Patch Changes

- 155d24a: Make the bundled self-modification subagent scaffold an authored mount before changing its model, reasoning, or policy.
- 155d24a: `eve dev` now mounts bundled development extensions by default, including the local self-modification subagent. Pass `--no-default-extensions` to run without them; production bundles do not initialize these development-only mounts.
- ebab950: Fix subagent delegation failing with `Context key "eve.sandbox" is not set` when the parent has dynamic skills. Skill announcements are rebuilt at model preparation boundaries, so subagent notifications no longer require sandbox access.
- d2ed49e: Exclude lazy development sandbox preparation and its transitive dependencies from every production server bundle, including self-hosted builds without a Vercel preset.
- f945b80: Stop vendoring the unused `@workflow/builders` directive utilities into the published package.
- a3b795b: Export an `errored` flag on eval assertion results so scorer failures can be distinguished from legitimate zero scores.

## 0.64.1

### Patch Changes

- b49a598: Restore the active eve context while session-scoped dynamic tools are recovered, so resolvers that read durable state keep their callbacks after a resumed session.
- 867a6ad: Prepare pnpm's optional-dependency policy before automatically installing just-bash during development, avoiding startup failures on unapproved native codec builds. Existing package-specific build decisions are preserved.
- 867a6ad: Pin automatic microsandbox installs and manual installation guidance to the supported version so a new development server does not install an incompatible release.
- 3e2bf95: Fix background workflow tools in workspace agents to use app-relative workflow IDs so dispatch matches the registered workflow.
- 070525e: Defer sandbox environment preparation during development until the first sandbox access, so startup and rebuilds no longer wait for optional engine installation. First access prepares all environments in that compiled generation, with heartbeat-backed coordination that recovers after a development worker crash; production builds still prepare eagerly.
- 867a6ad: Serialize automatic sandbox dependency installations that share a package-manager root, preventing concurrent providers or workspace apps from racing on dependency files. Waiting installations recheck their own package and can proceed after another installation fails.
- 1a6cb88: Write fallback Vercel service configuration under the Next.js app directory in linked monorepos. This keeps generated eve services discoverable when no active build output directory is found, preventing deployments that omit the agent endpoints.

## 0.64.0

### Minor Changes

- 3be0b74: Add `taskDeliveryPolicy: "auto" | "cohort"` to message sends. New channel sessions default to `"auto"`, allowing independently useful reports or silence until related work settles; schedules default to `"cohort"`, and explicit sends can select or update the session's policy.
- 49971b7: Replace object-form sandbox definitions with exported provider environments whose `open()` method starts and returns the current eve session's persistent live sandbox. After successful selector initialization, durable boundaries resume directly from immutable provider state without rerunning `defineSandbox()`; provider-specific session capabilities remain precisely typed.

### Patch Changes

- fa92e5e: Route AI SDK provider warnings to eve's diagnostics instead of presenting successful compatibility fallbacks as stderr errors. Existing custom warning handlers and `AI_SDK_LOG_WARNINGS=false` remain respected.
- 3be0b74: Align the bundled Chat SDK and adapters with version 4.41.0. Chat SDK channel types now reference the installed `chat` package so external adapters and handlers share the same type identity; `chat` is an optional peer for this integration.
- 3e5ff9f: Fix a Vercel Workflow race where a rejected inline-step preclaim could skip the owner's body, leaving the durable step to fail after exhausting its retry limit without running user code.
- aceb298: Local self-modification now depends on `eve dev` host facilities instead of request provenance.
- f2b8792: Pre-approve esbuild install scripts in newly initialized pnpm projects so registry additions that install the Vercel CLI no longer require a separate `pnpm approve-builds` step.
- b174a62: Remove the redundant Enter badge from searchable setup pickers; the selected-row cursor already indicates the active choice.
- 9f17453: Clarify that `eve build --skip-sandbox-prewarm` skips sandbox preparation for local and hosted builds. Workspace fixture typechecks now use this mode instead of provisioning sandbox infrastructure.
- d98edb2: Add `eve init --non-interactive` to scaffold and install an agent without opening the development TUI.

## 0.63.1

### Patch Changes

- de29d28: In the eve TUI, press `Ctrl+Y` to paste text you removed with `Ctrl+K`, `Ctrl+U`, or `Ctrl+W`. Press `Alt+Y` immediately afterward to cycle through earlier removals.
- 7cfaa6f: Option+Delete on macOS and Alt+Backspace now delete to the previous word boundary in editable eve TUI fields.
- e110eb2: Allow an active turn to finish its tool-result continuation when an earlier turn's HITL request remains unanswered, while preserving current-turn HITL parking. Partial approval responses remain saved until their batch can resolve; they do not cause an extra model call after an unrelated answer.
- 56e3510: Keep sessions on their original stream across consecutive deployment handoffs. Intermediate handoffs no longer end the session before the final owner completes it, preventing later handoffs from failing with a fatal Workflow SDK `Hook not found` error.
- b333e7d: Fix saved-session resume in browsers without `Symbol.dispose`.
- 3d96b69: Use `spacexai/grok-4.7` as the default model for new projects, agents without an `agent.ts`, and Gateway setup.
- d88aede: Add eval setup and teardown callbacks with typed context shared by reference across evals and cleanup. Setup returns the context directly before the local agent starts, and teardown runs after shutdown even when setup or the run fails.
- dea2ced: Upgrade the Workflow runtime and quiet expected inline-step contention while preserving protection against duplicate execution.
- ffb1276: Fix background subagent calls failing the parent session when typed or wildcard hooks subscribe to subagent events. These hooks now receive the parent session context after workflow step boundaries.

## 0.63.0

### Minor Changes

- d2c92df: Require durable background tools to use `defineWorkflowTool`. Remove background execution from `defineTool` and dynamic tools, including the `TaskExec` and `postMessage` authoring APIs, and deliver each background cohort's completed, failed, and cancelled outcomes in one automatic report.
  
  Background invocations share workflow execution and cancellation cleanup. Agent settlement records usage once before its enclosing workflow returns a tool result. Parent sessions retain task outcomes, and late results cannot overwrite a recorded cancellation; channel task views no longer include executor bindings. Background workflow yields are consumed without publishing progress or retaining a task-progress stream.
  
  Align `subagent.completed` for blocking and background agents: emit the actual output only after the parent records success. Background receipts remain `action.result` tool outputs; completion events no longer announce admission or wait for cohort reporting.
  
  Use task lifecycle values in subagent eval assertions: replace `status: "pending"` with `"working"` and `"rejected"` with `"failed"`. Explicit cancelled child outcomes now retain `"cancelled"` instead of appearing as failures.

### Patch Changes

- a042a9a: Choose a model, speed, and reasoning through separate steps in the terminal UI, with clear defaults and changes applied together after the final choice. The slash menu now puts model selection and session controls first, and a steady Thinking, Generating, or Running label with a blinking dot replaces the animated Working label during turns.
- f240baa: Fix local development snapshots for extension subagents mounted from hoisted workspace dependencies.

## 0.62.0

### Minor Changes

- 9d394fa: Package self-modification as an extension-owned subagent and retire the legacy scaffolded self-modification capability. Registry installation uses local-only setup, while deployed-aware setup remains available separately.
- 8e01190: Replace `t.judge.autoevals.*` with `t.judge(...)`, supporting criteria, typed questions, and batches through evaluation models with a default of `typesafe-ai/jev`. Configure provider evaluation model instances instead of language model instances; autoevals is removed while deterministic similarity and Braintrust reporting remain available.
- fcb3ba2: Make path-named files under `agent/instrumentation/` the supported instrumentation API. Existing `agent/instrumentation.ts` configurations must be split into lifecycle instrumentation, OpenTelemetry destinations, and shared `otel()` settings; extensions that contribute subagents must be rebuilt for the new contract epoch.
- 804e670: Remove deprecated instrumentation compatibility shapes. Providers now reject the removed `capture` option in favor of `tracePolicy`, destination export policies return object decisions, and flat `instrumentation.ts` modules are no longer discovered.

### Patch Changes

- 9f1d1cf: Polish `eve init` with inline terminal output, timed installation progress, and a quiet transition into chat without automatic login entries in history. Failed installs show bounded diagnostics and recovery instructions; debug logging retains package-manager output.
- 38ad163: Keep registry installation error traces visible in the dev TUI after an `/add` failure, alongside the per-item recovery guidance.
- d0d2b5e: Refine the `eve dev` terminal header with a compact `☰eve` mark, clearer metadata separation, and a persistent command hint. `eve dev` no longer shows the startup `/add` tip.
- 06e17ae: Wrap long setup questions in the `eve dev` terminal UI instead of clipping them at the terminal edge.

## 0.61.1

### Patch Changes

- 8a21c0c: `agentRouter()` now advertises model-supplied output schemas as permissive objects, avoiding unsupported JSON Schema `propertyNames` warnings on OpenAI models while preserving downstream object validation.
- cbb2206: Clear stale model setup warnings when the local development server becomes ready, and avoid diagnosing unavailable startup information as missing model credentials.
- d58065e: Workflow steps now fail immediately with actionable guidance when they access workflow-body-only `ctx.agents`, `ctx.agent()`, or `ctx.ask()` capabilities. Use the new `WorkflowStepToolContext` type for step helpers and pass serializable agent metadata from the workflow body.

## 0.61.0

### Minor Changes

- cbfc425: Root workflow tools now receive the built-in root-copy target at `ctx.agents.agent`, with its authored description or an empty string, and `agent` is reserved from use as a declared subagent name. Tool definitions can set `availableInSubagents: false`; `agentRouter()` sets it automatically, routes only to entries with non-empty descriptions, and can replace the model-facing tool at `agent/tools/agent.ts` without being inherited by the root copy.

### Patch Changes

- 7e95b64: Keep Web Chat attached for background task results without rendering runtime-authored task input as a user message. Task wake-ups now retain explicit provenance in the durable session stream while the default frontend reducer omits them from participant messages.
- 7259b96: Set `minimumReleaseAge: 0` in newly generated pnpm workspace files so dependencies installed by `eve init` also pass pnpm's checks when starting the dev server or installing again.
- 260a359: Reconcile frontend optimistic messages with their server delivery identities instead of stream order. Concurrent, coalesced, identical, and structured message submissions now resolve the correct placeholders, and separately delivered messages within one turn remain separate chat bubbles.
- 5f17320: Reduce development startup and production build time by removing duplicate bundler work, skipping unnecessary parsing, and overlapping independent preparation. Development terminal inspection now has a deadline, and `Client.info()` accepts an abort signal so slow inspection requests do not hold up startup.
- 6b99f12: Upgrade eve's Workflow runtime dependencies to the latest beta releases, including the Postgres world fix for steering pending generations.

## 0.60.1

### Patch Changes

- 76d4dd8: Workflow tools can read effective declared-subagent descriptions from `ctx.agents`, including subagents hidden from the parent model. Export `agentRouter()` from `eve/tools/agent-router` to route each task across that complete map with JEV and invoke the selected agent.

## 0.60.0

### Minor Changes

- da82a95: Make managed destination `exportPolicy` accept one policy or an ordered policy array, with explicit span `emit` and redaction decisions. Attribute policies now return `emit` or `replace` decisions; and the deprecated `redactSpanInputs()`, `redactSpanOutputs()`, destination `recordInputs`, destination `recordOutputs`, `content`, and `composeSpanExportPolicies()` APIs are removed.
  
  Use these replacements:
  
  | Before                            | After                                                                           |
  | --------------------------------- | ------------------------------------------------------------------------------- |
  | `span: () => false`               | `span: () => ({ emit: false })`                                                 |
  | `redactSpanInputs(when)`          | `span: (span) => when(span) ? { redact: true, inputs: true } : { emit: true }`  |
  | `redactSpanOutputs(when)`         | `span: (span) => when(span) ? { redact: true, outputs: true } : { emit: true }` |
  | `recordInputs: false`             | `exportPolicy: { span: () => ({ redact: true, inputs: true }) }`                |
  | `recordOutputs: false`            | `exportPolicy: { span: () => ({ redact: true, outputs: true }) }`               |
  | `{ action: "keep" }`              | `{ emit: true }`                                                                |
  | `{ action: "drop" }`              | `{ emit: false }`                                                               |
  | `{ action: "replace", value }`    | `{ replace: true, value }`                                                      |
  | `composeSpanExportPolicies(a, b)` | `exportPolicy: [a, b]`                                                          |
  
  Passing the removed destination `recordInputs` or `recordOutputs` options now
  throws during declaration instead of silently exporting content.
  
  Returning a boolean from `span` still works but is deprecated; return
  `{ emit: boolean }`.
- f3cd55a: Move automatic model selection to `auto` from `eve/models` and standalone evaluation to `evaluate` from `eve/ai`. The former `autoModel` and `eve/experimental/evaluate` imports are no longer available.

### Patch Changes

- ed88ff4: Preserve canonical OpenTelemetry session metadata when channel delivery instrumentation runs before the session lifecycle event.
- 190a49a: Run dependency installation during `eve init` non-interactively where supported and bypass inherited minimum-release-age policies for the initial scaffold install.
- 649180b: Preserve schema composition when compiling tools that reuse another tool's Zod input or output schema. Built agents no longer fail route initialization with `Cannot read properties of undefined (reading 'def')` for these nested schemas.
- a87ad46: Allow React `useEveAgent` to observe `prewarm` across renders so interfaces can prepare a session when the user starts composing. Reset uses the latest rendered value, while disabling prewarming does not discard a session already starting or created.

## 0.59.1

### Patch Changes

- 7ef42fd: Add `auto({ model?, instructions?, criteria? })` for evaluation-model tool approvals, defaulting to TypeSafe Jev and failing closed to user approval. Approval policies now receive the active turn's cancellation signal.
- 1e872e3: Set `tool: false` on an agent or export a same-named `disableTool()` to hide its derived agent tool. Hidden subagents remain callable from authored workflow tools through `ctx.agent()`.

## 0.59.0

### Minor Changes

- 6ddfa9b: Eval session ownership is now explicit: `t.session()` creates an empty session, and every `t.send()` creates a fresh session and returns a turn with `.session` for follow-ups. Replace `t.newSession()` with `await t.session()`, move conversation state and operations from `t` to the session handle, and read replies from `turn.message`.
- 7973fa2: Preserve dynamic tool validation through durable schema factories that replay the original captured values, including Zod refinements and transformations. Rebuild extensions with the current eve compiler; provider packages must wrap live dynamic schemas with `defineDurableSchema`, and resolver-local schema objects must be constructed inline or moved to module scope.
- 9bff372: Use stable `@vercel/sandbox` v3.3 for Drive support instead of the obsolete beta alias. Vercel sandbox mount types now follow the stable SDK, including `snapshot` mounts.

### Patch Changes

- e301818: Account for effective instructions and tool schemas before each model call so dynamic capability growth triggers context compaction. Preserve provider-reported usage without counting unchanged schemas twice, and reserve room for the final request while compacting history.
- 3121ca1: Show the model selected by a dynamic resolver beside `dynamic model` in the TUI footer. Update it as each model step starts and clear the previous selection when starting a new turn or resetting the session.
- 6ddfa9b: Eval judges now retain the latest prompt across approval responses and stream reads, and include the text sent with file attachments.
- 5b45f9b: Allow idle sessions with resumable subagents to move to a newer deployment. Parked and available child handles now remain usable after the parent session handoff instead of pinning the parent to its previous deployment.
- 7e48f0e: Keep the dev TUI’s activity indicator animating while a background subagent is still running after its parent turn completes.
- db5cee3: Add standalone `evaluate` to `eve/experimental/evaluate` for typed evaluations in tools and application code. It shares model authentication with `autoModel`, including the Gateway connection selected during `eve dev`.
- 6ddfa9b: Fix frontend session resume so unused prewarmed sessions accept their first message and steering messages during resumed turns settle without leaving the composer busy.
- 6ddfa9b: Create conversation sessions before their first turn through the eve HTTP channel, TypeScript client, eval drivers, and frontend bindings so applications can move durable session startup off the first-message path.
  
  Frontend bindings support opt-in `prewarm: true`, keep consuming the session stream across turns, and retry a starting inbox without waiting for stream events. Session initialization runs with the first message's identity and context.

## 0.58.1

### Patch Changes

- 40f0c45: Fix `autoModel` to use `typesafe-ai/jev` and the `/login` Gateway connection during `eve dev`, while preserving custom AI SDK default providers.
  Show `dynamic model` in the TUI footer instead of a missing-connection warning for dynamic selectors.

## 0.58.0

### Minor Changes

- 9f301b6: Named workspace agent routes now use `/eve/<name>/v1/*` across `eve/next`, `eve/vercel`, and agent-only workspace builds. Update existing named-agent URLs to the new route; root single-agent routes remain at `/eve/v1/*`, and `eve/vercel` can now compose them.
- bfc899d: Replace the Vercel-specific deployed self-modification credential configuration with an application-supplied GitHub credential provider. Generated Vercel setup now writes an inline `@vercel/connect` adapter, while the self-hosted PAT configuration remains available through `{ pat: true }`.

### Patch Changes

- 29af29d: Add experimental `autoModel` routing at `eve/experimental/evaluate`. It defaults to TypeSafe Jev through AI Gateway, accepts any AI SDK evaluation model, and chooses a Gateway model ID or provider model instance from the incoming task with per-option reasoning and per-turn retention.
- 910bb45: Fix `turn.started` dynamic model, tool, skill, and subagent resolvers receiving an empty message snapshot. `ctx.messages` now includes visible conversation history and incoming input, including deferred session-limit turns and authorization resumes, with history projection preserved after memory recall.
- ab5b8e9: Install integrations selected through the development TUI's `/add` command into the active workspace agent while keeping shared environment, Vercel, dependency, and deployment effects at the workspace root.
- 987c3a0: Add development commands to generated hostless workspace services so `vercel dev --local` can start every agent. Default `defineWorkspaceAgent` transports route through the local Vercel service graph without deployment credentials.
- 0fa8916: Add guided Microsoft Teams setup through `eve add channel/teams`. The flow delegates app creation, installation, and Activity routing to the Vercel Connect CLI, then scaffolds the Connect-backed channel.
- fd9a007: Reorganize the `eve dev` command implementation without changing its behavior.
- 16e11f9: Prevent multiline setup prompts, including the Vercel project-link question shown by `/add`, from being duplicated into TUI scrollback during repaints.

## 0.57.0

### Minor Changes

- 61d4097: Run every conversational turn directly inside the session's owning workflow instead of dispatching a child turn run per message. An idle session hands its settled state to the exact deployment that accepted a new delivery, whether the delivery arrives through the session ID or any channel continuation address, keeping the original session ID and event stream and renewing the session's configured timeout. Deliveries that land while a handoff is in progress wait for the successor instead of starting a replacement session.
  
  Steering a running turn applies at the next committed step boundary without cancelling in-flight model or tool work and preserves the turn's identity and usage; input that arrives after the model has answered starts the next turn. `continuation.rekey()` is replaced by `continuation.alias()`: every claimed address stays active, and the most recently selected alias is exposed as `continuation.token`.
  
  Sessions from the former driver/turn execution model are imported on their next turn, preserving identity, history, and the original stream while interrupting pending work; drivers started before eve 0.45 are reported inactive and their channel starts a fresh session. Retain the original deployment until imported sessions end, and retire sessions before rolling back across this boundary.

### Patch Changes

- 32aca9b: Restored `agent` tools now dispatch through the shared subagent workflow when framework defaults are disabled.
- 7b17b27: Simplify the TUI footer by removing the local port and separating the model and connection with dots. Vercel account connections show the resolved team slug instead of a team ID.
- f21e63f: Declare `.vercel/output` for generated eve services so Vercel consumes the Build Output API directory that their build commands produce instead of looking for the framework preset's `.output` default.
- 7b17b27: Model login shares resolved credentials with the running agent, avoids rebuilds for account, team, and key changes, and refreshes agent information without delaying chat. Clear status messages show when to finish browser sign-in and what eve is waiting for, without flashing indicators for quick steps.
- e1ae8eb: Flush the final activity snapshot when an activity stream closes during the render debounce window.
- f21e63f: Make `withEve` discover a containing workspace when Vercel evaluates `vercel.ts` from its temporary `.vercel` directory.
- fe6451c: Keep automatic prompt caching enabled when local model authentication resolves an AI Gateway model to a provider object. Anthropic models retain cache reuse after signing in through `eve dev`.
- 032860c: Bound negotiated session stream responses with renewable leases so abandoned serverless invocations release their durable stream readers. The eve client renews these responses from its cursor without exposing transport heartbeats or lease records as session events; tail-relative reads and streams with reconnection disabled remain unleased.
- 7b17b27: Fix a local workflow health-check failure after model or source changes. Capability probes no longer look up a run before it exists, avoiding a spurious queue error and startup delay.
- 7b17b27: Allow switching Vercel teams through `/login` by always showing the team picker when multiple teams are available. The current team is highlighted rather than silently selected; automatic startup still reuses the saved connection.
- 7b17b27: Match the Vercel label's color to the surrounding model and team text in the TUI footer.
- ba0b866: When a self-modified tool or capability later fails or behaves incorrectly, the agent now offers to delegate a repair. It waits for your confirmation before sending the observed and expected behavior back to self-modification.
- 7b17b27: Use the same full-size arrow for empty and populated TUI prompts, with the empty arrow in the terminal's default foreground color for better visibility.
- 7b17b27: Open the TUI directly after init, connect models through `/login` without requiring a Vercel project, and store local credentials securely. Add direct OpenAI and Anthropic model helpers, apply model selections immediately, and simplify menus and `/add` to get to chat sooner. Vercel CLI installation and login now run during deployment instead of separate `/vc:install` and `/vc:login` commands.
- 8bb62e2: Recognize AI Gateway credit-balance and project-budget refusals in semantic error summaries.
- 7b17b27: Restore guided Trusted Sources setup when Deployment Protection blocks `eve dev --url`. eve reuses the existing Vercel CLI session, asks before changing project access, and verifies the connection before returning to chat.
- 7b17b27: Use the base release version for default sandbox images when running commit or git-ref tarballs. Build metadata such as `+git.<sha>` no longer produces invalid image tags for Docker, microsandbox, or Vercel Sandbox.
- 7b17b27: Search `/add` by capabilities such as iMessage or SMS, as well as item names and addresses. The picker now searches catalog titles and descriptions without adding extra text to menu rows.
- a08e4bb: Prompt for and resolve the target Vercel project before configuring production self-modification, and scope GitHub connector creation and attachment to that project's owner.
- 7b17b27: Keep the composer available while startup connects your model and prepares chat, with animated progress and prompts only when input is needed. Preserve drafts and queued messages through setup, and announce readiness only after the runtime refresh succeeds.
- 61d4097: Batch closely spaced stream events on Vercel within a 10 ms window to reduce network writes. Explicit Workflow stream-flush overrides remain supported.
- 53fad6c: Emits canonical GenAI cache-write tokens, reports the provider-confirmed response model, and adds the executing agent name to tool spans.
- 7b17b27: Replace rotating TUI prompt suggestions with a stable “Send a message…” placeholder that does not assume agent capabilities.
- fe6451c: Apply steering in the core runtime before a pending model request produces an answer, continuing the same turn with the correction across clients and channels. Preserve executing tools and their results, prevent duplicate in-process model execution on background wakeups, and keep boundary steering after assistant output begins.
- 7b17b27: Pressing Enter during a TUI response now steers the active agent immediately instead of queuing the message until the turn finishes. Startup messages and sessions without steering support continue to queue.
- 7b17b27: Distinguish steered TUI messages with a yellow left gutter instead of an extra arrow row. Queued messages also render without an arrow row.
- 1e6437b: Announce when dynamic skills are withdrawn completely so agents do not retain stale skill lists.

## 0.56.0

### Minor Changes

- 8bc931f: Add the `workflow` factory from `eve/tools/workflow` for running model-supplied JavaScript through durable `ctx.agent` calls. Remove the experimental uppercase `Workflow` tool and `experimental_workflow`; migrate its tool file to the new lowercase factory.
- 6ce61cd: Remove aggregate registry packages and their component-selection flow. Install Linear integrations separately with `eve add channel/linear` and `eve add connection/linear`.

### Patch Changes

- 57d6be5: Add queryable metadata to activation spans, including run type, title when input capture permits, provenance, audience, schedule, and directional trace-content policy.
- a63fb18: Keep background subagents bound to the authentication context of the turn that created their task, even when another caller starts a later turn first.
- 51998ab: Automatically ignore the self-modification integration's known optional compression packages instead of prompting for its recommended pnpm build policy.
- 56cde32: Include conversations classified as private in local `eve dev` traces, including sessions authenticated with the developer's Vercel OIDC token.
- 7ea3b7a: Classify anonymous eve channel sessions as `unknown` by default, so their content is not recorded in preview or production traces unless you mark the audience public explicitly. Also add `credentialOwner` for raw getToken-only auth and `caller` for audience callbacks while preserving existing `principalType` APIs, and fix token cache keys so user identifiers containing separators or percent sequences cannot collide.
- 23e2e7c: Allow submitting the initial TUI message while eve is still building the agent. The message is queued and sent automatically as soon as the agent is ready.
- bca1b4a: Self-modification registry setup now asks whether to enable deployed draft pull requests or keep source editing local before collecting deployment configuration.
- a7f2387: Improve development TUI Markdown with clearer headings, block spacing, clickable links, responsive bordered tables, and code panels. Set `EVE_TUI_RENDER_MARKDOWN=0` to show assistant and subagent responses without Markdown parsing or styling.

## 0.55.0

### Minor Changes

- 0e0f3cc: - Adds `audience(input)` to `defineChannel` and a durable conversation context for trace policies.
  - `eveChannel` now defaults anonymous callers to public and authenticated callers to private. Trace content is public-or-development by default.
  - `metadata().audience` is deprecated. Channel epoch 19 extensions keep working through a warned fallback; move classification to `audience(input)`.

### Patch Changes

- c500167: Pass `defaultDeliver()` to custom Slack input handlers so they can delegate selected requests to eve's standard thread or private DM delivery.
- 520f498: Keep local subagent workflow visibility metadata aligned with the inherited trace decision so Agent Runs does not hide content that was exported for the child.
- d63d6b7: Attribute local and remote background agent tool activity to its task, including when continuing or steering an existing agent. Each task keeps one progress item, and new work no longer reports against the previous task.
- bf1175d: Ignore generated module and declaration source maps when discovering skills, so they are not reported as unrecognized skill files.
- 15c7a2e: Allow `eve init` to add an agent to an existing package without requiring a literal `.` target. You can now initialize the current package or pass the path to an existing package directly.
- 7a63a68: Keep completed foreground turns in native terminal scrollback while a background subagent continues streaming, rather than hiding them behind the live viewport.
- bef74fe: Add `protocolVersionDiscovery` to MCP client connections. Set it to `false` to use the initialization handshake for servers that reject modern discovery, while keeping discovery enabled by default.
- dafa558: Scheduled runs that start background work now stay open and silent until the result is available, then deliver the final response once.
- 7ad2740: Allow the self-modification agent arguments to set the reasoning effort used by its subagent.
- 0f79075: Make `withEve()` discover project-level `agents/` workspace members, mounting each named agent through a Next.js app without repeating the agent map in `next.config.ts`. Workspace peers declared with `defineWorkspaceAgent()` route through the named Next.js mount automatically.
- 09425a0: Move the self-modification registry item to `eve/self-modification`, remove its experimental label and separate production address, and run its production setup flow when added directly.
- 638aed5: Background task activity now uses a tool's per-call label when one is provided, while retaining the tool or subagent name for execution identity.

## 0.54.5

### Patch Changes

- c112e13: Self-modifying agents now relay the exact `eve add` command required to finish an interactive registry installation instead of substituting a registry configuration command.
- 4652b5d: Slack channels can route each input request, including tool approvals and `ctx.ask()` questions, to the shared thread or the triggering user's direct messages with the `approvalChannel` callback. Direct-message requests include a preview of the Slack message that triggered the turn, while the original thread names the reviewer without exposing the request.
- 7ba0c77: Preserve the text of replies to Telegram approval prompts so typed approval responses resume the pending tool.
- 956205d: Teach root agents with self-modification to treat named product installation questions as requests to add capabilities, so they delegate registry discovery instead of denying device access or asking what kind of installation the user means.
- eef5381: Teach self-modification to implement reusable, model-callable actions as authored eve tools instead of standalone scripts, including when the request describes a capability without calling it a tool.

## 0.54.4

### Patch Changes

- da8f4fd: Use an installed Codex CLI's app-server for ChatGPT subscription credentials, while retaining eve's direct sign-in and owned credential store as a fallback only when the `codex` binary is not found. Codex login output remains inside the model setup panel instead of writing directly over the TUI.
- 3576e0a: Classify known `eve init` target and workspace-input failures into bounded telemetry categories. Telemetry continues to exclude target paths, directory contents, and error messages.
- 7829116: Add `withEve` from `eve/vercel` for composing native workspace agents with authored services in `vercel.ts`. Vercel resolves the generated agent services and transport routes before independently building each service.
- 2d0bad9: Expose the effective model ID to model, subagent, tool, skill, and instruction resolvers through `ctx.model?.id`.
- 7fa514b: Add a self-modification option to the interactive `eve init` flow. Selecting it scaffolds the self-modification subagent and continues to `eve dev` without offering an external coding-agent handoff.
- a34ecf0: Preserve remote subagent caller spans across platform HTTP ingress so schema v4 `agent.dispatch` links target the dispatching `agent.action` rather than the request span. Remote dispatch now records the prior eve parent in W3C `tracestate` while retaining standard `traceparent` transport correlation.
- 871332a: Keep Vercel Agent Runs spans indexed under the root session while recording each activation's run ID and immediate parent lineage separately. Remote-created sessions retain that root when the receiver trusts the authenticated forwarder.
- 4567151: Update workflow SDK dependencies to their latest beta releases.

## 0.54.3

### Patch Changes

- 6cb22a4: Store ChatGPT refresh credentials in the OS credential store using vendored just-secrets, with access tokens kept in memory. Existing users must sign in once through eve; a successful save removes the old plaintext session file. ChatGPT sign-in now remains inside the model setup panel while browser authentication is in progress.
- c5bb66f: fix(eve): align internal AI SDK step lifecycle hooks with the current `onStepStart` and `onStepEnd` callback names
- fb6750f: Resume sessions whose history predates user-message provenance instead of failing with a missing-kind error. Existing unclassified messages retain their content and are marked `legacy.unknown`, without treating unknown framework input as a new human request after compaction.
- eaf8895: Add `defineWorkspaceAgent()` for delegating to a workspace peer by name. It selects Vercel routing and OIDC automatically on Vercel, accepts explicit transport overrides elsewhere, and uses the peer agent's description by default.

## 0.54.2

### Patch Changes

- 15e18d6: Treat recalled memory records as model input content when applying instrumentation trace policies.
- 47b7a38: Emit OpenTelemetry GenAI `invoke_workflow` spans when a `defineWorkflowTool` run coordinates nested agents, using the path-derived tool name as `gen_ai.workflow.name`. Durable workflow tools without agent operations remain ordinary actions.

## 0.54.1

### Patch Changes

- ee11c23: Record model input once using the OpenTelemetry `gen_ai.input.messages` schema. Local traces no longer serialize the duplicate `ai.prompt.messages` payload, avoiding binary attachment traversal.
- b27e9f2: Remove the `task_update` tool and its child-to-parent progress callbacks; use the child session's stream to follow progress. Successful results from overlapping background tasks now reach the parent together across launch turns, after child settlement updates usage and handles; user input, failures, and cancellation remain responsive.
- b27e9f2: Report content-filtered model responses distinctly, including their finish reason and Gateway generation ID when available, instead of retrying them as empty responses. Filtered partial text is no longer delivered as a completed reply.
- 0e2912f: Add OpenTelemetry GenAI spans for memory provider recall and capture operations.
- b27e9f2: Fix `eve dev` silently stopping session updates during long periods of background work. The terminal now keeps listening while the prompt is open, so completion reports appear without another user message.

## 0.54.0

### Minor Changes

- 879d4e5: Advance `agent.trace.schema.version` from 3 to 4 and remove `agent.session` and `agent.channel.delivery`: update dashboards to use per-activation `invoke_agent` spans, linked to callers and grouped by `gen_ai.conversation.id`. Single turn-bound channel deliveries annotate their activation and link it to the active upstream request or function span; `traceChannelRequests` only adds an eve-owned server span as the link target. Other delivery lifecycles do not emit agent spans. Dispatch uses `agent.action` and `execute_tool`, preserves standard GenAI usage totals and trace-content restrictions, and rejects baggage overflow; settlement materializes spans without draining exporters, and conversation IDs remain available without instrumentation.

### Patch Changes

- f60c64b: Brand every user-role model message in `gen_ai.input.messages`. Real user input is `user`; framework-authored messages use namespaced provenance such as `context.instruction` and `execution.background_task`.
- 84c9604: Make self-modification source edits more efficient by clarifying file and documentation discovery, guarded reads, edit selection, contract preservation, outbound request safety, registry scope, and concise completion reports. Memory providers can now be selected as a registry search category.
- dea8cd8: The local dev TUI now reconnects idle session streams, so approvals and questions from long-running background tasks still interrupt the prompt after an earlier transport stream closes.
- 47bd3d7: Preserve one observability conversation ID across local and remote agent dispatch, accepting incoming correlation only on callback-marked remote session creation. Apply the live delivery's trace-content ceiling to the selected caller context, including fallback when its action span is unavailable.
- 6d0485b: Expose current and initiating principals in Agent Runs turn metadata, including channel-driven and resumed activations. Principal types remain bounded; IDs require a content-visible audience and a resolved trace policy permitting both input and output content, including any forwarded ceiling, and oversized IDs are omitted.
- 9381078: Keep `agent.action` spans for background tools and subagents open until their tasks complete, fail, or are cancelled, and record the task's final outcome and policy-controlled error details instead of treating its receipt as completion.

## 0.53.1

### Patch Changes

- 8c00b8e: Upload Slack responses longer than the native Markdown limit as Markdown snippets. Preserve upload errors for channel error logging instead of replacing them with a generic notice.
- 11320e1: Enable the built-in Vercel Agent Runs instrumentation for Preview deployments as well as Production deployments.
- 8c8888e: Normalize mixed provider-executed and local tool calls into replay-safe history so Gemini conversations can continue after the tool results are persisted.
- 09df32c: Adds `experimental.workflow.retention` to `defineAgent`, which forwards a run's data-retention preference to the durable runtime. Set it to `0` to have a run's payloads, streams, and event log deleted as soon as the run finishes instead of kept for the world's default period.
- 05d2047: Keep Vercel sandbox template records persistent and replace session sandboxes whose saved filesystem snapshot is no longer available. Ambiguous session creation failures no longer delete the shared template record.

## 0.53.0

### Minor Changes

- 0f8caf4: Simplify workflow-tool delegation to `ctx.agent(target, input)`. eve now derives replay-stable invocation identities, so workflow authors no longer provide separate `key` and `target` fields, and inline output schemas infer the structured result type.

### Patch Changes

- 7090a95: chore(eve): update AI SDK dependencies
- 67ee820: Fix loading eve-owned authored modules, including the self-modification extension, from workspace-linked installations. Package builds now also preserve eve self-imports without unresolved-import warnings.
- 8c1430c: Allow `Ctrl+C` to interrupt a pending dev TUI turn cancellation and arm the next press to exit.
- 2b2ad19: Add an experimental `workflow.modelCallsPerStep` agent option for batching sequential model and inline tool cycles into fewer Workflow checkpoints. Raising it above one reduces checkpoint overhead while widening the retry and replay unit.
- 86e13ff: Update Workflow packages to use released Windows read retries while preserving session inbox metadata negotiation.

## 0.52.5

### Patch Changes

- 1a9556c: Preserve framework announcements in conversation history so changing task and skill snapshots append to earlier model requests instead of replacing their context. Unchanged announcements are skipped until history is cleared or compacted, and completed compaction is retained if the next model request fails.
- a24b68c: Export `defineDurableCallback` so provider packages can create replayable dynamic tools outside eve's authored-source transform.
- d630b21: Retry transient Windows file-sharing errors when reading local workflow state while still surfacing persistent access errors and malformed state. Preserve pending tasks that fit the compaction budget and keep explicitly configured `mockModel()` responders during step-scoped dynamic model selection when authored-model mocking is enabled.
- cf1510f: Redact BYOK credentials and credential-shaped provider options from `/eve/v1/info` responses while preserving non-secret provider settings.
- 1a9556c: Remove the instruction that forced silence while background tasks were pending. This prevents that instruction from carrying into later user turns and suppressing their answers.
- 3bbf8e5: Only batch adjacent queued deliveries when their full auth contexts match, preventing one sender's input from running under another sender's auth. Anonymous deliveries stay separate; matching authenticated follow-ups still batch with their attachments and context in order.
- 71fbdb8: Classify CLI setup and onboarding failures into bounded, privacy-preserving categories, including package-manager startup and pnpm workspace-probe failures. Telemetry continues to exclude error messages and command output.
- ee02527: Print each eval session's workflow run ID when `eve eval --verbose` runs, including primary and secondary sessions.
- 51c4719: Keep experimental channel activity grouped with the user request that originated it across background task reporting, human approval and question resumes, and authorization callbacks.

## 0.52.4

### Patch Changes

- 97fccac: Dynamic tools with non-durable presentation labels now remain available and fall back to their tool names.
- d74fdb4: Add a Datadog eval reporter that creates one LLM Observability Experiment per eve eval run and submits eval assertion metrics through the optional `dd-trace` package. Opted-in eval inputs are pushed as versioned dataset records and linked to their experiment rows. The integration is tested against the public dataset and external Experiment APIs in `dd-trace@6.13.0`.
- 8946bd5: Enable configured deployments to edit an agent source checkout and publish changes as draft GitHub pull requests. Registry setup installs official registry items in the disposable checkout, provisions a repository-scoped Vercel Connect GitHub connector, and can continue without secrets in headless environments; manual and self-hosted deployments can use a fine-grained GitHub PAT.
- dc73dee: Keep sandbox template and session keys stable across unrelated agent changes when bootstrap has no skill or workspace seed files. Existing affected sandboxes switch to the corrected key on first use after upgrading.
- b3ce510: Only suppress a response when the empty-delivery marker is the entire response, apart from surrounding whitespace. Replies that quote or explain the marker are now delivered and retained in conversation history.
- 22046b2: Combine adjacent queued successful sibling completions into one parent turn, reducing redundant model calls while retaining every result. Batching happens automatically without waiting for unfinished tasks.
- 6d12a70: Forward inherited activity observation when background tasks start local or remote subagents, so their tool activity appears beneath the task row.
- f85de0d: Workflow tools can use the same requester-scoped `ctx.getToken` and `ctx.requireAuth` as ordinary tools inside step helpers, automatically waiting for sign-in and retrying the interrupted step. In background workflows, these APIs require a supporting session driver; older conversations fail before calling the auth provider with an instruction to start a new session.

## 0.52.3

### Patch Changes

- 9cb899d: Add explicit Datadog operation and resource names to framework-owned agent spans while preserving their OpenTelemetry names and trace hierarchy. Agent invocation spans now include `agent.turn.outcome` so completion, failure, and cancellation remain queryable in backends that discard span events.
- 1a4f0b3: Allow tools to define an input-aware activity label for channel presentation. Framework tools now provide readable labels for shell, file, skill, fetch, and search actions.
- e5d8e7b: Match each client `send()` response to the message accepted by the server. Resuming a session with an old stream cursor now skips earlier turns instead of returning an old result.
- 14af96f: Preserve Node.js custom resolution conditions when bundling authored modules. Production builds with a channel importing `server-only` under `react-server` now produce a valid module map.
- 4cff7dc: Fix `eve start` failing when an app built on another machine is deployed to a different directory. Sandbox prewarming now resolves authored modules from the deployed app while preserving TypeScript aliases and workspace package resolution.
- 9034901: Resolve workflow path aliases from the application config and bundle only workflows reachable from the agent. Unresolved workflow imports now fail the build instead of producing a bundle that crashes every durable session.
- 8a50983: Keep dynamic tool callbacks isolated by session, lifecycle scope, and resolver. Replaying a tool now retains its own implementation when another session or scope registers the same tool name.
- 0d19fa3: Fix repeated ineffective compaction when provider-reported input tokens exceed the character estimate. Tool-result trimming now accounts for measured context pressure and falls back to summarization when it cannot free enough space.
- 67f3b8d: Sign in to a ChatGPT subscription directly from eve without installing the Codex CLI. eve now manages its own local login and token refresh, with browser sign-in, device codes over SSH, and actionable recovery messages; existing Codex users sign in once through `/model` after upgrading.
- 2ff8511: Preserve a cancelled task's notification to its parent when shutdown exceeds the cooperative grace period. Parents no longer wait for a notification from a task that was already cancelled.
- 3c3a0df: Allow async-generator tools to project typed preliminary and final results into bounded user-facing activity text with `activity.update` and `activity.result`.
- 2ff8511: Keep conversation sessions available after a `turn.started` or `step.started` handler throws. The failed turn reports the error, and a later message can resume the same session.
- 461b578: Keep framework context at a stable position throughout a turn so tool steps can reuse the existing prompt prefix instead of moving skill announcements behind new tool results.
- 4b5fad4: Steer a running background subagent by sending an updated message with its existing `agentId`. eve cancels its previous task and starts a new task in the same child session, preserving its conversation history.
- 59ec96c: Add CLI telemetry for setup and onboarding flows.

## 0.52.2

### Patch Changes

- 9cb98b9: Ignore OpenAPI `default` and `example` annotations whose values conflict with the declared schema type, so models are not prompted to submit invalid tool input.
- 1807ff9: Preserve conversation history when the compaction model returns an empty summary instead of replacing it with a blank checkpoint.
- 6dfd6d6: Point published `eve-source` export conditions at `dist` so Workflow bundle resolution works without the unpublished `src` tree.
- 9cb98b9: Resume settled sessions without waiting for the live stream idle timeout while preserving catch-up for turns accepted during replay.
- 4e0b345: Fix file-memory setup to connect private Vercel Blob storage with `EVE_MEMORY_BLOB_*` variables and OIDC authentication without provisioning a read-write token. Prefer OIDC for attached stores and let the Blob SDK resolve and refresh tokens instead of caching them in the memory backend.
- 9cb98b9: Prevent `eve dev` bundles that inline comma-separated CommonJS path globals from failing to load with duplicate declarations.
- 9cb98b9: Ensure `eve eval --json` writes the complete report when stdout is piped to another process.
- 9cb98b9: Keep Slack connection authorization buttons valid when a connection has a long display name.
- 9cb98b9: Workflow tools now create publicly resumable webhooks, fixing callbacks that returned 404. Webhook response options are preserved, and authored webhook tokens are rejected consistently with Workflow.
- 9cb98b9: Preserve steering replacements when cancelled turn work throws a generic `AbortError`, so the session returns to waiting instead of failing.
- 1807ff9: Fix client `result()` calls hanging after a turn finishes when fetch instrumentation clones the event stream, including eve-to-eve calls from authored tools. Client and TUI subagent stream cleanup now releases the HTTP connection without waiting for the tracing reader.
- 4446e0d: Allow agents to set `defaultTools: false` to skip eve's optional default tools while preserving connection discovery and tools explicitly authored under `agent/tools/`. Every optional default can be re-added from its public `eve/tools/*` subpath.
- 9cb98b9: Preserve complete Unicode characters when truncating compaction transcripts and tool results, preventing emoji at the cutoff from causing provider request failures.
- 9cb98b9: Preserve input-scoped approval keys on dynamic tools, including durable replay, so approvals record the intended key instead of the bare tool name.
- 9cb98b9: Reconnect session streams when browser response-body reads fail with vendor-specific `TypeError` messages, while keeping initial fetch retries limited to known transport errors.

## 0.52.1

### Patch Changes

- 6967e25: Read registry configuration from the shared project package when `eve add` targets an agent in a top-level `agents/` workspace. Registry files still install into the selected agent.
- 0b980ab: Upgrade Nitro to 3.0.260903-beta for upstream fixes and dependency updates.
- c48969f: Persist the receiving session's inbox address and wire version with local subagent input requests. Replies can resume the original child directly without reading hook metadata, including after the child's continuation address changes.
- 09cb57e: Failed session and task callback attempts now emit error-level logs with HTTP status or transport failure, a token-redacted destination, and available call, task, and session identifiers. Workflow retries are unchanged; best-effort activity failures keep their single warning.
- 468f1b2: Reject `eve add channel/web` before it writes files when the selected agent belongs to a top-level `agents/` workspace. The error directs users to configure a root Next.js app with `withEve({ agents })` instead.

## 0.52.0

### Minor Changes

- 3dd8300: Define durable tools with `defineWorkflowTool` from `eve/tools`; its inline or referenced executor must start with `"use workflow"` and receives `ctx.agent` and `ctx.ask`. Replace workflow-backed `defineTool` calls with this API and remove imports from the deleted `eve/workflow` entry point.
- b736b40: Remove `task.delegated()` and replace authored background-tool delegation callbacks with durable generator yields; extensions using the removed API must migrate and rebuild. Background tools now use `task.postMessage()` for explicit parent wakes; ordinary yields are stream-only progress, and returning or throwing settles the task.

### Patch Changes

- 97090d6: Add CLI telemetry for command usage and outcomes. Use `eve telemetry disable` to opt out permanently, or `EVE_TELEMETRY_DISABLED` for a per-command override.
- b3e4b73: Avoid decrypting hook metadata when resolving session ownership or waiting for inbox registration and release. This removes unnecessary encryption-key work from channel routing, subagent startup, and session reset.
- 248d1b1: Fix remote-agent progress and completion callbacks for Vercel services mounted at `/eve/v1`. The build no longer adds the protocol path twice, which caused callback 404s and left parent agents waiting without an answer or failure notification.
- e82b889: MCP `agent_update` now acknowledges a repeated answer that eve already accepted for the same input batch instead of returning a conflict, so a client that retries after a lost response converges on the current invocation state. `agent_get` also stops reporting `input_required` as soon as the answer is resolved rather than waiting for the next turn event.
- 6e35923: The MCP channel now returns server `instructions` from `initialize` and `server/discover` that summarize the durable invocation protocol, and its tool descriptions state polling cadence, complete-batch input answers, cooperative cancellation, and that `agent_start` is not idempotent. Hosted MCP clients no longer have to infer the lifecycle from the tool schemas.
- 2c2c552: The MCP channel now bounds every request: bodies over 1 MiB receive a JSON-RPC `413` before the transport reads them, and `agent_start.message` (64 KiB), input-response `text` (16 KiB), IDs (256 chars), and responses per update (64) are validated before any session is created.
- a37938d: MCP tool calls that are rejected now return `structuredContent.error` with a stable `code` (`invalid_input`, `not_found`, `conflict`, `internal`), a short `message`, and `retryable`, so clients can act without parsing text. Unexpected server failures no longer forward their raw message; they return an `errorId` that correlates with eve's logs.
- 7db230f: Keep the cancelled-turn epilogue inside the eve context. Cancelling a turn whose message carried an attachment failed `turnStep` with "No active eve context" — the harness step's ALS scope had already closed, so staging the preserved message's file parts threw, and the retries made it a terminal session failure.
- abc130e: Fix `chatgpt()` dropping reasoning summaries and emitting unsupported-reasoning warnings after tool calls. Stateless requests now preserve all summaries and their encrypted reasoning payload across model steps.
- 62f076c: Inline turns now handle workflow tools on the parent through one ordered inbox for progress, input requests, and outcomes. Waiting workflow tools use a fresh cancellation token per dispatch attempt; a retried dispatch can start another run, so side effects need application idempotency.
- 31666f8: Keep client context available across every model step in its turn while excluding it from later turns and durable conversation history.
- 62f076c: Activity collectors now finish on expiry even when a hook read is pending. Task and activity workflows rely on workflow completion to clean up their hooks, and subagent calls skip conflict checks for generated reply tokens.
- 16c7f24: Move Upstash AgentKit to the memory-provider registry. Run `eve add memory/upstash-agentkit` to install `@upstash/agentkit-eve` and create a principal-scoped slot backed by `redisMemory()`; the previous `extension/upstash-agentkit` registry item is removed.

## 0.51.1

### Patch Changes

- 38fd8d9: Honor the `image` option passed to `vercel()` when creating fresh Vercel Sandbox instances.
- 9d0df26: Extension packages can expose built-in extension distributions from package export subpaths.
- 98f45ea: Avoid loading interactive prompt dependencies when running non-interactive CLI commands such as `eve build` in an agent workspace.
- 3b73073: Run each opt-in `sleep` tool call as its own durable workflow. Parallel calls still resume the turn after the longest wait, while sleep now follows the same execution and cancellation lifecycle as other workflow-backed tools.
- 4ee6715: Release local Workflow stream listeners when client stream followers reconnect or stop.
- 9091777: Allow clients to cancel every background task owned by a session with `session.cancel({ tasks: true })`. Timed-out eval cases now reset their owned sessions before the next case starts so background work cannot leak across cases.
- 73aec25: Add an optional per-session model token-cost limit in US dollars. Sessions pause for approval before another model call after reported cost reaches the limit, following the existing token-limit continuation flow.
- 98f45ea: Only classify agent-shaped, package-less `agents/` children as eve workspace members. Independently packaged agents remain standalone, while unrelated `agents/` directories no longer override flat standalone projects.
- 30a6325: Allow Slack channels to register experimental custom activity renderers that consume activity snapshots and retain renderer-owned state between updates.
- 1909295: Fix multi-agent setup flows so `eve init --agents` asks which agent to run, while shared AI Gateway, integration, and deployment setup uses the project root.
- 0ca3ef7: Expose workflow run and Vercel deployment references for failed MCP invocations instead of opaque workflow error payloads.
- d594b94: Separate default memory namespaces for agents mounted under different route prefixes in the same Vercel project.
- a6e72c4: `eve/self-modification` now uses the same AI Gateway model catalog validation as `/model`.
- 0e2e10d: Resolve eve project ownership from the nearest `package.json` that declares `dependencies.eve`, then classify its `agent/` or `agents/` shape. This avoids incorrect environment and CLI behavior in repositories that only use eve as development tooling.
- 30a6325: Add experimental Unicode tree and native streaming plan Slack activity renderers. The plan keeps stable top-level tasks, appends descendant lifecycle updates, and compacts completed streams to top-level work.
- 9de667a: Refresh workspace tooling and vendored dependencies, including stable Next.js releases and the latest Drives-capable Vercel Sandbox v3 beta.
- e83e50e: Update eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases (`@workflow/core` 5.0.0-beta.48). Sessions now claim their inbox hook in-process instead of taking an extra queue hop at start, so a new session reaches its first turn one delivery sooner.
- 00cc672: The experimental self-modification extension is bundled with eve, so registry installs no longer add a separate package.

## 0.51.0

### Minor Changes

- aae2631: Background workflow tools now execute as their task's durable workflow run, subagents can be invoked directly from waiting workflow tools and workflow sandboxes, and workflow `agent()` calls require a replay-stable `key`.

### Patch Changes

- fc123f4: Discover multi-agent projects from their `agents/` directory, add consistent `--agent` selection to agent-scoped CLI commands, and let `eve init --agents <name,...>` create or extend an agent workspace.
- b03290a: Preserve background execution for durable dynamic tools so replayed callbacks receive their task runtime.
- 6e630b4: Deploy conventional `agents/<name>/agent/` workspaces as inferred peer Vercel services at `/<name>/eve/v1/*`, with no generated `vercel.json` step.
- ecf0b6a: Prevent Vercel Blob file memory from receiving compressed responses with weak ETags that cannot be used for conditional writes. Blob reads now request identity encoding so memory documents continue saving as they grow.
- 4c45d2f: Fix file-memory setup failing after it creates a Vercel Blob store when the project uses Vercel CLI 57. Setup now connects the store without passing that release an unsupported output flag, so retrying repairs the partial setup normally.
- bad0813: Fix the sandbox base image so a non-interactive `bash -lc` login shell exits cleanly as `vercel-sandbox`. Ubuntu's default `.bash_logout` ran `clear_console` on exit, which wrote `TERM environment variable not set.` to stderr and, under `set -e`, turned a successful `exit 0` into exit 1 on Vercel Sandbox. `sudo` no longer warns about unresolvable sandbox hostnames, `$HOME/.local/bin` exists on `PATH` for user-scoped installs, and Node is root-owned on every architecture.
- f9b760a: Ignore unrelated ancestor `agents/` directories when resolving standalone projects so local CLI commands do not misclassify neighboring repositories as agent workspaces.
- 3cccd71: Preserve inherited channel audience metadata when local subagents persist adapter state. Public parent traces now continue capturing local child inputs and outputs while destination-specific redaction remains independent.
- 29b9056: Run approved background tool calls even when the AI SDK skips its input callback during resume.

## 0.50.0

### Minor Changes

- 70c8a2e: Store message and reasoning appends as plain deltas instead of repeating cumulative text. Streamed tool-input appends now use the same delta-only shape.

  Empty tool-input start markers no longer emit an append event; the first append contains actual input text.

  Extensions built against the previous dynamic-tool, channel, schedule, subagent, connection, hook, dynamic-skill, or dynamic-instructions capability contracts must be rebuilt and republished with this release.

### Patch Changes

- 5b90f3d: Fix approved tool calls silently not executing when task state or a dynamic skill announcement was injected on the resume step. The runtime context was appended after the approval response, so the AI SDK skipped the approved tool and providers rejected the prompt with errors like `No tool output found for function call`.
- 884cba8: Prevent approving one tool call from auto-authorizing other already-pending calls with the same approval key. Existing approval prompts now remain independent, while `once()` still auto-allows calls proposed after the pending requests are resolved.
- 2b52714: Reduce the published sandbox image by avoiding a duplicate ownership-only layer while preserving global npm and pnpm installs for sandbox users.
- ffcd817: Bundle eve's private integration catalog into the published package so setup runtime code and TypeScript declarations no longer reference an unavailable workspace dependency.

## 0.49.1

### Patch Changes

- 23a4b59: Use version-matched GHCR images for Docker and microsandbox while Vercel Sandbox uses VCR. Publish each eve sandbox image version to both registries.
- d8c58bd: Add `memory/file` and `eve integration setup file-memory` to provision a dedicated private Vercel Blob store automatically. Deployed file memory now prefers `EVE_MEMORY_BLOB_*` credentials while retaining generic `BLOB_*` bindings as a fallback.
- 6a5fd36: Make `eve add --overwrite` also replace files generated by eve-owned integration setup flows, including Photon channels.
- 86539ee: Add an internal experimental Slack status renderer for explicit agent activity reports and delegated work lifecycle. Activity updates do not start or steer model turns.
- 4f29a21: Allow `EVE_SANDBOX_IMAGE_TAG` to override the version-derived tag used for eve's default sandbox images.
- 2ea5d60: Allow the default `fileMemory()` backend to use an attached Vercel Blob store when its OIDC token is available from the request context instead of the environment.

## 0.49.0

### Minor Changes

- 1ee8fa9: Session creation on eve, MCP, and authored channels now returns as soon as Workflow accepts the run. Concurrent first messages on one channel address are settled inside the workflow, racing `operationId` requests may return different candidate IDs that callers resolve after startup, and Workflow starts target known deployment IDs without resolving a latest-deployment sentinel.

### Patch Changes

- 68d44b5: Addressed `/add <item>` confirmations now remain responsive in the dev TUI.
- b20c2aa: Add Browser Use to the `eve connections add` picker. The generated MCP connection reads `BROWSER_USE_API_KEY` into Browser Use's required API-key header without adding Vercel Connect.
- 0172af9: Preserve parent turn identity when dispatching a subagent after a parked child resumes, preventing handle-store corruption and fatal session failures.
- fbc89e5: Registry items can now declare optional pnpm packages with build scripts. Before installation, eve asks whether to skip those packages, allow their scripts, or abort, and records the choice in the owning workspace policy.
- 3f20c80: Add optional `audience` on Slack proactive `receive` / `ctx.send` targets so webhook and schedule handoffs can pass channel visibility without an extra Slack API call.
- a40ebb0: Update Eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases, which includes performance and stability improvements.

## 0.48.0

### Minor Changes

- e219a6a: Reduce channel turn latency by using optimized session resumes, routing work to the deployment that accepted it, and running ordinary same-deployment turns without a child-workflow handshake. Turns that need sleep, background work, runtime actions, or cross-deployment execution continue in the existing child workflow without repeating completed steps.

### Patch Changes

- 62546ab: Continue message turns when any channel cannot retrieve an attachment, and expose a safe retrieval error to the model. Authenticate Microsoft Teams Bot Connector attachment downloads with the configured bot credentials.
- f43525a: Preserve trace content across principal-forwarding remote agents by intersecting the parent's directional capture ceiling with each trusted receiver's policy. Origin audience remains immutable across hops, private content requires explicit approval on both sides, and malformed or mixed-version assertions degrade to metadata-only.
- b7321c9: A tool's `execute` can now be a Workflow body: start it with `"use workflow"`, write helpers as `"use step"` functions, and use `createHook`, `createWebhook`, and `sleep` from `workflow` in the body and `start`, `getRun`, and `resumeHook` from `workflow/api` in steps. eve runs each call as a durable run and, by default, parks the turn until it returns. Import `ask` from `eve/workflow` to ask the human on the channel — it returns the hook the answer resumes, so it can be awaited or raced against a `sleep` deadline — and the request stays answerable even after the turn that started it ended. A workflow body may be an async generator whose `yield`s are durable progress. `ctx.abortSignal` aborts on cancellation, and the run waits a grace period for steps to stop and `finally` to clean up. With `execution: "background"` the model gets a receipt and is woken with the result. eve also serves the Workflow webhook route so `createWebhook()` URLs work.
- 3e2abe5: Replace the Dev TUI's single-item `/add` browser with a channel and integration planner that installs ordered batches, preserves completed results and failures, and installs explicitly addressed items directly.
- 453d194: Add Neon to the official connection registry and support app-scoped Vercel Connect setup.
- 1d78323: Fix deliveries to persistent subagent inboxes by projecting current caller metadata through the destination wire schema. Versioned migrations are now pure, immutable data transforms enforced by the wire guard.
- d1b3439: eve now owns the full OpenTelemetry lifecycle it registers: declared metric readers are flushed on `forceFlush` and shut down on `shutdown`, and declared auto-instrumentations are disabled at shutdown, so metrics recorded near teardown are exported instead of silently dropped.
- 9ed9d29: Reduce new-session startup latency by returning the session ID as soon as Workflow accepts the run instead of waiting for its command inbox. Hook claims and session initialization also start together so the first turn can begin sooner, and `session.send()` retries the brief inbox-readiness gap three times with exponential backoff.
- 1d74287: Present model, channel, integration, and review setup as one cohesive fresh-agent onboarding journey.
- 859151e: Cancel only the active registry item when setup is interrupted, then report installed, failed, and cancelled selections in order.
- 3c16df6: Publish instrumentation lifecycle events when sessions expire, reset, close, or fail outside an agent turn. Terminal paths now flush providers and release local trace retention state.

## 0.47.7

### Patch Changes

- b0799b3: Preserve built-in tool behavior through compiled and runtime descriptors, so authored replacements, delegation, task controls, request input, and provider tools use the selected source instead of name-based runtime inference. Replacing bundled artifacts now invalidates resolved-agent caches so redeploys expose newly compiled skills consistently.
- b9eb1b2: Keep `eve/next` from claiming a host application's Workflow world, so `withEve` can coexist with `withWorkflow` in one Next.js app.
- 0a1ad48: Resume sessions with dynamic tools persisted by older eve versions without crashing during callback restoration.
- aafcb34: Keep `clientContext` scoped to its model call so earlier client context no longer accumulates in later session turns.
- f2c96a1: Spans held for a parent that never ends are no longer lost or buffered without bound: eve's span-filtering processor now drains them to destinations on `forceFlush` and `shutdown`, and caps how many a stuck parent can hold.
- 7a7da6d: Reconstructed durable spans — `invoke_agent`, `agent.channel.delivery`, and `agent.approval` — now carry their channel audience on the parent context, so destination export policies see the real audience instead of `unknown` and apply the correct export and redaction decisions.
- 6a8340f: Skip durable caller bookkeeping steps for root session turns that have no delegated caller.
- ee5e4c7: Headless registry setup continuation commands now preserve answers supplied in earlier steps, so multi-question setup flows can resume without looping.
- c72dc2e: Adds `eve/local-dev`, whose `getLocalDevCapability()` gives authored code the
  authored application root and a lease-based way to pause the authored-source
  watcher while mutating that tree. The capability is scoped to executions
  initiated by same-machine requests to `eve dev` and remains available across
  durable workflow steps and local subagents; deployed runtimes and
  remote-attached clients receive `undefined`.
- 6a8340f: Workflow run attributes now persist in parallel with turn-result delivery while remaining joined to the durable step, removing the observability write from the user-visible settlement path.
- 1982202: Pre-allocated session trace seeds now consult the configured OTel sampler, so `$eve.trace_id` workflow attributes are only stamped for traces the sampler will actually record. Previously an `always_off`, ratio, or custom sampler could leave links to traces that were never exported.
- b7ac284: The self-modification subagent can now install items from the configured eve
  registry. A new `selfmod__registry_add` tool runs `eve add <address>
--non-interactive --skip-setup` in the application root under `eve dev`,
  pausing the authored-source watcher for the whole install and reporting the
  item's declared environment variables that are still unset. Failed dependency
  installs restore tracked project files and return a sanitized, structured reason
  instead of implying the project was untouched. Items that declare a setup flow
  or multiple components are never partially installed: the local dev TUI now
  opens their existing setup panel automatically, while headless development
  reports the command that finishes them, so no setup question is answered by the
  model.
- 7a415bf: Emit one framework-owned agent trace tree from managed OpenTelemetry runtimes. Legacy instrumentation keeps its existing span hierarchy, and authored AI SDK telemetry integrations continue to compose with eve's structural spans.
- bc2a1f6: Add readline-style Ctrl+B/F and Alt+B/F cursor movement to editable fields in the eve TUI, including common modified-arrow terminal sequences.

## 0.47.6

### Patch Changes

- 63f2e07: Run `Workflow` programs with the official AI SDK code-mode runtime while preserving eve's durable subagent accounting and event stream.
- 450681a: Upgrade eve and newly generated projects to Zod 4.5, with lazy schema compilation for faster internal validation and substantially lower schema memory overhead. Boolean-only checks now use Zod's validation fast path instead of constructing full parse results.

## 0.47.5

### Patch Changes

- e0317ff: Add Supermemory as a memory provider in the official registry. Run `eve add memory/supermemory` to install the provider and create a principal-scoped memory slot.

## 0.47.4

### Patch Changes

- e2e055c: Instrumentation providers can now define a `tracePolicy` to independently control event admission and input or output content capture. The deprecated `capture` setting continues to work through an equivalent policy mapping, while providers that omit both settings capture content only for public audiences.
- 6b111ed: Exposes `metricReaders` on `otelIntegration()` so destinations can declare OTLP metric readers alongside span processors. Readers from every destination are collected in declaration order and passed to `registerOTel`, which builds the process's meter provider. Also adds the metrics API surface to the vendored `@opentelemetry/api` declarations so user-land instrumentation code can typecheck against `metrics.getMeter()`.
- a0c33dc: Allow `connections/` modules to use `defineDynamic` for caller-specific MCP and OpenAPI connection sets resolved at session or turn boundaries. Dynamic connections participate in ordinary discovery, auth, approval, and qualified tool calls, fail closed on resolver errors, and pin durable authorization to a stable resolved instance.
- 4264f03: Preserve completed tool results across sequential approval and authorization pauses so resumed model calls do not repeat successful tool executions.
- fde3161: Ensure the workspace CLI restores missing compiled vendor modules before rebuilding itself.
- cfc82cc: Refactor internal instrumentation ownership and execution wiring without changing session tracing behavior.
- 69e9bff: Instrumentation trace policies now always receive the active agent's canonical ID, including for configless agents and cancelled turns. Explicit provider policies must be bound to an agent before events are published.
- f062299: Slack channels can now handle signed slash command payloads with `onSlashCommand`, including command arguments, actor and channel identity, trigger metadata, and workspace-scoped Slack API access.
- 3bdcb88: Align local agent invocation and tool execution spans with the OpenTelemetry GenAI agent conventions. Agent turns now emit usage-bearing `invoke_agent` spans, model calls emit `chat` directly beneath `agent.step` without a redundant `ai.streamText` wrapper, tool calls emit `execute_tool` spans, and terminal failures include `error.type`. In experimental provider mode, channel requests use `agent.channel.request`; legacy instrumentation retains HTTP-semantic route names. The first terminal delivery for a turn parents its invocation, and Workflow SDK spans started from agent contexts remain on a separate trace. These naming changes advance the Agent Trace schema to version 3 while local readers retain version 2 compatibility.
- d87cf40: Add an `onShortcut` hook to the Slack channel for message and global shortcuts. Shortcut handlers receive normalized payload data and workspace-scoped Slack API access.
- a637227: Keep conversation sessions active when AI Gateway requests require billing setup or hit free-tier model restrictions, so users can resolve the plan limit and retry in the same thread.

## 0.47.3

### Patch Changes

- 9d28f89: Identify requests from the `eve dev` terminal UI with an `eve-tui/<version>` User-Agent product token while preserving caller-supplied User-Agent values.
- cace2c5: Add the internal versioned protocol and reducer used by channel activity renderers.
- 76f1bbd: Show authored-source rebuild and load progress in the `eve dev` status bar, even when server logs are hidden.
- 44c6af2: Report root, delegated work, action, and blocker lifecycle to activity collectors.
- b8a635c: Generated Sign in with Vercel Web Chat starters now place the account control at the top-left, opposite the new-chat action, with a smaller profile image.
- 05b12e3: Instrumentation-provider content delivery now depends only on each provider's `capture` declaration: providers that declare `capture: "content"` receive full event content regardless of channel audience or OpenTelemetry `tracePolicy`. Separately, a `tracePolicy` that drops the eve trace no longer disables AI SDK telemetry: metadata-only AI spans (model, tokens, and timing, without message content) are still emitted into the ambient Workflow trace, and `agent.session` is not emitted.
- 17d2445: Keep earlier Slack approval cards visibly settled when several approvals share one message and are answered out of order.
- 55649a5: Preserve normal follow-up messages while an approval with responder authorization remains pending.
- 3c8f2fe: Collect and render activity independently from the root agent session.

## 0.47.2

### Patch Changes

- c77faa5: Use `openai/gpt-5.6-luna-fast` as the default model for config-less agents, new projects, and the setup model picker.
- edc6127: Large authored dependency graphs no longer crash `eve dev` or `eve eval` while preparing the final host. Dynamic capabilities are now transformed only while preparing the authored generation.

## 0.47.1

### Patch Changes

- 624d07d: Show the agent card and an editing-only prompt while `eve dev` builds the local agent, and simplify the card to branding, agent name, and a Tip. Text typed during startup is preserved for the initialized terminal UI, while submission remains disabled until startup completes.

## 0.47.0

### Minor Changes

- 52e89ef: Add `delete()` to the runtime sandbox handle for permanently deleting the current session sandbox and reprovisioning it on the next access. Docker handles stay bound to one physical container, and sandbox `onSession` callbacks now receive session metadata through `ctx` while using `use()` for sandbox access.

### Patch Changes

- a3b23c0: Eval contexts and sessions now expose a formatted `transcript` of observed user and assistant messages, which can be passed directly to an LLM judge for multi-turn conversation grading.
- 56514d9: Models with slug ending in `-thinking` are now resolved to the
  correct model instead of failing with `does not have known AI Gateway context window metadata` error or silently using the base model's context window.
- 41c8286: Restore Bash process substitution in Vercel sandboxes by providing the standard `/dev/fd` path whenever eve creates or resumes a sandbox session.
- bdb3973: Preserve schedule provenance when a handler starts a session with user credentials. Scheduled background-task launches now stay silent instead of sending a launch acknowledgement, and schedule-created workflow runs expose `$eve.schedule` for attribution.
- fccbf2b: Fix a TypeScript error in the generated Web Chat `tool.tsx` where `trimEnd` was called on `string | number` values returned by the tool output helper.

## 0.46.1

### Patch Changes

- 16c8b63: Expose a replay-stable `callId` to MCP and OpenAPI `providedArguments` callbacks so connection tools can derive per-call idempotency keys.
- e2d9162: Update the Linq channel adapter to preserve supported text decorations, including bold, italic, strikethrough, and underline, in outbound messages.
- fbc3080: Add Shopify registry setup for searching products and building UCP carts and checkouts. Setup now generates an anonymous UCP profile that the connection advertises in production.
- 2af4a4c: Tool inputs now stream through the durable event protocol as `action.input.appended` before the matching validated `actions.requested` event. Each event stores only its raw delta and UTF-16 offset, while the default message reducer exposes cumulative raw input on `dynamic-tool.inputText` in the `input-streaming` state. This advances the stream protocol to version 24; when assistant text precedes a tool call, `message.completed` now arrives before that call's streamed input events.
- 122f565: Add a local dev TUI `/info` command that shows the same application, artifact, diagnostic, and messaging details as `eve info`. The human-readable report now begins directly with its application details instead of repeating an `eve Info` heading.

## 0.46.0

### Minor Changes

- 1d79217: Emit traces for every audience by default while recording content only for public conversations. `tracePolicy` can explicitly disable emission or select directional content capture, and existing boolean policies retain their current behavior.

### Patch Changes

- 47b3e48: Static authored definitions now remain build-only, while runtime entries and their assets use the same bundling semantics in development and production.
- 9c0a138: Replace the eve TUI's separate banner and text header with a startup card showing the installed version, active model, and the instructions, tools, skills, subagents, and schedules loaded by the agent.
- 7acb4ec: Include the original message body when Slack users share a message into an eve conversation. Agents now receive Slack crosspost content alongside distinct top-level comments without repeating content already present in the comment.

## 0.45.2

### Patch Changes

- 295e534: Add a bounded `fileMemory()` provider with scope-partitioned indexed documents, a 4,000-character recalled-context budget by default, and model-facing save and remove tools. `eve dev` uses shared process-local storage, configured Vercel deployments use Blob, and every other environment requires an explicit backend.
- 5934d69: Prevent long local Workflow deliveries from timing out and replaying an in-flight turn. Explicit local delivery timeout overrides continue to take precedence.
- 8d2d91e: GitHub, Linear Agent, and Linq registry items now install Vercel CLI 58.5.1 or newer for guided setup. Linq setup no longer tries to infer CLI compatibility from connector creation errors.
- 295e534: Upgrade the vendored Vercel Blob SDK to 2.8.0 and copy its upstream TypeScript declarations so blob-backed file memory stays aligned with the installed SDK.
- 79c5514: Cache AI Gateway model metadata for five minutes and refresh immediately on a cache miss, while continuing to fall back to cached metadata when refreshes fail.
- 17e37f1: Stop producing AI SDK telemetry spans when `tracePolicy` rejects an agent trace.
- a5917cd: Identify pending tool approvals as trusted runtime state so newer user messages can revise or supersede them without being mistaken for injected approval text.

## 0.45.1

### Patch Changes

- a3a5ddd: Show the eve favicon in browser tabs for the default deployed app and generated Web Chat apps. Web Chat scaffolds also include an Apple touch icon.
- 5664cc0: Add first-class path-authored memory providers with scoped recall, capture, replayable provider tools, and compaction-safe recalled context.
- b55d036: Agentcard setup now uses the correct MCP discovery and creation identifiers, then writes the selected connector into the installed connection template.
- fdba4e0: Scope every extension contribution through one mount-namespace policy so multiple extensions can contribute flat `instructions.md` files without collisions. Extension-owned agent singleton slots such as instrumentation are now rejected during discovery.

## 0.45.0

### Minor Changes

- b3cf8ee: eve now compiles framework defaults, authored files, extensions, overrides, and in-memory modules through one authoritative source graph, with replaceable default config, sandbox, home, health, and inspection routes plus agent-info v3. Built-in tool definitions move from `eve/tools/defaults` to individual `eve/tools/<name>` subpaths.
- 6252784: Move provided tool definitions and capability-specific helpers to dedicated `eve/tools/*` entrypoints. Replace the removed `defineBashTool`, `defineReadFileTool`, `defineWriteFileTool`, `defineGlobTool`, and `defineGrepTool` factories with the corresponding reusable definitions.
- f439e3d: Persistent subagent sessions are now the default: subagent tools expose `agentId`, completed children remain available for follow-up messages, and eve publishes the `<agents>` listing automatically. Remove `experimental.subagentPersistentSessions` from agent configuration; `false` is no longer an opt-out.

### Patch Changes

- 4a18994: Keep tools available during follow-up turns while an earlier tool approval remains unresolved, allowing unrelated work to continue without resolving the pending call.
- d2995e1: Stamp Workflow runs with whether eve-managed OTEL tracing is enabled so dashboards can distinguish Workflow-only runs from enabled but unsampled traces. Session titles remain available alongside that metadata.
- dfe0d18: Expose resumed session catch-up as a distinct `resuming` frontend lifecycle state so hydrated conversations do not show active-turn controls before an in-flight turn is confirmed.
- 659774f: Refine generated Web Chat with a single Send or Stop composer action, faster question controls, and compact tool calls. Bash commands get a terminal view, while focus states, spacing, typography, and the composer backdrop are polished.
- fc52796: Allow framework features to derive ordinary source slots from other selected modules through dependency-aware programmatic templates, with consistent composition and module-map hydration.
- 2be67fa: Agent trace identity is now established before workflow execution begins, allowing workflow runs and OpenTelemetry spans to refer to the same trace from the outset. Delegated agents inherit the parent trace, while already-running sessions retain their current behavior.
- 7ed4fb1: Workflow session, subagent, and turn rows now include `$eve.trace_id` when a sampled agent trace is available, allowing workflow views to open the corresponding OpenTelemetry trace directly. Rows without an exported agent trace omit the attribute.
- 0bc8432: Integration setup banners now describe the integration being configured instead of showing eve's generic framework tagline.
- 3274eee: Send remote-agent Vercel OIDC credentials in both the bearer and trusted-OIDC headers so `vercelOidc()` can reach eve agents behind Vercel Deployment Protection.
- ae83a08: Update the generated Web Chat starter to close completed reasoning without delay, soften the header-to-content boundary only while content scrolls beneath it, and enable global font antialiasing.
- 80571ee: Show declared environment variables and an eve setup link after adding a registry integration from the dev TUI. Chat SDK adapter links open the integration page's Configure section.
- 7c5a69e: Keep durable agent sessions on their persisted OpenTelemetry trace instead of rotating after 200 turns. Agent Trace schema version 2 relies on native trace parentage instead of window, root-session, and duplicated parent-lineage attributes.
- f38eaf1: Internal cleanup of the experimental background-tasks plumbing: centralized task-view schemas while preserving strict projection and broad tool-output contracts, removed a duplicate task tool-name set, established one task inbox-token import path, and shared serialized-context key-name constants. No behavior change.
- cfa90d6: Telegram now supports HITL authorization challenges.
- d79de0b: Expose channel-native receiver identity in model context, plus exact mention state for Slack, Teams, Telegram, and GitHub comments.
- 687c371: OpenAI and Anthropic model calls now receive privacy-preserving end-user safety identifiers derived from the active session caller when the agent has not provided one, including calls made during context compaction.
- 8e5d9b2: Add `j` and `k` as down and up shortcuts in non-editing TUI menus and the trace viewer while preserving normal text input in prompts, search fields, and editors.
- 7eae011: Accept Vercel OIDC tokens issued from the global issuer in `vercelOidc()` and `verifyVercelOidc()`.
- c6f9c85: Trace capture policies now receive the originating channel's type, letting a policy sample by channel (for example retaining interactive traffic while dropping scheduled runs). Policies that ignore the field are unaffected.

## 0.44.4

### Patch Changes

- dbfa01c: New standalone projects created by `eve init` now include a `README.md` with templated project and development instructions.
- 5a029d9: Allow `justbash({ customCommands })` to register trusted host application commands in live just-bash sandbox sessions.
- 2bbb775: Pass the app installation workspace id to function-form Slack bot token providers across events, interactions, proactive sends, and private file downloads.
- 2a34f75: Chat SDK direct-message channels now support HITL authorization challenges.
- 1b1f2dd: Resume an existing Web Chat session's active response even when its durable history still ends at the previous turn boundary.
- 8f2bf7a: Add `eval` and `deploy` scripts to newly scaffolded eve projects.
- bca1304: Linq and Photon inbound messages now derive user auth from their message authors, allowing user-scoped connections to request authorization by default.
- 50488a1: `/add` in the dev terminal UI now accepts a registry item address. `/add channel/slack` skips the category and search screens and opens that item's details and confirmation directly, then runs the same installation, setup, add-more, and deployment flow as bare `/add`, which still opens the registry browser.
- 94a0952: Follow up to ten `web_fetch` redirects while rechecking each destination for SSRF safety. Non-success HTTP responses now return a plain-text failure result with the response body when available instead of failing the tool call.
- 4464e4d: Slack inbound messages now derive their text from Block Kit blocks and legacy attachments when the top-level `text` field is empty or a short fallback. Alert-style bot posts (sections, fields, headers, markdown blocks, tables, cards, carousels, containers, rich text, legacy attachments) previously reached the model as an empty message body; they now carry the visible message content, and fetched thread replies get the same treatment.

## 0.44.3

### Patch Changes

- ebf94fa: Session stream requests that ask for a durable tail index now close after replaying that tail, preventing Web Chat restoration through framework proxies from leaving local workflow listeners attached. Generated Web Chat apps also pin Shiki 3.23 to match the current Streamdown code plugin and pass type checking.

## 0.44.2

### Patch Changes

- e79dd2f: Generated Web Chat apps now include their new-session and resumable-session routes. Abandoned browser session streams also release their local workflow listeners instead of accumulating them across navigation.

## 0.44.1

### Patch Changes

- 7c99773: Linq setup now recognizes Vercel CLI versions that lack required trigger options and offers to upgrade the CLI from the `/add` flow instead of reporting a generic connector failure.
- 02403b9: Dynamic tool callbacks are now identified by tool name and phase instead of byte offsets in the authored source. Editing an agent file no longer risks a parked approval replaying the wrong tool: after a redeploy or crash, parked calls run the latest deployed callback code under the same name, and a tool that no longer exists fails closed with an explicit error. Session-scoped resolvers may run once more on resume to rebind callbacks, so keep them idempotent.
- 84ddb09: Apply release-age policies during project and extension setup instead of bypassing them. New standalone pnpm projects use strict enforcement, while projects inside an existing workspace retain that workspace's policy.
- 85b2dc8: Redact model, tool, approval, and delivery content from hosted instrumentation for private and unknown channel audiences. Content-denied Workflow runs now carry a metadata marker and omit their content-derived title so dashboards can exclude them without reading the event stream. Local `eve dev` tracing continues to retain content for unknown TUI and HTTP sessions.
- a4fd288: Add declarative `resume: true` and imperative `resume()` support for replaying durable frontend sessions and following in-flight turns. Generated Web Chat apps now keep session IDs in `/s/{sessionId}` URLs, restore conversations on reload, and provide a sessionless `/s` route for starting a new chat.
- 923921c: Give models runtime-authored task state after background work starts so initiating turns acknowledge launch, partial task wakes stay silent, and settled cohorts produce one combined report.
- 673def2: Allow `useEveAgent` message sends with `turnPolicy: "steer"` while a turn is active, keeping the local projection attached to the durable replacement stream. Generated web chats now keep the composer enabled during responses and steer by default when a follow-up is submitted. Cancelled turns preserve their accepted user input in durable history, so replacement turns retain the interrupted request as context.

## 0.44.0

### Minor Changes

- 47e8b64: Make traces public-only by default while retaining unclassified HTTP/TUI sessions in zero-config local tracing, and add composable input/output redaction, span filtering, and attribute filtering to the export pipeline.

### Patch Changes

- beba1a2: Prepare the TypeScript path alias and Next.js compiler settings before `eve add channel/web` installs the Web Chat registry item, so fresh agent projects build without manual `tsconfig.json` changes.
- 830dd40: Classify built-in messaging channel metadata by conversation audience.
- 4da95bb: Fix dynamic tool builds when callback parameters use destructuring defaults by forwarding the original arguments through the durable callback wrapper.
- 4ed62a7: Render `ask_question` prompts as visible, vendored AI Elements forms in generated Web Chat apps, with vertical single-choice options and freeform answers submitted through eve's structured input response API.
- e43d9cb: Add an optional audience classification to channel instrumentation metadata.

## 0.43.0

### Minor Changes

- 1390675: Background tools can now report a delegated task's terminal result in-process via `task.send({ kind: "complete" | "fail" | "cancel", ... })`, without minting a callback URL.

### Patch Changes

- 1c2684a: Add the native Agentcard MCP connection to the registry through Vercel Connect.
- f3f4f4a: Allow in-process background tool executors to report progress and terminal results through `task.send`. Progress updates now use executor-neutral coordinates internally, and background task types are exported from `eve/tools`.
- 7de783e: Existing Linq account setup now fetches the phone numbers assigned to the partner API token, then lets you select the numbers for your agent.
- 3ec0e5b: Route model-facing session history through one prepared view so dynamic resolvers, compaction, instrumentation, and model calls receive a consistent conversation without changing durable history.
- b57c965: Forward the active caller on persistent local and remote subagent continuations so user-scoped connections resolve for the current turn without inheriting the previous caller's authority. Upgrade both remote-agent deployments before resuming existing persistent sessions; create-only receivers reject forwarded continuations rather than falling back to service authority.
- 3811d81: Update the project scripts after `eve add channel/web` so `pnpm dev` starts the generated Next.js app.
- be9be27: Make dynamic tool approval, execution, and output callbacks durable across cold starts. Non-serializable callback captures now fail with an actionable error instead of losing values during replay.
- 1390675: Add generic background `defineTool` execution so authored tools can return `task.delegated()` receipts and run through the durable task lifecycle without subagent-specific harness branches.
- 99de091: Run local and remote subagents through generic background `defineTool` execution when `experimental.tasks` is enabled, preserving durable task receipts, HITL, cancellation, and child stream events.
- f3f4f4a: Give the parent model runtime-authored task state on background wakes so related intermediate results can stay silent and settle into one consolidated report.
- 3811d81: New npm, Yarn, and Bun agents no longer receive an obsolete AI SDK package-manager pin. Web Chat installation now preserves the AI SDK version already declared by the agent, avoiding npm `EOVERRIDE` failures.

## 0.42.0

### Minor Changes

- a43e14f: Prevent channel HITL responses from carrying channel-local metadata into strict session-inbox payloads. Channel and session `respond()` calls now accept exact response literals or values proven by `parseInputResponses()`, rejecting imprecise `InputResponse[]` values that could have erased extra keys.

### Patch Changes

- f2169fa: Remove the `task_sleep` framework tool. Task-mode parents now rely on lifecycle notifications instead of model-paced waits.

## 0.41.0

### Minor Changes

- 0569638: Add a first-class Linq iMessage and SMS channel with managed Vercel Connect and portable credential setup paths. Connect setup can provision a new Linq account and line or connect an existing account with its partner API token.

### Patch Changes

- bdf5f63: Improve the generated web chat experience with immediate thinking feedback, a disabled composer while responses stream, clearer cancellation controls, and visible turn failures.
- c47350f: Rebuild untransformed session-scoped dynamic tool executors and approval policies on durable continuations so dependency-created tools remain available after replay.
- c47350f: Update Teams tool-approval cards only after approval settlement, with the outcome and the Teams responder who acted.
- 9e19fa4: Keep active client streams attached across authorization parking boundaries so connection callbacks resume browser chats automatically.

## 0.40.0

### Minor Changes

- 2838bb3: Remove `task_peek` from experimental background tasks and include completed results and failures directly in task notifications. Conditionally delivered task wakes can remain silent when that result was already covered by an earlier response.

### Patch Changes

- e843b4d: Registry browsing now uses titles returned by the catalog, avoiding a separate request for every displayed item.
- 899e079: Keep `eve info --json` output valid JSON by omitting the CLI banner.
- cda9539: Redact brokered credential transforms when sandbox network policies are written to bootstrap logs.
- 87c61a1: Update eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases, picking up a replay-determinism fix for branch wake order under concurrent replays.

## 0.39.3

### Patch Changes

- c2bfee1: Keep top-level sessions in an independent `agent.session` trace while preserving shared trace context for local and remote subagents.
- 9a7964b: Add a configurable, development-only `@eve/self-modification` source-editing subagent that mounts authored agent source read-write, exposes its instructions through an extension, and uses structured file tools to inspect and safely update source.
- 542c380: Preserve the configured `turnPolicy` on built-in and custom channels, and restore the option for Slack channels.
- 75bd9c8: Allow extension-owned external dependencies to use ESM-only packages that do not expose a CommonJS entry.
- 6fc904d: Session inbox hook payloads are now a validated, versioned wire format following eve's existing durable-format idioms. Producers inspect the target hook's wire capability and encode the shape its pinned consumer understands, including sessions created by eve 0.30.8; readers migrate legacy shapes forward and reject unknown versions instead of reinterpreting them.

## 0.39.2

### Patch Changes

- 33db9a4: Improve non-interactive setup recovery: `eve add` now reports terminal outcomes on every path and includes non-secret answer placeholders in blocked continuation commands. `eve link` and `eve deploy` also point non-interactive callers to eve's own project commands.
- 6e87b13: Allow extension packages to declare runtime dependencies that eve must keep external and preserve with their complete package files. Consumers receive these packaging requirements automatically without editing their agent config.
- 2c01eab: Rebuild untransformed session-scoped dynamic tool executors and approval policies on durable continuations so dependency-created tools remain available after replay.
- 5e5d91b: Fix `vercel.json` services detection when a Vercel Root Directory is configured. The framework integrations now read `vercel.json` from the framework app root first, so a `services` declaration next to the app wins over the linked repository root's `vercel.json` — matching where Vercel itself reads the file from.

## 0.39.1

### Patch Changes

- 9965cfc: Use `@vercel/otel`'s automatic context propagators when no custom propagators are configured.
- 1d857ca: Report agent files, dependencies, and configuration files changed when `eve init` adds an agent to an existing project, including when dependency installation later fails.
- c9d3e25: Wait for tool approval settlement before marking Slack approval cards as answered, so rejected approval responses leave the shared card open.
- 075dc1f: Tell coding agents that content-only instruction edits do not require reading the framework docs, while preserving docs-first guidance for eve framework changes.
- c6d6b3e: Add non-interactive `eve link` and `eve deploy` options for linking a named Vercel project and deploying from CI or coding agents without terminal prompts.
- e739c28: Coding-agent `eve init` runs now report the selected model and generated instructions file without changing the interactive human flow.
- 8a3288d: Parent `agent.action` OpenTelemetry spans to their replay-stable `agent.step` boundary instead of directly to the turn.
- 69c6f12: Let parent agents process background-task notifications without requiring a user-visible channel message. Human messages and input responses remain required delivery.
- 7995d57: Add `ctx.isDMOrPrivateChannel()` to Slack message handlers so agents can detect DMs, group DMs, and private channels without parsing raw events or implementing their own Slack API fallback.
- 8180633: Use `Private message` as the Slack run title for DMs and private channels so sensitive message text never appears in run titles.
- 822dbff: Dev runtime generations now retain the compiled authored module graph instead of recursively copying the app and workspace source trees. Local rebuilds keep immutable runtime behavior while using substantially less disk space.
- 1473e2a: Capture package-manager command identity, termination, bounded in-memory output, and workspace probes as structured process results for consistent setup diagnostics.
- 97d166a: New eve projects now give coding agents direct documentation routes and a bounded authoring loop, including a local recipe for routine typed tools. This reduces redundant project and package discovery while preserving deeper guidance for approvals and other advanced behavior.
- e1ebb53: Emit durable `input.resolved` stream events with server-accepted human-input outcomes and responses so clients can persist and replay HITL state.
- f02bc3d: Keep pending tool approvals visible across follow-up turns and prevent those turns from issuing duplicate tool calls.

## 0.39.0

### Minor Changes

- 00c0a26: Promote ChatGPT subscription models to the stable `chatgpt()` API with Codex-owned authentication, automatic token refresh, `eve dev` recovery through `codex login` or `/model`, setup/source-authoring support, and local-only deployment safeguards. The deprecated `experimental_chatgpt()` alias remains available.

### Patch Changes

- 267a59a: Align the Sign in with Vercel Web Chat screen with eve's default status page while keeping the generated app name primary and Vercel branding confined to the authentication button.
- 7a140d4: Carry the one-run pnpm minimum-release-age bypass from dependency installation into the `eve init` development handoff so onboarding starts without a redundant policy failure.
- e8da571: Allow a child to return `parent.sandbox` from a `defineSandbox` callback, reusing the dispatching parent's live sandbox across agent sessions. Parent and child see the same files, processes, workspace, and sandbox home. A child that selects `parent.sandbox` cannot also declare managed workspace or skill resources; eve rejects that configuration before execution and requires either removing those resources or giving the child its own sandbox.
- 24f6c06: Eve now emits `workflow.stream.follow.read` spans while following newly created runs, measuring each event from its durable write timestamp to the reader without counting replayed events.
- 7a8f43b: Treat `eve init` targets as filesystem paths and classify non-empty targets before writing. When the generated initial Git commit fails, retain the repository and staged files and print the command to retry it.
- 4c1bd80: Remove `glob` and `grep` from the default agent tool set. Agents can opt into either sandbox search tool by exporting `defineGlobTool()` or `defineGrepTool()` from the corresponding tool file.
- 4af3b1e: Use canonical project discovery for project-scoped CLI commands, including instructions-only agents and commands invoked from descendant directories.

## 0.38.3

### Patch Changes

- 8b2a914: Authorize Slack HITL answers with `onInputResponse` before they resume a parked session. Omitting the hook preserves the existing submitting-user authorization behavior regardless of other Slack handlers.
- c2b9bbf: Slack `onEvent` handlers can now pass `title` to `ctx.send()` to set the run title without changing the message sent to the model.

## 0.38.2

### Patch Changes

- 250d67a: Bump `@workflow/*` packages to the latest 5.0.0 betas (`core` beta.42, `errors` beta.17, `world` beta.27, `world-local` beta.36, `world-vercel` beta.38, `world-postgres` beta.34). The development Workflow world now advertises spec version 6 (slot-numbered event ids), matching the updated local world.
- f9f29d3: Surface AI Gateway model catalog request failures during compilation instead of reporting unavailable models as missing metadata. Models with eve-owned metadata continue to compile without the catalog.
- 77de320: Let background task children send intermediate progress to their parent with `task_update`, using the existing local and remote child-to-parent transports. Remote task HITL is now presented only by the parent channel, finished agents continue through their original subagent tool with `agentId`, and the redundant `task_send` tool has been removed.
- 88f6ca9: Configure MCP channel endpoints with `route`, default them to `/eve/v1/mcp`, and derive OAuth protected-resource metadata paths from the MCP resource identifier.
- fe1ad3b: Search by item name when suggesting registry matches, so path typos such as `channels/slack` can still suggest `channel/slack`.

## 0.38.1

### Patch Changes

- d23467d: Allow extensions to contribute namespaced subagents, including their tools, configuration access, nested subagents, and directory-mount overrides.
- cb2fa2a: Configure MCP channel endpoints with `route`, default them to `/eve/v1/mcp`, and derive OAuth protected-resource metadata paths from the MCP resource identifier.

## 0.38.0

### Minor Changes

- 48c1105: Replace `stop()` on frontend agent bindings with `cancel()`. Cancellation now targets the exact durable turn through `MessageResponse.cancel()` while the binding stays attached through settlement.

### Patch Changes

- 8904392: Extensions can now contribute channels. Mounted channel IDs receive the extension namespace while their authored route paths remain unchanged.
- 4c3c475: Built-in inbound hooks can now return `title` to set the workflow run title without changing the message sent to the model.
- a7d34e5: Make Nitro-backed builds more reliable by preserving per-import conditional exports, keeping authored and vendored OpenTelemetry tracers on one registered provider, and running development worker close hooks during an explicit shutdown handshake. Workflow artifacts are now emitted directly instead of repaired through post-build string rewrites.
- bdd5a9b: Suggest close registry matches when `eve add` cannot find the requested item.
- ccc604c: Show `eve add` help and registry search guidance when no item is provided.
- abcd06d: Resolve project-scoped CLI commands from the nearest enclosing eve application when run from a nested directory.
- 775c061: Extensions can contribute schedules. Mounted schedule IDs use the extension namespace while cron expressions and handler behavior remain unchanged.

## 0.37.1

### Patch Changes

- 8bf1e5b: Render background subagent activity in one persistent dev TUI section across parent turns. Idle task wakes render while the prompt remains active, remote child streams use the authenticated parent proxy, and child boundaries finalize sections without later-turn cancellation closing unrelated background work.
- 046981e: Add experimental background tasks for local and remote subagents. With `experimental.tasks` enabled, subagent calls return durable task receipts; parents can inspect, continue, or cancel work while lifecycle notifications and human-input requests arrive asynchronously. Remote child streams are exposed through an authenticated parent-origin proxy so clients never receive remote credentials.
- d8cef1a: Scope create-once operations to the effective forwarded principal so two forwarded users behind the same trusted forwarder cannot adopt each other's session.
- 5d12328: Preserve a session-scoped dynamic model selection when the first turn is cancelled so later turns can reuse it without requiring a `turn.started` resolver.
- 10a09a1: Make failed `eve init` runs recoverable: new targets are cleaned up, preexisting empty targets are restored, and existing projects receive clear dependency-install recovery guidance.
- 8bf1e5b: The dev TUI now presents and routes approval or question prompts raised by background tasks while the parent session is idle, instead of leaving the task blocked.
- 046981e: Preserve remote task HITL response routes for loopback HTTP children and Vercel deployments configured with Protection Bypass for Automation. HTTPS remains required for every non-loopback remote child.
- 63726db: Polish the connection authorization completion page with a Vercel-styled success state.
- d8cef1a: Add authenticated create-once session requests through `operationId`. Concurrent or retried creates adopt the active session that first claimed the operation without dispatching duplicate input.
- 5ba9749: Add a secure MCP channel that reuses eve route auth and lets clients start, inspect, update, authorize, and cancel principal-bound durable agent invocations over MCP 2026-07-28 with a stateless 2025 compatibility path.
- 60e87ef: Keep active client turns connected while they are paused for authorization so responses resume automatically after the callback completes.

## 0.37.0

### Minor Changes

- fe691aa: Expose Vercel Sandbox Drives and allow authors to mount them when creating live session sandboxes.

### Patch Changes

- d0bb6af: Fix Sign in with Vercel Web Chat projects failing to load user-scoped Vercel Connect tools because the generated channel used a reserved issuer.
- 7ab7d97: Running eve without a command now initializes the current directory when no eve project is present, and starts development when one is detected.
- c77c661: `eve init` now asks whether to scaffold a non-empty current directory in place or create a named subdirectory. In-place scaffolds preserve unrelated files and overwrite generated paths; coding-agent and non-interactive launches must pass an explicit directory name.
- 456c0a5: `eve init` now scaffolds the current directory when no target is provided, including when launched by a coding agent.

## 0.36.0

### Minor Changes

- 2714386: `eve/sveltekit` now deploys the agent through Vercel's stable services model. On Vercel builds it generates an eve Build Output service and a `/eve/v1/*` service route instead of writing legacy `experimentalServices` to `vercel.json`. The `configureVercelJson` and `servicePrefix` plugin options and the `EVE_SVELTEKIT_SERVICE_PREFIX` export were removed; delete any generated `experimentalServices` block from `vercel.json`.

### Patch Changes

- 20a5201: Update eve's default agent model to `zai/glm-5.2`. New agents created with `eve init`, config-less agents, and the setup model picker now use GLM 5.2 instead of Claude Sonnet 5.
- ee8943b: Recover cancelled responder-authorized approvals after replay so the pending tool call remains cancelled and cannot hang while waiting for a consumed response.

## 0.35.0

### Minor Changes

- 3f92f7d: Instrumentation now records trace metadata without model or tool inputs and outputs by default. Set `recordInputs` or `recordOutputs` to `true`, or use `EVE_TRACES_CONTENT=on` for the automatic local trace spool, to opt into content capture.

### Patch Changes

- 9a07754: Recognize repository-style Vercel link metadata during guided setup, so Vercel Connect integrations can continue after Vercel CLI links a repository-backed project.
- 1cd563b: A model step that requests a tool approval (or question) and a subagent or remote-agent call in the same response no longer drops the approval. The harness now parks on both: the input request surfaces immediately, the delegation runs, and when its result arrives the turn re-parks on the still-pending approval instead of calling the model with a dangling tool call (`AI_MissingToolResultsError`).
- 02b7b7e: `githubChannel({ botName })` now also accepts a lazy resolver function, resolved on first use inside request handling, cached on success, and retried after a failure, so resolvers that depend on request-scoped credentials work in production. When `botName` is omitted, the channel falls back to the new `appSlug` field on `GitHubChannelCredentials`, then to `GITHUB_APP_SLUG`.
- 77eb819: Traced session and turn start events now carry portable trace context. Eval reporters can observe individual eval and traced-session starts, correlate completed results across every session trace, and read those contexts from artifacts and Braintrust metadata.
- df0804e: Instructions now accept `content` with an optional `system` or `user` role, and dynamic instruction resolvers have a lifecycle-specific typed API. User-role instructions enter durable conversation history at their static, session, or turn boundary; the legacy `markdown` form remains available as a deprecated system-role definition.
- a19c743: The local trace viewer now reads user messages and runtime actions from durable channel delivery and action spans, avoiding duplicate SDK tool details in `eve traces` output.
- 23c7354: Organize the internal harness instrumentation modules under a dedicated directory without changing runtime behavior.
- 891aed8: Fix authored-module evaluation on Windows when configured external dependencies resolve to absolute paths.
- df398a9: Update eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases, aligning the worlds with the `@workflow/core` beta already pinned.

## 0.34.0

### Minor Changes

- 11908eb: Tools and connections can now define optional `request` and `response` approval policies, while preserving the existing function shorthand. Response policies can authenticate the responder and return a tagged allow or rejection decision, and authorization token results can expose a stable provider subject.

### Patch Changes

- 82c1314: Instrumentation providers can observe durable inbound channel deliveries from processing start through the resulting turn terminal. OpenTelemetry destinations receive consumer spans under the session window, with traced HTTP requests represented as links rather than parents.
- 29313be: Reconstruct durable `agent.action` spans when runtime actions settle, including across worker replacement, and record each action's exact caller-accepted duration, kind, outcome, stable error code, and subagent usage. Remote eve sessions join the caller action trace through W3C `traceparent`; older receivers may ignore the header. Human approval waits appear as durable `agent.approval` child spans, while chat spans use standard self-contained model input and output attributes.
- 749581b: Instrumentation lifecycle events now use eve-owned payloads and flat event names, including `step.attempt.*` and durable `input.requested`/`input.resolved` boundaries, instead of AI SDK callback types and paired hooks. Existing spans and attributes are unchanged.
- 7770fba: Add an experimental Buzz ACP compatibility adapter that publishes threaded and top-level responses through the local Buzz CLI, prevents duplicate replies, and defaults to Buzz's owner-only author gate. Shared service agents must explicitly opt in to letting multiple accepted Buzz senders use the same eve authentication and connections.
- 3eba855: Post GitHub human-in-the-loop prompts by default so users can see and answer pending input requests in the issue or pull request thread.
- f06633b: Give every instrumentation lifecycle event a replay-stable `idempotencyKey` derived from durable eve identity, allowing providers to upsert one record across retries and worker replays.
- c90a459: Add the experimental `agent/instrumentation/` provider layout with durable lifecycle handlers, including user input boundaries and action settlement-time, outcome, error-code, and usage metadata, final setup context, reserved OpenTelemetry destinations, and coordinated flush and shutdown. OpenTelemetry singleton settings and destinations are exposed through `eve/instrumentation/otel`, and eve's AI SDK bridge composes with registered integrations.
- d304544: OpenTelemetry destinations can independently decline input or output content. Redaction covers span attributes, exception and custom events, and status messages without mutating spans shared with other destinations; `EVE_TRACES_CONTENT=off` now narrows only local traces.
- 084f8f1: eve now assembles its local OpenTelemetry runtime from declarative singleton settings and ordered destinations. The local trace spool is an ordinary span processor, and tracer-provider ownership, flushing, and shutdown are managed centrally without changing recorded spans.
- 3b43b3d: Instrumentation providers can choose metadata-only or content-bearing events. eve builds sensitive projections only when requested and keeps prompts, responses, tool payloads, exceptions, and opaque provider metadata away from metadata-only providers.
- 1528fda: Add durable operation-scoped state to instrumentation handlers, isolated by provider and automatically released at terminal boundaries. Bound each handler and persist start-handler abandonment so a stalled provider cannot block the bus or later receive a mismatched terminal.
- 760c14a: Allow canary builds to scaffold projects pinned to their exact package artifact URL.
- 4138e64: Publish durable lifecycle events for runtime actions and user input requests, including approval decisions that resume in another worker. Action terminals expose caller-accepted settlement time, exact outcome, stable error code, and subagent usage even when settlement crosses workers. Framework skill loads are also preserved in eval tool-call facts.

## 0.33.3

### Patch Changes

- 22975d3: Keep GitHub comment text separate from channel metadata so option replies can resume pending input requests.

## 0.33.2

### Patch Changes

- 89255bd: Update `@workflow/core` to `5.0.0-beta.41` to pick up event log corruption fixes.

## 0.33.1

### Patch Changes

- 7dd64d3: Messages no longer wait behind pending tool approvals: a follow-up message now runs as an ordinary turn while the approval stays open and answerable, and a later structured answer still resolves the original tool call. Pending HITL batches are stored as an ordered collection, so a turn that runs while an approval is open can raise its own requests without overwriting it; multiple approval answers delivered together resume safely in order. Sessions wedged by the old deferral release the held message on their next delivery.
- b1ce580: Add an opt-in Sign in with Vercel authentication variant for programmatically scaffolded Web Chat apps.
- 7dd64d3: Keep task runs parked when unrelated messages arrive while tool approvals remain open, and resolve later text approval responses before replaying deferred messages. Invalid persisted input request kinds now fail closed.
- e402672: Keep follow-up subagent dispatches in the active parent turn when a resumed runtime-action batch has lost its turn ID, preventing the session from failing while persisting the child handle.
- 8d6afc3: Scope Vercel CLI authentication checks to an existing linked team project, preventing an unrelated default CLI scope from blocking integration setup.

## 0.33.0

### Minor Changes

- ccaa596: Dynamic models and subagents now resolve without compiled fallbacks or placeholder configs. `defineDynamic` accepts only `events`; dynamic model handlers must return a concrete selection, while runtime model metadata is normalized and cached when the selection becomes active.
- 2dd193b: Channel message sends now use `turnPolicy: "steer"` by default, so accepted messages replace active turns through cancellation-backed steering without a separate cancel request. Set `turnPolicy: "queue"` on a channel or individual send to preserve the previous wait-for-completion behavior.

### Patch Changes

- 672c054: Add `eve set` with `--model` and `--reasoning` options for changing an existing agent's model settings, and add the same model settings to `eve init` for scaffolding.
- 1ee27be: Interactive setup now offers an explicit exit after `eve init` and runs Vercel login and project linking in place whenever Vercel-backed integration setup or deployment needs them.

## 0.32.0

### Minor Changes

- 1702f91: Tool approval responses now use `cancel` instead of `deny`, while retaining `approve` for the positive response, aligning the public protocol with the user-facing flow-control semantics.
- cbe7105: Allow authored hooks, tools, and channel callbacks to stop their active sandbox through `ctx.getSandbox().stop()`. Every built-in backend preserves the durable session for a later callback, and custom sandbox backend handles must now implement `stop()`.

### Patch Changes

- ea530ec: Update `eve add` to better support agent-based invocation of guided setup flows. Interactive setup links a Vercel project when needed; after each deployable setup, `/add` offers to add more by default, deploy to production, or finish.
- a29cc8e: Update the bundled AI SDK to 7.0.58 and the `@ai-sdk/*` providers to their latest minors.
- 39c76ca: AI Gateway models now use Exa by default for the built-in `web_search` tool. Agents can continue to select Parallel explicitly with `webSearch({ provider: "parallel" })`.
- 261af74: Photon setup now shows an existing project's dedicated number when available, rather than allocating and showing a shared fallback number.
- 55b5cc7: Teach newly scaffolded coding agents to discover integrations and follow the structured `eve add --headless` setup flow through completion.
- 91cca9a: Slack now posts tool input previews separately from approval controls so large inputs no longer inflate button callbacks and approvals remain responsive.
- 50f2d96: Conversation sessions no longer stall while an interactive authorization challenge is open: ordinary messages run as normal turns, while tasks defer unrelated input until their blocked authorization completes. Callbacks are bound to the exact challenge attempt and initiating connection principal, remain live across parked activity, and start a valid callback turn after the authorization park closes its boundary. Session timeouts are also honored during an open challenge, and `client.fetch` preserves query strings embedded in the request path.
- 7449917: Stop completed and cancelled todo lists from being re-injected as user messages after compaction. Lists that still contain active work continue to be preserved in full.
- 63a76f0: Local traces now record `agent.turn` with the turn's real duration instead of a zero-duration marker, and the separate `agent.turn.terminal` marker span is gone — terminal and transition events land on the turn span itself. `agent.session` window roots remain zero-duration markers because an idle session never closes.
- a159596: Export telemetry for every step of multi-step turns when an OpenTelemetry consumer groups spans by completed local segments.
- e1080e0: Reject HTML sign-in pages returned by Slack private file downloads and explain how to restore attachment access.
- 52000dd: Build tool input schemas authored with Zod 3 instead of crashing during JSON Schema conversion.
- f06e12e: Add a structured `eve add --non-interactive` flow with stable setup answers, component selection, and resumable setup blockers for coding agents.

## 0.31.3

### Patch Changes

- 0dbe7ef: Add `toolCall.providedArguments` to MCP and OpenAPI connections so applications can hide and supply application-owned arguments on every remote tool call.
- 53c05ff: Allow Linear channels to configure the accepted webhook timestamp skew for retry deliveries.

## 0.31.2

### Patch Changes

- 69244fe: Update eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases, keeping the core runtime and workflow worlds aligned.

## 0.31.1

### Patch Changes

- 2a141f0: Keep sessions resumable across eve deployment upgrades: sends now cross durable session hooks as the established `deliver` envelope (with a transitional single-payload mirror for sessions pinned to 0.30.5–0.30.8), and consumers keep accepting payloads persisted by those versions.
- 99982f7: Treat AI SDK `.devtools` like other generated directories: ignore it in `eve dev` watching, agent discovery, and source snapshots so generation writes do not recompile or warn.
- a497e8d: Preserve each tool executor's concrete return type through `defineTool`, so non-streaming tools no longer appear to return an async iterable. Allow `ctx.to()` to infer closed receive-target interfaces such as Slack's without requiring an index signature.
- fe9e7ef: Consume interactive authorization callback results once and keep targeted connection searches from replaying callbacks for unrelated connections.

## 0.31.0

### Minor Changes

- 40b09e6: Replace continuation-token session APIs with fixed, ID-addressed handles and consistent channel-local operations. This is a breaking migration across the following public surfaces:

  - TypeScript clients now use `client.sessions.create(input)` to start a session and `client.sessions.attach(sessionId)` to obtain a fixed handle; `client.session(...)` and continuation-token client state are removed.
  - Client, eval, frontend, fixed-session, and Slack message delivery now use positional `send(message, options)`. HITL replies use the separate `respond(inputResponses, options)` method, and `message` and `inputResponses` are mutually exclusive.
  - Custom channels use `from(address)` for channel-local operations, top-level `resolveSession(address)` to resolve the current owner, `attachSession(sessionId)` for an immutable session handle, and `to(channel, target)` for cross-channel delivery.
  - Slack message and interaction hooks expose `ctx.send`, `ctx.respond`, `ctx.cancel`, `ctx.compact`, `ctx.clear`, `ctx.reset`, and `ctx.resolveSession`. For generic events, the target is passed in each operation's options; `ctx.receive` and `resolveActiveSession` are removed.
  - Schedule handlers replace `receive(channel, { message, target, auth })` with `to(channel, target).send(message, { auth })`.
  - Channel event session identity moves to `ctx.session.id`, while `session.failed` includes `sessionId` in its event data.
  - The eve HTTP API keeps `POST /eve/v1/session` for creation and `POST /eve/v1/session/:sessionId` for follow-ups. Clear, compact, and reset move from continuation-token body routes to `POST /eve/v1/session/:sessionId/{clear,compact,reset}`; cancel and streaming remain ID-addressed.
  - Session message and control bodies no longer accept or return continuation tokens. Accepted asynchronous work returns HTTP `202`; no-active operation results omit `sessionId`, and inactive follow-ups return HTTP `409` with `code: "session_not_active"`, available as `ClientError.code`.
  - Canonical eve `onMessage` hooks can no longer drop an otherwise authorized delivery by returning `null`.

### Patch Changes

- 2054b9f: Agent-messaging `<agents>` listings are now announced as framework-injected user-role notes instead of assistant messages appended to history. This fixes parent resume failures on models that reject assistant-final requests (e.g. `This model does not support assistant message prefill` from Claude via AI Gateway) after a persistent child parks, keeps the announcement append-only so provider prompt caches stay warm, and the agent-messaging system prompt now declares the `[Agents]` note as framework-injected.
- 84c3dfc: Flush local development streaming response headers immediately so pending Workflow streams can be cancelled without accumulating listeners.
- b7a2a14: Dev runtime snapshots now mount workspace dependency packages in place
  instead of copying them. Only roots that host runtime-hydrated authored
  source — the app root, extension mount roots, and tsconfig path-alias
  targets — are still copied, matching how installed dependencies already
  resolved. In monorepos this removes the largest per-generation copy: a
  workspace-linked framework package (hundreds of files and tens of
  megabytes per rebuild) no longer lands under
  `.eve/dev-runtime/snapshots/`.

## 0.30.8

### Patch Changes

- e6f4808: Add a single `eve add linear` flow that installs and configures both the Linear Channel and Linear MCP connection.
- f51f866: Tools can now use async generators to stream preliminary output snapshots. eve publishes local snapshots as `action.partial` events before the final `action.result`, and the default client reducer exposes provisional output with `partial: true`.

## 0.30.7

### Patch Changes

- e5c9191: Add experimental agent messaging behind `experimental.subagentPersistentSessions` in `agent.ts`. Opted-in agents keep delegated children alive after they answer: each child is owned by a lifecycle handle, settles every turn with an explicit outcome carrying its per-turn token usage, and parks instead of terminating. The parent's subagent tools gain an `agentId` parameter to continue a parked child, discoverable from a per-model-call `<agents>` system injection that lists only parked (resumable) children. An omitted, empty, or unknown `agentId` starts a fresh child; continuing a child that is still starting or working fails with `AGENT_BUSY`. Without the opt-in, children keep running as one-shot tasks. The subagent tool input schema no longer includes the unused `description` field.
- bd21332: Cancelling a turn with running delegated children no longer leaks their handles as permanently `running`. The cancellation epilogue now parks each abandoned child as `"(cancelled)"`, so cancelled children stay resumable and later cancellations no longer stall retrying already-dead children.
- 1758161: Add guided GitHub channel setup through `eve add channel/github`. The flow provisions a Vercel Connect GitHub App, routes verified webhooks, scaffolds the channel, and explains how to install and use the app.
- 56de47b: Show far more of what local traces record in `eve traces`: span rows carry inline token/cost/tool chips, the header aggregates models, token totals, cost, and errors, and two new flags expose everything else — `--verbose` expands every span with all attributes and events, and `--json` dumps the full trace machine-readably.

## 0.30.6

### Patch Changes

- 7fa4d36: Accept unmodeled `SKILL.md` frontmatter when importing a skill from another runtime. These fields are no-ops in eve.

## 0.30.5

### Patch Changes

- 5ee18e2: Prevent successful local `eve invoke` commands from logging a spurious Workflow queue 503 while their temporary development server shuts down.
- d8fc092: Format registry search results as concise, width-aware entries and limit searches to 10 matches by default. Use `--limit` to request up to 100 results.
- 557000b: Add skills.sh as a built-in registry, so `eve registry search --registry @skills <query>` and `eve add @skills/<skill>` work without project configuration.
- 1953d20: Prevent sandbox abort listeners from accumulating across repeated operations in a turn.
- 7086776: Route session controls and follow-up messages through one durable command inbox shared by stable session IDs and rekeyable channel addresses.

## 0.30.4

### Patch Changes

- fc87d23: Dev runtime snapshots no longer copy the `.workflow-vitest` test cache. In
  workspaces that had run integration tests, this directory was duplicated into
  every generation under `.eve/dev-runtime/snapshots` — tens of megabytes per
  rebuild that nothing at dev runtime reads.

## 0.30.3

### Patch Changes

- 601fb13: Allow just-bash sandboxes to compose a custom filesystem around eve's durable, session-owned workspace.
- c8bd9c0: Allow declared local subagents to mount extensions under their own `extensions/` directory. Contributions, configuration, and overrides are scoped to that subagent and do not extend the root agent.
- 279b5e6: Use compatible POSIX search fallbacks in sandboxes whose `rg` implementation lacks the options required by eve, and surface command errors instead of reporting them as empty results.
- c10ca06: Allow dynamic subagents to declare compile-time `build.externalDependencies`, so their authored modules can safely use packages that must remain external before runtime resolution.
- 95b4183: Configure new Linear connectors to receive only Agent Session webhook events, avoiding unrelated default Linear webhook deliveries.
- 95b4183: Add guided Linear Agent channel setup through `eve add channel/linear-agent`. The flow provisions a Vercel Connect Linear app, routes verified Agent Session events, scaffolds the channel, and explains how to install and use the agent in Linear.

## 0.30.2

### Patch Changes

- 512808c: Allow agents to select Exa or Parallel for the built-in `web_search` tool by exporting `webSearch({ provider })` from `agent/tools/web_search.ts`. Parallel remains the default for AI Gateway models.

## 0.30.1

### Patch Changes

- dae6f73: Upload Vercel sandbox workspace seed files in one compressed SDK request instead of one request per file, substantially reducing fresh template build times for large workspaces.

## 0.30.0

### Minor Changes

- f43b22d: `localDev()` now grants the synthetic local principal based on the deployment (an `eve dev` or `vercel dev` process) instead of the request URL host, so a request `Host` header can no longer obtain local-dev access on a self-hosted server. The previously exported `isLoopbackRequest` helper is removed. The default eve channel now falls back to `[vercelOidc(), localDev(), placeholderAuth()]`, which keeps local dev working and rejects all production traffic.

### Patch Changes

- 021dbbf: Add `/new` as an alias of `/clear` in the eve dev TUI. It clears model-message history while preserving the current session and its durable resources.
- 136749f: Make `Ctrl+C` cooperatively cancel or steer a running turn like `Esc` in the eve dev TUI. At the idle prompt, the first `Ctrl+C` now shows an exit warning and a second consecutive press exits.
- 13420ab: Allow dynamic subagent resolvers to return `defineRemoteAgent(...)`. Session and turn selections can now conditionally expose a remote deployment and change its runtime connection settings.
- ee50ae7: Prevent the dev TUI from duplicating setup panels when an integration setup error includes multiline command output.
- e1cd7b7: Move eve's internal integration catalog from the Vercel npm scope to `@eve/catalog`.
- 56651ee: Update eve's bundled Workflow SDK packages to the latest 5.0.0 beta releases, keeping the core runtime and workflow worlds aligned.

## 0.29.5

### Patch Changes

- c0dc572: Rename the TUI `/new` command to `/reset` so session reset uses the same name across the client, HTTP, channel, and TUI APIs.
- 3dce30a: Add manual session compaction through custom-channel helpers, the eve HTTP client, and the `eve dev` TUI's `/compact` command. Compaction preserves the session, queues behind an active turn, and does not send synthetic model input.
- 910805e: Make a single `Esc` cancel the running turn in the eve dev TUI when no message is queued. Queued messages still use `Esc` to steer the oldest message into the next turn.
- 9c51755: Connection search and discovered connection tools now use the same `defineDynamic` and `defineTool` pipeline as authored tools. Dynamic tool maps now reject entries that omit `defineTool` instead of accepting unsupported raw objects.
- 84aa671: Clarify the dev TUI’s `/add` flow with consistent integration categories and category-specific browsing labels. MCP connections are now named explicitly, and the flow more clearly explains channels, extensions, and observability integrations.
- 0c28eb7: Allow declared subagents to export `defineDynamic` from `agent.ts`. Session and turn resolvers can now return an agent configuration to expose it or nil to omit it from direct and Workflow delegation.
- f3bb60d: Add manual session-context clearing through custom-channel helpers, the eve HTTP client, and the `eve dev` TUI's `/clear` command. Clearing removes model-message history while preserving the session, agent configuration, durable state, limits, and sandbox.
- ac7d3c6: Add `/cancel` to the eve dev TUI. The command cooperatively cancels a running turn from either the live streaming input or the idle prompt while preserving the session and settled context.

## 0.29.4

### Patch Changes

- e90a8c2: Launch local or deployed eve applications as stable ACP v1 agents with `eve acp [url]`, including streamed messages, tool activity, human input, cancellation, concurrent sessions, and verified Vercel authentication.
- cec672d: Add guided Discord setup through `eve add channel/discord`, including Vercel Connect provisioning, trigger attachment, interactions endpoint configuration, slash-command registration, and channel scaffolding.
- ed328e7: Render registry item titles with their exact registry-provided casing by loading manifests for each page of catalog results.
- c875a67: Update the generated `AGENTS.md` to direct coding agents to the eve registry for discovering and installing integrations.
- 5153b13: Add JSON output to `eve registry list` and `eve registry search` for scripts that inspect registry catalogs.
- 155d46a: Connection registry items now configure their Vercel Connect connector during `eve add`, and registry setup commands close their IPC channel after reporting an outcome so `/add` returns instead of remaining stuck.
- 6f3daca: Add `ClientSession.snapshot()` for reading a finite, cursor-consistent session event prefix that can hydrate server-rendered applications.
- 67bfc76: Resolve sandbox skill roots and seed-file paths through the same `$HOME` resolver the file tools use, so the skills location is spelled once instead of twice.
- a5acde8: Ensure exiting the dev TUI shuts down its owned server and any surviving workflow processes before the CLI exits. Persisted workflow messages now reach the ready worker during restart instead of being rejected while the file watcher starts.
- 731464f: Give the local trace spool's on-disk layout a single owner: the shared trace reader now exposes the listing and segment-read primitives that `eve traces` and the `/traces` viewer both use, and payload formatting is shared between the detail panel and the conversation view.
- f7ba3b3: Derive the `/traces` conversation viewer's line geometry from one prefix-sum helper so scroll, click, and wheel math cannot disagree, and reset the view through a single factory when the viewed trace changes.
- 3f4bb9c: The `/traces` viewer now follows your terminal's colors instead of forcing a hardcoded black/grey truecolor palette. It probes the terminal's default background (OSC 11) and derives its card surfaces from your own theme — subtly elevated bands on dark and light backgrounds alike, with red bands for failures, and card titles that invert to black on light backgrounds so they stay legible. Terminals that don't answer the probe get a clean gutter-rail rendering drawn entirely with the shared TUI theme.
- f5d0533: Derive the dev TUI's slash-command suggestion window from the command registry instead of a hand-maintained constant, and collapse the duplicated cursor step in the terminal line-wrap loop.

## 0.29.3

### Patch Changes

- 22bfa02: Add guided Photon setup through `eve add channel/photon-imessage`, including project creation, phone registration, Vercel Connect or portable credentials, and channel scaffolding.
- 0c0de19: Add an opt-in steering policy to Chat SDK sends that cancels an active turn before delivering its replacement message.
- b00a79d: Add `photonIMessageChannel`, a first-class Photon iMessage channel with lazy credentials, Vercel OIDC webhook verification, and automatic eve session routing.
- 495e93b: Resolve leading `$HOME` paths in the built-in `read_file`, `write_file`, `glob`, and `grep` tools so agents can directly access packaged skill references advertised in their prompt.
- bf01952: Local trace spans now capture model and tool payloads: the system prompt, prompt messages, and response text/reasoning/tool calls on model spans, and call arguments/results on tool spans, each capped at 32 KB with provider transport metadata stripped. Set `EVE_TRACES_CONTENT=off` to keep payloads out of the spool.
- 680db59: Provider-executed tool calls (like a gateway's `web_search`) now show up in local traces: their calls and results are captured on the model span and the `/traces` viewer renders them as tool cards, with oversized outputs truncated to stay valid JSON.
- 7ab6d8a: Terminal text wrapping in the dev TUI is now linear-time, so views rendering large single-line payloads (long tool results, big JSON) no longer stall on every repaint.
- 52cee9c: Consolidate the three Vercel CLI subprocess runners onto one shared lifecycle. A `vercel` lookup killed by a signal (for example Ctrl-C during setup) now reports a cancellation failure instead of resolving as a success with truncated output.
- 7703448: The local trace spool reader behind `eve traces` moved into a shared internal module; command behavior is unchanged.
- 2d87acb: Subagent turn spans now record the dispatch that created them —
  `agent.parent.session.id`, `agent.parent.turn.id`, `agent.parent.call_id`, and
  `agent.subagent.name` — so a parent turn that fans out to several children can
  be attributed to the exact tool call behind each one.
- 3c846bc: The `/traces` viewer supports drag-to-select: dragging with the mouse highlights text and releasing copies it to the clipboard (OSC 52 with tmux passthrough, plus the platform clipboard command) with a confirmation toast. Clicks now act on release so drags never toggle cards, and Esc cancels an in-flight selection.
- 3645c6e: The `/traces` viewer frame breathes: padding rows around the title and above the footer hints, the copy toast floats top-right as a small surface with a left edge bar, and the scroll wheel scrolls the attributes drawer when the pointer is over it.
- 8858403: The local tracing subsystem (spool writer/reader, retention, the zero-config local OTel runtime, and agent span capture) moved from `src/harness` into its own `src/tracing` module; no behavior change.
- 9adb455: Adds a `/traces` command to the dev TUI: a full-screen live viewer over the local trace spool that re-tells each trace as a chat-style conversation — system prompt, user and assistant messages, and tool calls render as expandable cards (arrow keys or mouse click to expand/collapse), with a right-side metadata drawer. Subagent turns are badged with their dispatch lineage (`subagent:<name>`), and the viewer opens on the trace containing the current session — including windowed sessions and subagent children recorded into a parent's trace. Expanded cards scroll line-by-line so content taller than the viewport is fully readable. Model spans with errors, token usage, or tool calls (but no text) now appear as cards instead of disappearing. Terminal escape sequences in trace payloads are stripped at render time. Tool-call arguments and results are captured without stripping domain-level `providerOptions`/`providerMetadata` keys. A single prompt message over 32 KiB is truncated at the text level so the serialized JSON stays parseable. Local spans capture system prompt, prompt messages, responses, reasoning, and tool arguments/results (`EVE_TRACES_CONTENT=off` to disable); long conversations truncate oldest messages first with an omission marker.
- 275271d: Subagent runs now record into the trace of the session that dispatched them instead of a disconnected trace of their own, and `eve traces` resolves either session id to it. Local traces also open a real `agent.session` root span rather than a synthesized parent, so an authored OTel sampler's root rule decides whether a session is sampled, and a session long enough to outgrow one trace rolls into numbered windows that `eve traces <session-id>` lists oldest first. Rows whose lifetime outlives the worker that opened them — `agent.session` and `agent.turn` — now show the extent of their descendants instead of `0ms`.

## 0.29.2

### Patch Changes

- f3ecdcd: Eval config timeouts are now applied to every eval and enforced even when an eval task does not cooperate with its abort signal, preventing stalled eval runs.
- f3ecdcd: Malformed raw tool arguments now preserve the original JSON syntax error and return it to the model as a failed tool result instead of reporting a misleading serialization error.

## 0.29.1

### Patch Changes

- 438ae8a: Add an opt-in OpenTelemetry `SERVER` span around each inbound HTTP channel request. Enable it with `defineInstrumentation({ traceChannelRequests: true })` — it is off by default. When enabled, the span is named for the registered route (e.g. `POST /eve/v1/session/:sessionId`), respects an incoming `traceparent` (becoming a child of the upstream span, or a trace root when there is none), and becomes the parent of nested channel and Workflow spans such as `hook.resume` and outgoing HTTP calls. It records only low-cardinality, non-sensitive attributes (`http.request.method`, `http.route` — the path template alone, per the OTel HTTP convention — `http.response.status_code`, `url.scheme`, `server.address`, `eve.channel.name`, `eve.channel.kind`) — never session ids, tokens, headers, bodies, or query parameters. This is observability-only: it does not change request handling and performs no synchronous span export in the request path, adding only minimal in-process tracing overhead.

## 0.29.0

### Minor Changes

- 2b09840: Remove the `/channels` dev TUI command, `eve channels add`, and the unused programmatic onboarding API. Channel integrations install through `eve add`, run isolated integration setup without deploying, and leave deployment as an explicit `eve deploy` step.
- 38cdff8: Renames the `eve trace` CLI command to `eve traces` so it matches the `/traces` TUI command and the plural `eve logs` command. `eve traces ls` and `eve traces <trace>` work as before; the old singular form is removed.

### Patch Changes

- 6dd3006: Cancelling a parent turn now delivers descendant cancellations more reliably: the cancel request retries with exponential backoff (~8s budget instead of 3s), `no_active_turn` results carry the error class that marked the target inactive, and every previously silent drop path (missing pending batch, missing child session ids, exhausted retries) now logs a warning so an uncancelled child no longer runs to completion without a trace.
- 255027e: Add an opt-in durable `sleep` tool from `eve/tools/sleep`. Agents can export `sleep()` from `agent/tools/sleep.ts` to let the model pause a turn before checking progress or status again without holding an application runtime open.
- 01ed80d: `eve eval` gains a repeatable `--exclude-tag <tag...>` flag that skips evals carrying a tag. Exclusion applies after `--tag` inclusion, and a run where exclusion removes every matching eval now exits successfully with nothing executed. `--list` reports the post-filter selection — `--list --json` prints `[]` when exclusion removes everything — so suite runners can probe whether anything would run.
- f09a399: Allow `eve init .` to scaffold in directories that already contain common, source-controlled toolchain and development-environment manifests. Existing mise configs and lockfiles, Node version selectors, proto, Devbox, Nix flake, and devenv configuration are preserved.
- 2b09840: Remove the `/connect` dev TUI command. Add connections through `eve add` or `/add`; official Connect-backed connection items now configure and patch their Vercel connector during registry setup.
- 0179111: Report concise, actionable diagnostics for failed value and LLM judge assertions, including actual and expected values, schema issues, evaluated prompts, and judge rationale. Add assertion labels, preserve structured evidence in artifacts, and prevent duplicate Braintrust score names from overwriting each other.
- 2b09840: Add a `/add` dev TUI command with categorized registry browsing, manifest inspection, and integration installation without leaving the interactive session. Fresh `eve init` sessions open this next-steps hub after model setup.
- 6dd3006: A turn cancellation observed while a durable turn step is returning now settles the turn as cancelled instead of losing the race to an ordinary completion. Previously the step could miss the abort signal and finish `done`, leaving the session in a completed state after the user had already cancelled. The cancel signal also now aborts in the same microtask that consumes the cancel payload, so a cancel replayed alongside a completed step can no longer lose the settle check by one task-queue hop.
- 6dd3006: Upgrade the vendored Workflow DevKit to `@workflow/core@5.0.0-beta.38`. This picks up the upstream fix for runs going dormant after an accepted hook resume (vercel/workflow#3183): a session cancelled while parked on subagents could previously hold the accepted cancel indefinitely — its turn only settling as cancelled when unrelated traffic happened to wake the run. beta.38 also restored runtime world selection in core's `createWorld()`, which statically imports both first-party worlds; eve stubs those imports at vendor time so hosted Vercel bundles keep excluding local-world infrastructure.

## 0.28.0

### Minor Changes

- 98d17c7: Input requests now include a required `kind` discriminator so clients can route tool approvals, questions, and session-limit decisions without inferring behavior from tool names or request IDs. Descendant session-limit Stop responses now let the parent own turn cancellation, avoiding a parent-child wait cycle.
- 7ff4f77: Every session stream event now carries a stable, `evt_`-prefixed ULID in `meta.id`, and stream consumers use it to drop re-delivery without collapsing distinct events. Retried steps re-emit under new ids, while reconnects, rewinds, and saved-log overlap preserve the original id.

  **Breaking:** `MessageStreamEvent` is now the canonical public type for events read from a stream, with `meta.id` and `meta.at` required. `HandleMessageStreamEvent` remains as a deprecated alias, so existing imports continue to compile; code that constructs unstamped events under that type must add the envelope. Client, channel, hook, frontend, and eval APIs carry `MessageStreamEvent` end to end, so consumers can read `meta.id` without guards. Events persisted by an earlier version carry `meta.at` but no `meta.id`, so rewinding into a session that started before this release yields events whose id is absent despite the type. eve passes those through rather than dropping them, and they cannot be deduplicated; the exposure ends when those sessions do.

### Patch Changes

- 28417c4: Declining a session token-limit prompt no longer leaves a stale copy of the prompt in the parked session. Previously the cancelled turn settled with a snapshot that resurrected the already-answered prompt, so every follow-up message was queued behind it and never re-raised the prompt; follow-ups now reach the budget gate, which re-raises a fresh prompt while the session is over budget.
- 33ea372: Records Vercel AI Gateway cost on local trace spans: `agent.step` spans now carry `gen_ai.usage.cost`, `gen_ai.usage.gateway_cost`, `gen_ai.usage.input_cost`/`output_cost`, and `gen_ai.generation.id` when the gateway reports them. The attributes only exist for gateway-served calls — other providers emit nothing.
- 28417c4: Session token limits are now tracked as a runtime limit — an absolute lifetime-usage ceiling that each approved continuation re-anchors to `usage + configured limit` — replacing the window-baseline bookkeeping. Behavior is unchanged except the continuation prompt's `usedTokens` now reports the absolute session total instead of the window-relative amount.
- feac858: Complete durable sessions after 30 days by default, and add `limits.sessionTimeoutMs` to configure or disable the lifetime for each agent. Once an expired session settles, the next qualifying channel message for its continuation starts a fresh session.
- 28417c4: Keep one session token-limit prompt pending while concurrent input queues behind it. Approving restores the configured budget window, delegated sessions inherit from the fresh window, and zero-quota child tasks no longer raise continuation prompts that cannot grant tokens.
- dbc8eae: Splits token usage on local trace spans: model and step spans now record `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens` (OTel GenAI semantic-convention names) alongside the input/output totals when the provider reports detailed usage — cached tokens price differently, so the split makes cost attribution exact. Providers without detailed usage emit only the totals.
- 46c6ce3: The dev TUI now renders the session token-limit continuation prompt as a proper question — prompt copy and labeled Approve/Stop options in the question pane — instead of a generic y/n tool-approval line, and answers every confirmation prompt with the request's own option ids instead of hardcoded `approve`/`deny`. Previously, approving the continuation prompt in the TUI submitted an option the server did not recognize, so the same prompt was re-raised indefinitely.

## 0.27.13

### Patch Changes

- c1bf6d4: Fix `eve dev` startup for bundled extensions whose output declares `__filename` without `__dirname`.
- 5d25b16: Render user-scoped connection authorization in Linear Agent Sessions. Linear users now receive the native account-linking affordance, and the channel posts the authorization outcome before a parked turn resumes.
- d257866: `eve add` now asks before running an official registry item's setup and prints a resumable command when setup is skipped or cancelled. Run `eve add <item> --skip-install` to launch setup later without reinstalling the item.

## 0.27.12

### Patch Changes

- 9df880e: Upgrade the runtime HTTP client to undici 8 while preserving Node fetch compatibility for SSRF-safe web requests.
- 9ddb890: Update the bundled Workflow runtime dependencies to their latest 5.0 beta releases.
- c27b44a: Invoke an agent without a TUI using `eve invoke`, which returns pretty JSON at terminal or blocking events. Durable session coordinates support follow-up turns, human input, authorization, interrupted waits, and machine discovery through `--json-schema`.

## 0.27.11

### Patch Changes

- 1e35a26: Bound the zero-config local trace store so `.eve/traces` no longer grows without limit. `eve dev` now sweeps it when a session finishes and at startup, keeping open sessions, the twenty newest traces, and anything from the last seven days before evicting oldest-first above 512 MB. Tune it with `EVE_TRACES_MAX_AGE_MS`, `EVE_TRACES_MAX_TOTAL_BYTES`, and `EVE_TRACES_RETAIN_COUNT`, or set `EVE_TRACES=off` to turn local tracing off entirely.
- 1c0347f: Expose schedules from generated `withEve` services to Vercel's project-level Cron Jobs. Single and named agents now register routable jobs without requiring duplicate `vercel.json` entries.
- 0755e97: Resolve package-owned runtime files from the installed eve package when generated host bundles execute outside its package root, including on Windows.
- 4deab71: Keep traced external dependencies resolvable from queue-triggered Vercel workflow functions, including dependency graphs that contain multiple versions of the same package.
- cf40283: Development runtime snapshots no longer copy legacy root-level `.workflow-data` directories. Projects with large local workflow histories avoid redundant multi-gigabyte snapshot copies and related disk-space failures.
- 0f5fcdb: Allow `eve add channel/web` and `eve add channel/slack` to install their package dependencies and run the existing channel setup flows. The official registry now lists Web Chat and Slack channel items with trusted built-in setup metadata.
- 41cc919: Retry model calls when undici terminates a response stream after a headers or body timeout, so transient provider stalls no longer immediately fail task runs.
- a45e4cb: Keep `t.judge.autoevals.*` assertions working when Braintrust reporting is active by preserving the judge client's OpenAI-compatible interface during autoevals wrapping checks.

## 0.27.10

### Patch Changes

- 15478d2: Show result counts and concise kind-and-slug addresses for official items in `eve registry list` and `eve registry search` instead of their full registry URLs.

## 0.27.9

### Patch Changes

- f736533: Update the bundled AI SDK to 7.0.38.
- 0d2d0cd: Persist zero-config agent, AI SDK, and user-created OpenTelemetry spans under `.eve/traces` during `eve dev` when authored instrumentation is absent.
- 71bb2c6: Compaction no longer reproduces base64 file payloads from `content` tool outputs. In the summarizer transcript and in capped kept-history results alike, file parts are replaced with a text stub naming the file and media type (matching how message attachments are summarized); sibling text parts survive instead of being truncated away behind the serialized payload.
- ebeedd6: Add `eve trace ls` and `eve trace [trace]` commands for inspecting locally persisted agent traces after or during `eve dev`.
- 5e4b70f: Allow `eve add channel/web` and `eve add channel/slack` to use the existing channel setup flows. The official registry now lists Web Chat and Slack channel items.
- 83c753e: Harden `web_fetch` against SSRF by requiring HTTPS, rejecting non-public destinations during DNS resolution, and returning redirect targets without following them automatically.
- c804141: `toModelOutput` can now return `{ type: "content", value }` with text and file parts, so a tool can send images (screenshots, rendered charts) to vision-capable models as actual pixels instead of descriptions. Build outputs with the new `toolOutput.text` / `toolOutput.json` / `toolOutput.content` helpers and parts with `toolOutputPart.text` / `toolOutputPart.file`, all from `eve/tools`; file payloads must be base64 strings.

## 0.27.8

### Patch Changes

- a69faae: Add `eve add` and `eve registry` commands for installing and discovering official or configured shadcn registry items.

## 0.27.7

### Patch Changes

- 3c53306: Vercel builds now run a single Nitro build. The workflow flow function is emitted through Nitro's per-route `functionRules` (queue trigger, `maxDuration: "max"`, precondition guard) instead of a second standalone Nitro build that was copied and retargeted into the output, making `eve build` on Vercel roughly twice as fast.
- e368fcd: The client's `session.stream()` accepts `follow: false` for bounded catch-up reads (`follow` defaults to `true`, following the live stream): it consumes events from the cursor to the durable tail observed when the stream opens — surviving reconnects and still advancing the stored `streamIndex` — then returns instead of following the live stream. The HTTP stream route reports the durable tail as the `x-eve-stream-tail-index` response header when a request opts in with `includeTailIndex=1`, and channel-authoring `Session` objects gain `getStreamTailIndex()` for serving bounded reads from custom routes.
- 7e4f7ef: Tool calls whose arguments arrive as a raw JSON string (e.g. provider-executed server tools) are now parsed, and arguments that cannot be parsed at all — such as malformed JSON emitted by the model — surface as a failed tool result the model can react to instead of failing the whole turn.

## 0.27.6

### Patch Changes

- 0a8b63c: `eve channels add` now scaffolds portable channel variants when Vercel is unavailable and asks before deploying Vercel-integrated channels. Portable Slack setup uses environment credentials and records the required variables in `.env.example`.
- ad0dfa7: Remote agents can now forward the end user's identity across deployments. `defineRemoteAgent({ forwardPrincipal: true })` sends the dispatching turn's session principal (metadata only — never tokens) on the create-session request, and the receiving deployment opts in with `eveChannel({ trustedForwarders })`, a predicate over the verified transport forwarder. Accepted forwarding replaces the session principal so per-user connections, local subagents, and chained remote hops see the original user; a receiver that refuses the forwarder (or accepts no forwarded principal) rejects with 403 and the dispatch fails instead of silently downgrading to the calling service's identity.
- ad0dfa7: Remote agent dispatch now ignores an empty `outputSchema` (`{}`) passed by the model on the lowered subagent tool call, matching local subagent dispatch. An empty schema constrains nothing, but forwarding it flipped the remote child into structured-output mode and replaced its text reply with `{}`.
- 5cf8ae0: Make `eve dev` return the terminal after one Ctrl+C or termination signal. The local server gets a bounded cleanup window before process-group termination, and interrupted sandbox cleanup resumes on the next start. A forced exit (second Ctrl+C or the shutdown backstop) now restores the terminal — raw mode, cursor, bracketed paste — before the process ends.
- c2079a4: Preserve remote agent base paths when creating sessions and cancelling turns, so same-origin agents mounted below a route prefix no longer receive requests at the wrong endpoint.

## 0.27.5

### Patch Changes

- 1987e12: Add thread-bound session reset helpers to Slack message and interaction contexts, plus targeted reset support for generic Slack event handlers.

## 0.27.4

### Patch Changes

- 5d961f3: Request Vercel CLI's maximum 100-team page instead of following its broken default pagination path.
- 04d5814: `eve dev` no longer fails at boot with `UNRESOLVED_IMPORT` when a mounted extension (or any dependency) resolves through a `node_modules` above the app root — npm/yarn workspace hoisting, intermediate monorepo levels, and bare `withEve` agent directories whose host app owns the install now materialize in the dev-runtime snapshot.
- bbba073: The dev TUI supports queueing, steering, and cooperative turn cancellation. Pressing Enter while a turn is running queues the message (up to 5) in a pinned panel directly above the input — one line per message — and the queue coalesces into the next turn's message when the turn ends. Esc steers: it pops the oldest queued message, cancels the running turn cooperatively (`turn.cancelled` → `session.waiting`, keeping the session's context), and submits the popped message as the replacement turn. With nothing queued, Esc twice cancels the turn. Cancellation requests retry while the turn is live, so an Esc that lands in the turn-dispatch window (before the server has armed the turn's cancel hook) is no longer silently lost. Cancelling a turn mid-delegation settles its subagent sections and stops their child streams, so stale subagent output cannot paint into the steered turn. Messages still queued when a turn is interrupted or fails restore into the next prompt's input, and a turn cancelled from outside the prompt (a stale cancel or another client's `/cancel`) restores its submitted message the same way. On exit, the parting line names the server session id (`☰eve  v0.27.0 · session ses_…`) so the conversation can be found again.
- dfd360f: Custom channel routes can now call `reset()` and `ClientSession` can reset the session that owns a stable continuation token. The next `send()` starts a fresh workflow session and lazily initializes a new session-scoped sandbox instead of reusing prior history or workspace state, and the `eve dev` TUI's `/new` performs that durable reset before clearing its transcript.

## 0.27.3

### Patch Changes

- 8168518: Fix connector-auth and remote-subagent callback URLs returning 404 in multi-agent mode. Generated per-agent Vercel services now bake the agent's public route prefix (`/eve/agents/<name>`) into their workflow function environment via `EVE_PUBLIC_ROUTE_PREFIX`, framework-minted callback URLs prepend it, and the session-callback validator accepts callback URLs mounted behind a route prefix so OAuth redirects and remote-subagent session callbacks reach the deployed agent.
- fecdaf3: Attach authenticated `uploads.linear.app` images from inbound Linear Agent Session markdown as multimodal file parts while preserving the text fallback for untrusted, failed, or non-image URLs.
- 25c12d3: Prevent bundler-suffixed CommonJS compatibility variables from suppressing the Node ESM globals that eve bundles need at startup.
- 1bd0aa4: Preserve underscores in connection tool names shown by Slack typing status indicators.
- 4d3748d: Keep raw outer workflow failure details in the private session trace instead of copying them into provider logs and Workflow telemetry.
- 4803dbe: Scope authored resolver hooks to relevant import specifiers and reuse filesystem probes for one build. Repeated extensionless misses now perform at most 19 stats once per plugin instance instead of on every resolution.
- d76f76b: Refresh session-scoped dynamic tools when an existing production session moves to a new Vercel deployment, so added, removed, and reordered tools use the current build.
- 45ad5d0: Analyze dynamic tool closure references from the syntax tree so object keys and string contents cannot become invalid runtime captures.
- fc53a9f: Show the number of discovered authored tools in the human-readable `eve info` output.
- 1c3123c: Write authored sandbox workspace seed files before running bootstrap across the Vercel, Docker, microsandbox, and just-bash backends, so bootstrap can consume canonical workspace inputs and its outputs remain in the captured template.
- 7094b4a: Load up to 100 Vercel teams per page and use the authenticated API continuation that matches Vercel's emitted cursor, avoiding repeated-page loops for accounts with many teams. When an outdated CLI lacks the required list options, the TUI can upgrade it with the native upgrader and now retains a concise error if that upgrade fails.

## 0.27.2

### Patch Changes

- 6c433f4: Expose thread-scoped cancellation in Slack message and interaction contexts, plus target-addressed cancellation in `onEvent`, so authored Slack handlers can stop or replace in-flight turns.
- 835f076: Emit an initial NDJSON whitespace byte when opening a session event stream so clients and proxies receive the response body before the first durable event.
- f36f143: Added `thread.listParticipants()` for Slack thread routing based on the unique human participants in first-appearance order.
- eb92ee3: Allow `session.send()` and `session.stream()` callers to disable automatic stream reconnection with `streamReconnectPolicy: { reconnect: false }`, so relays and proxies can own cursor recovery and retry policy.
- 4133ffc: Slack thread helpers now reuse messages loaded within the same inbound handler, while overlapping `thread.refresh()` calls share one request and failed refreshes preserve the last successful snapshot.
- ee72db8: Messages posted by the installed Slack app are now ignored before reaching message hooks to prevent self-reply loops.
- bd4397b: Fixed Slack `threadContext` with `since: "last-agent-reply"` so only replies from the installed app move the context boundary. Replies from other bots remain part of the incremental thread context, are labeled `bot` instead of `agent` in the injected transcript, and their file uploads are now eligible for mention attachment lookback.
- 64dbe2b: Add actionable authored-module evaluation errors that identify installed packages and distinguish extensionless ESM from missing package output while preserving the original failure as the cause.

## 0.27.1

### Patch Changes

- eaaf6d6: Enable Workflow's optimistic concurrency precondition guard in every generated Vercel workflow function so stale replays reload concurrent events before committing.
- 6ded22e: Preserve every queued delivery's message, context, and input responses when eve batches payloads before routing.
- 3ffaf12: Added a Slack `onMessage` hook with `isBotMentioned()` and `isSubscribed()` helpers for custom message routing.
- 49f2f13: Report `connection_search` as failed when every targeted connection fails to load, including authorization startup failures, so tool-call observability preserves the underlying error. Requests for unregistered connections now fail instead of returning an empty result.
- 9679abc: Added an `isSubscribed()` helper to the Microsoft Teams `onMessage` hook for custom routing that can continue conversations without repeated mentions.
- 1a618ba: Add a generic Slack `onEvent` fallback for subscribed Events API callbacks. Handlers can use a Slack-bound `receive` function to start zero, one, or many agent turns while authored mention and direct-message handlers retain precedence.
- 0df8ab9: Update the bundled AI SDK and provider integrations to their latest compatible releases.
- 394b467: Update the bundled Vercel integrations and core execution utilities to their latest compatible releases.
- f2724fb: Update the Vite integration and Vitest test tooling to their latest compatible releases.
- 01552fc: Update the bundled Workflow runtime dependencies to their latest 5.0 beta releases.
- dd1ba23: Declining a session token-budget prompt now cancels the in-flight turn cleanly (`turn.cancelled` → `session.waiting`) instead of completing the session or surfacing an error to the delegating parent. Declining a delegated child's prompt cancels the whole turn tree from the root, so the parent can no longer retry the child against a fresh quota share, and stale answers to budget prompts are dropped instead of being shown to the model. The prompt copy is reworded ("This session has hit the input-token limit (2M) per session…") with Approve/Stop buttons.
- a70d4ce: Restart native progress feedback across built-in chat channels when a completed connection authorization resumes the agent session. Slack also shows an explicit connected and resuming status.
- d3cd770: Generated Web Chat apps now retain completed sessions for follow-up messages and cancel the active durable turn when Stop is clicked instead of only disconnecting the browser stream.

## 0.27.0

### Minor Changes

- 1db41fd: `eve/nuxt` now deploys the agent through Vercel's stable services model: on Vercel builds the module generates an eve Build Output service and a `/eve/v1/*` service route instead of writing legacy `experimentalServices` to `vercel.json`, which Vercel no longer routes (every agent request returned a platform NOT_FOUND). The `configureVercelJson` and `servicePrefix` module options and the `EVE_NUXT_SERVICE_PREFIX` export were removed. Delete any generated `experimentalServices` block from `vercel.json` — the module warns when it sees one — or declare the eve service and its rewrite yourself under the stable `services` field to keep managing routing manually.

  A generated eve service build now also skips host middleware preservation when the host's Build Output config is not yet present, instead of failing the build. Unlike the Next.js integration, which writes that config early, the Nuxt web service emits it only at the end of its own build, so an isolated eve service build could crash reading a file that had no middleware to preserve.

### Patch Changes

- 707de7f: Anthropic models served through the standard `@ai-sdk/amazon-bedrock` Converse provider are now detected as cacheable. Prompt-cache breakpoints previously only matched on the provider name, so Bedrock (which reports provider `amazon-bedrock` and carries the Anthropic identity in the model id) fell through to no caching. The cache marker now also carries the Bedrock `cachePoint` namespace that the Converse provider reads.
- 7df0bf1: Compaction now reserves room for its checkpoint prompt before reaching the configured threshold. The prompt asks the compaction model to distinguish completed work from remaining work, and later compactions receive the previous checkpoint intact instead of truncating it with ordinary transcript text.
- 7df0bf1: Compaction now feeds the summarizer full-fidelity conversation text (tool payloads stay compact) and first tries evicting older tool results before summarizing; the kept recent window retains tool results verbatim. Agents lose less context per compaction and stop re-running completed tools.
- c0e368a: Routes protected by `httpBasic()` now advertise a standards-compliant `WWW-Authenticate: Basic` challenge on 401, using an optional realm that defaults to `"eve"`; HTTP Basic credentials are normalized to Unicode NFC to match the advertised UTF-8 encoding. `routeAuth` collects challenges from the configured auth strategies instead of always emitting `Bearer`.

## 0.26.2

### Patch Changes

- dbca15c: Bump the vendored chat SDK (`chat`, `@chat-adapter/*`) from 4.31.0 to 4.34.0. Slack card tables now render as native data table blocks — paginated and sortable — instead of plain table blocks, and `Table()` supports optional `caption` and `pageSize` fields.
- 938ef92: Identify Eve and its version on AI Gateway, Sandbox, and Workflow service requests.
- d034e01: Fixed the default chat message reducer dropping assistant text when a single turn produced more than one message — for example, text shown before an OAuth authorization prompt was overwritten by the text that followed it once authorization completed. Each message now renders in the order it arrived.
- dad9472: `eve info` now reports discovered subagents and schedules in both the human table and the `--json` output, matching what the CLI reference already documented. Previously both surfaces silently omitted them even though discovery resolved them correctly.
- f1253c5: Listing or loading static skills no longer requires opening a sandbox. Dynamic skills and access to supporting skill package files, such as references, assets, and scripts, remain sandbox-backed.
- de917a6: Fix a crash when an agent is triggered by a bare mention with no text (e.g. sending just `@bot` in a Microsoft Teams channel). The agent now responds normally instead of failing.

## 0.26.1

### Patch Changes

- 1f04ff7: The dev TUI renders Markdown through a real GFM parser (width-fitted tables, code blocks, task lists, links), presents every builtin tool with semantic activity copy (`Fetch <url>`, `Run <command>`, `Search <query>` — including `web_search` across provider input shapes, `todo`, `ask_question`, `agent`, and `connection_search`), and shows rejected tool approvals as denied instead of successful. Tool activity now accumulates in place: an in-flight batch renders as one counted header with its newest calls listed first behind a `│` rail and a `… (N more)` elision, then collapses to a single past-tense line (`▪ Fetched 30 URLs`) once every call settles — failures keep their itemized per-call error rail — and each `write_file` keeps its own block rendering a real line diff (`+`/`-` rows with context, computed from content the session has already seen — prior writes and full-file reads; new files show all additions). `ask_question` prompts open as a numbered overlay panel above the input (number keys select directly, the "Type your own answer" row focuses its inline editor on reach, Esc dismisses to plain text input), committing as `? question ⎿ answer` in the transcript. The `todo` tool no longer emits transcript blocks; it drives a pinned panel above the input showing per-task state, which commits as a completed block once every task settles. An empty prompt now shows a quiet `›` mark with a rotating placeholder of things to try, switching to the active `❯` once typing starts. Reasoning defaults to a fixed one-line thinking indicator that updates in place (persisting as `○ Thought for 12s` only for long thoughts; `--reasoning full` restores the streaming trace), the prompt stays anchored during a turn with Enter inert (the draft carries into the next prompt), and completed turns close with a `└ Done in <duration>` stats coda (per-turn token flow, context fill) when the turn was long or expensive. Subagent calls render as individual `※ subagent(<name>) #N` sections in the tool column whose child rows window to the three most recently active (failures stay itemized while settled work condenses to one counted row) and close on a corner that reports `Done` once the call's final message arrives; captured server output renders as one open-railed `○ stderr` / `○ stdout` stream section per source (streams are continuous — no closing corner, and interleaved activity never fragments them): the section sits at its newest write's position — everything that happened after the last error displays after it — and shows only that newest write, with earlier ones behind an `… (N more)` count (the stored-diagnostics pointer carries the history); the status bar names the model's actual routing and credential (`via ai-gateway(oidc:<project>)`, `via ai-gateway(api-key)`, or `via <provider>⌝` for a directly-authored endpoint); an empty prompt no longer submits; and a mid-conversation session replacement marks the context cut with a `┌── Session restarted, clear context.` boundary line.

## 0.26.0

### Minor Changes

- 26504e9: The client now reconnects durable event streams from their last cursor, so long turns continue across transient connection cuts without replaying events. Stream retries are now managed internally, interrupted sessions remain resumable, and `maxReconnectAttempts` has been removed from `ClientOptions`, `EveAgentStoreInit`, and the React, Svelte, and Vue `UseEveAgentOptions` APIs.

### Patch Changes

- 82fba04: Provide dynamic tools with the full auth-capable `ToolContext`, including `ctx.getToken(provider)` and `ctx.requireAuth(provider)`, across live execution and durable replay.
- 82fba04: Canonicalize Windows publication-lock watcher paths to avoid Node/libuv crashes when temporary directories use 8.3 short names.
- 51beea7: Workflow now keeps sandbox bridge capacity aligned with its configured `maxSubagents` budget, so large `Promise.all` fan-outs park and dispatch child sessions instead of failing at code mode's lower internal concurrency limit.
- 9a1800f: Fix `experimental_chatgpt` sending requests in an improper format that the
  Codex backend rejected with a 400 Bad Request: system instructions are now sent
  in the top-level `instructions` field and the unsupported `max_output_tokens`
  parameter is dropped.
- 65a7823: `eve dev` now writes a private per-process diagnostic log under `.eve/logs/` capturing stderr, stdout (including sandbox and rebuild lines), tool failures, workflow errors, and eve framework log records (stored structured, with level, namespace, and JSON fields). The file is JSON Lines: every line is one JSON record with `at` and `source` fields. Long stderr output collapses in the transcript to a one-line summary pointing at the log file (the raw text stays available in the `all` log mode), and error details reference the log instead of flooding the transcript.
- 65a7823: `eve dev` now writes an environment dump next to each diagnostic log (`.eve/logs/dev-<instance>.dump`): one JSON document capturing eve, Node.js, and Vercel CLI versions, the Vercel CLI path, local session-store size, and running session stats (prompts, token usage, tool calls by name, subagent dispatches). `eve logs --dump` prints the dump and its JSONL log together as one parseable report.
- 65a7823: The dev TUI's `/model` "Change model" row now opens a value menu — Model, Reasoning effort, Service tier, Done. Reasoning and tier adjust inline with `←`/`→` (Tab acts as `→`, both wrap as a ring): a `●─◉─○` track slides over the model's supported effort levels — snapping to the closest supported level when a pick changes what the model serves — and the tier flips between `fast ↯` and `normal`; the tier row disappears when the catalog prices no priority tier for the model. Enter on Model opens the searchable catalog as model ids on a `▏` rail — the same railed list component the team and project pickers now render with. All drafted changes commit through one atomic `agent.ts` edit. The provider picker marks and describes the currently-active provider and reports an accepted key as `AI_GATEWAY_API_KEY set.`. Linking an existing project now suggests the team project named after the agent, searching for it when it is not among the recents. Command cancellations now read "dismissed". The status line drops its `·` separators and shows the model as `slug@level ↯`.
- 65a7823: New `eve logs` command for reading the diagnostic logs `eve dev` writes under `.eve/logs/`: `eve logs` prints the most recent log, `eve logs ls [--json]` lists them, and `eve logs <logid>` prints a specific log by id, file name, transcript path, or unambiguous prefix.
- 65a7823: `eve logs --events` interleaves session events (session/turn/step lifecycle, message deltas) into the diagnostic-log output, resolved at query time from the local workflow store — nothing extra is written while `eve dev` runs.
- b53d713: Fixed transient TUI and CLI output rendering by standardizing spinners and progress rows on the shared `LiveRegion`. Streamed command output now stays aligned beneath active spinners, while failed operations preserve their command transcript for diagnostics.
- 65a7823: Errors that escape a session — not just model-call failures — now pass through a semantic-error catalog: declarative, linter-style rules applied to any thrown error. Rules cover AI Gateway (auth, model-not-found, rate limits, upstream availability), model providers (missing API keys, unsupported capabilities), the durable workflow runtime (store version/access, replay divergence, corrupted event logs), sandbox backends (Docker CLI/daemon, provisioning), and system failures (port in use, disk full, network dials). Matched failures render a stable, actionable summary in the transcript with the raw error routed to the `eve dev` diagnostic log, and failure events carry a stable `semanticErrorId` for correlation.

## 0.25.3

### Patch Changes

- 4fb1924: Fix `eve dev` snapshots for extensions installed as physical `node_modules` directories, making dependency handling consistent across npm, Yarn, and pnpm layouts.

## 0.25.2

### Patch Changes

- a4c48a9: The integrations catalog gains 4 Chat SDK adapter channels for surfaces without a first-class eve channel (Google Chat, WhatsApp, X, and Messenger), each with a `chatSdkChannel` quick start. The `eve channels add` picker is unchanged.
- d9c49fc: Tool schemas that cannot be rehydrated into local validators no longer fail the turn. Serialized JSON Schemas first retry rehydration as JSON Schema 2020-12 (so MCP `$defs` references validate correctly), and schemas outside the supported conversion subset (such as inline JSON Pointer `$ref`s) are now advertised to the model unchanged with validation left to the tool's own executor — OpenAPI operations with such schemas are kept instead of omitted.

## 0.25.1

### Patch Changes

- b2bc6b6: Make default-exported hooks emit portable extension declarations while preserving typed event handlers and authored event keys.

## 0.25.0

### Minor Changes

- b9bb8b2: Scaffold extensions with separate source and dist roots, a required wildcard eve peer, and dist-only publication. `eve extension build` now emits an agent-shaped JavaScript distribution with declarations, assets, and capability compatibility metadata instead of requiring author TypeScript in the published package.

### Patch Changes

- 29ecffc: Build mounted source-backed workspace extensions before `eve dev` compiles the agent, then rebuild only the affected extension when its source changes. Failed extension builds keep the previous dist and active development generation serving.
- 46b78b8: Stop development microsandboxes on `eve dev` shutdown by discovering resources from their run labels and loading the application's installed microsandbox version during cleanup.
- 6a5a36a: Deliver stale HITL responses — answers to a question or approval that is no longer pending — as a new user message, letting the model decide whether the old selection still matters. A stale approval never authorizes the earlier tool call.
- f7c69b1: The Vercel Framework Preset is now reconciled with the host framework on disk when running `/deploy` via the TUI.
- bbec675: Extensions installed with a registry-style store layout (e.g. from npm with pnpm) now work in `eve dev` and `eve eval`. Extension modules reached through a node_modules symlink resolve their dependencies from the package's real location — matching standard resolver semantics — instead of failing with `UNRESOLVED_IMPORT`/`ERR_MODULE_NOT_FOUND` or silently picking up another copy of the dependency from the consuming app.
- 14501dc: Every eve-owned tool input is now validated against its schema before execution, so invalid calls are returned to the model for retry instead of failing the run. Subagent calls treat an empty `outputSchema` as absent, and OpenAPI operations with invalid schemas are omitted with a warning.

## 0.24.6

### Patch Changes

- 3029647: Update the generated Web Chat template for Next.js 16.3 preview type declarations.
- b97f1d1: Custom channel routes can now cancel a session's in-flight turn: route handlers receive a `cancel({ continuationToken, turnId? })` helper addressed by the channel-local continuation token, and `Session` handles returned by `send()` and `getSession()` expose `cancel({ turnId? })` for session-id-addressed cancellation. `ClientSession.cancel()` accepts the same optional `turnId` stale-request guard.

## 0.24.5

### Patch Changes

- bfbbe92: Add `eve build --profile <path>` for a machine-readable build-timing and final-output-size report. Profile collection is best-effort, so reporting failures do not fail an otherwise successful build.
- dab9889: Allow agents to remove the root-only built-in `agent` delegation tool with `disableTool()` from `agent/tools/agent.ts`.
- e1cb505: Retry transient network failures while reopening client session streams so active turns remain attached.
- 2568387: Cancel active local, nested, and remote subagent turns when their parent turn is cancelled. Client and eval sessions can now cancel active turns directly, and eval live-turn handles can wait for typed mid-turn events before cancellation or settlement.
- 20cd9a1: Added `POST /eve/v1/session/:sessionId/cancel` to the eve HTTP channel for requesting cancellation of an in-flight turn. The optional `{ turnId }` body limits the request to the turn the caller observed; the response reports `"accepted"` when a cancellation hook accepts it or the benign `"no_active_turn"` when no resumable target exists.
- 02698fd: Fix Vercel deploys for the Next.js web channel. `eve` no longer scaffolds a
  `vercel.json` `experimentalServices` block, which the Vercel platform now
  rejects (it requires the `services` key and a stricter schema). For Next.js the
  block was also redundant — `withEve()` generates the eve service and
  `/eve/v1/*` routes into the Build Output at build time — so the scaffold now
  writes a minimal `vercel.json`.
- e45a066: `eve link` now lets you create a Vercel project or link an existing one, matching the project setup available through `/model` usage.
- 5f8818b: `eve channels add web` now updates the Vercel Framework Preset when adding a
  Next.js web channel to an already-linked eve project to prevent deployment
  failures.
- 887908c: Bundle authored modules in each development generation as one shared graph, avoiding repeated parsing and emission of dependencies for every tool.
- 376a82f: Report the root-only `agent` action alongside other framework tools in agent info, including whether it is active, disabled, or replaced.
- 4f2863d: Update the bundled Workflow runtime dependencies to their latest 5.0 beta releases.
- d9d3226: Fix `withEve` producing a broken Vercel build command in npm workspaces, where the `eve` module is located in the workspace root.

## 0.24.4

### Patch Changes

- d5db876: Session teardown now disposes authorization hooks without waiting on pending durable iterator reads, preventing cancelled sessions from hanging during cleanup.
- 0dbea62: Store local Workflow World data under `.eve/.workflow-data` for both `eve dev` and `eve start`.
- 9058962: Keep an active `eve dev` REPL session across successful authored-source reloads, so its next turn continues the durable conversation on the latest generation.
- 4531a3d: Route all of eve's single-file bundles through a shared Rolldown helper that always disables code splitting. This closes a remaining gap where a dynamic import reachable from a final workflow bundle could still fail with "Expected one bundled ..." during builds.
- b6e5923: Include the current continuation token in `session.waiting` events, and allow negative stream start indexes such as `-1` to read relative to the current tail.
- 159d674: Turns are now cancellable: resuming a session's durable cancel hook (`{sessionId}:cancel`, with an optional `turnId` guard) aborts in-flight work and settles the turn as a new `turn.cancelled` stream event followed by `session.waiting` — never as a failure. Channels and stream-event hooks can handle `turn.cancelled`, and `eve/client` finalizes partially streamed messages. The HTTP cancellation API ships in a following release.

## 0.24.3

### Patch Changes

- dddfb20: Fix `eve dev` generation bundling for authored modules whose dependencies use dynamic imports. Development generations now bundle ordinary dependencies directly instead of inheriting a copied server-external package list and tracing dependency closures; Nitro remains the sole owner of hosted dependency packaging.
- 2494b33: Bound `eve dev` runtime snapshot storage with a World-independent retention policy. Superseded generations remain available for at least 30 minutes, and the five most recently superseded generations are retained as an additional rebuild-rate safety net.
- 0333a63: Fix the dev-only schedule dispatch route to load compiled artifacts from the active development generation instead of the authored app root, which returned a 500 for every dispatch.
- 0333a63: Rework `eve dev` structural reloads to never interrupt admitted work: an isolated candidate must compile, bundle, and start before it is promoted atomically, the retired worker keeps serving the responses and sockets it already admitted until they settle, and a failed candidate or crashed worker leaves the server available with shutdown bounded even while streams are open.
- 5473f76: Keep active local Workflow turns on the development generation they selected across reloads, retries, and server restarts. New turns use the latest successful generation, and `eve dev` stores local Workflow state under `.workflow-data`.
- 0333a63: Retry transient Windows filesystem contention while atomically releasing build publication locks.

## 0.24.2

### Patch Changes

- 72ccdc0: Compaction now reserves room for its checkpoint prompt before reaching the configured threshold. The prompt asks the compaction model to distinguish completed work from remaining work, and later compactions receive the previous checkpoint intact instead of truncating it with ordinary transcript text.
- 2c12460: Tool approvals now resolve before channel context is added to the next model request, so approving a tool from channels such as Linear executes the tool instead of leaving a dangling tool call.
- d810570: Keep generated eve service builds isolated from a colocated Next.js Build Output and preserve host middleware mappings when Vercel collects the generated service.

## 0.24.1

### Patch Changes

- e0b64a5: Keep development runtime generations executable after authored source or dependencies change by bundling ordinary dependencies and materializing configured external dependency closures.
- c4f5b58: Model calls now merge multiple system instructions into one message, avoiding provider failures when dynamic instructions are combined with array-form user content.
- 6aac45d: `eve build` now uses invocation-owned compiler, host, Nitro, Workflow, and output workspaces. Concurrent builds can run beside `eve dev`, and failed builds preserve the last successfully published output.
- 0046308: Update the bundled Workflow runtime dependencies to their latest 5.0 beta releases.

## 0.24.0

### Minor Changes

- 1f85922: Replace the `ExperimentalWorkflow` marker with `experimental_workflow(options)` and move the per-program `maxSubagents` setting from `defineAgent({ limits })` to that Workflow tool definition.

### Patch Changes

- ce5c06d: `ToolContext` now exposes `toolName`, the final runtime tool name, so executors can share routing, authorization, and observability logic without duplicating path-derived or qualified names.
- e0f09b4: The `eve dev` schedule dispatch route now reuses the module loader path resolved when the server is built, preventing module resolution failures in the bundled Windows dev server.
- d194243: Fix Microsoft Teams HITL cards to show tool arguments, resume the recorded channel thread for message and invoke submissions, and authorize submissions as the Teams user who clicked the card.
- 4649f70: Local `vercel build` runs now select the hosted Workflow runtime and prewarm sandbox templates, so their output can be deployed with `vercel deploy --prebuilt`. Builds that require templates fail with setup guidance when Vercel OIDC credentials are unavailable instead of emitting broken prebuilt output.

## 0.23.0

### Minor Changes

- e5d142f: Make the built-in `agent` tool root-only, so copies created by it cannot delegate recursively. Declared subagents can still call their own nested subagents, and `limits.maxSubagentDepth` has been removed.
- 9a594c2: Infer authored channel metadata directly from the channel definition passed to `isChannel`, without compiler-generated declarations. Use `isChannel(...)` whenever you need authored metadata type narrowing; direct `channel:<name>` comparisons continue to identify channels but no longer narrow authored metadata.

  The `.eve/**/*.d.ts` TypeScript include is no longer needed. Existing apps may remove it, but leaving the unmatched glob in place does not change typechecking.

## 0.22.6

### Patch Changes

- 5035812: Vercel deployments now emit `framework: { slug: "eve" }` alongside the version in the Build Output API config. Vercel's build-output deserializer drops the entire `framework` object when `slug` is absent, so this restores framework attribution end to end — `framework_slug` and `framework_version` are now populated in AI Gateway routing and access logs.
- 9cd5c99: chatSdkChannel now mounts both GET and POST on each adapter's webhook route, so adapters that verify with a GET challenge like X's CRC check work through the bridge. POST-only adapters are unaffected.
- caa0c17: `eve dev` now keeps Nitro build inputs outside prunable runtime snapshots. Long-running development servers no longer fail structural rebuilds with stale import errors after snapshot cleanup.
- 01f0345: Resume active local workflow runs on the agent-scoped queue after restarting the eve server.

## 0.22.5

### Patch Changes

- c8f00aa: Add `experimental_chatgpt` under the new `eve/models/openai` subpath: it returns an AI SDK language model served through the local Codex login (`codex login`), billed to the ChatGPT subscription, and defaults to `gpt-5.6-sol`. Direct provider API request errors now also surface their upstream message when one is available.
- 640cd8e: Keep provider streams moving while durable event writes are in flight. eve now coalesces only adjacent queued text or reasoning appends behind an ordered writer, preserving event order while avoiding one durable round trip per provider delta.
- a5b43e7: Add `eve extension init` and `eve extension build` for scaffolding and building extension packages.
- a325195: `limits.maxSubagentDepth` now defaults to `1` instead of `3`. Agents that rely on deeper default delegation should set `limits: { maxSubagentDepth: 3 }` (or another value) explicitly.
- 4f86a21: Persist AI SDK approval-resume response messages in session history so approved local tool results survive later provider requests.
- 3577534: Update the bundled Workflow runtime dependencies to their latest 5.0 beta releases.
- bd780bd: Update the bundled Workflow runtime to `@workflow/core@5.0.0-beta.30` and align its world packages.

## 0.22.4

### Patch Changes

- b5aedaf: The shared integrations catalog gains 33 curated MCP connections from the Vercel Connect preset directory (Airtable, Stripe, Sentry, Supabase, Zapier, and more) for the docs integrations gallery, and the connection scaffolder now skips gallery-only catalog entries, so the `eve connections add` picker is unchanged.
- edc93cc: Keep the mounted extensions guide out of the docs sidebar for now. The page stays at `/docs/extensions`, but the feature isn't surfaced in the nav while its API stabilizes.
- f00f084: Add named multi-agent routing to `withEve` and `useEveAgent`. Next.js apps can now configure multiple eve roots with `agents`, then target one from the frontend with `useEveAgent({ agent: "name" })`.
- f83d47d: `defineRemoteAgent` now accepts a function for `url`, resolved at runtime instead of baked at compile time. Return a `string` (or `Promise<string>`) from `() => process.env.MY_SERVICE_URL` to target an endpoint supplied by a runtime env var, known only once the deployment runs.

## 0.22.3

### Patch Changes

- 8223498: Start remote authentication when a credentialed Vercel deployment returns an `UNAUTHORIZED` protection response.
- 79df338: feat(eve): scaffold projects with bundler module resolution

  `eve init` now writes a `tsconfig.json` using `"moduleResolution": "bundler"` (and `"module": "esnext"`), which matches how eve compiles authored agents and extensions. Relative imports in your agent and extension source no longer need `.js` extensions (e.g. `import extension from "../extension"`).

- 173fa5d: Restore the `DISCORD_BOT_TOKEN` environment fallback for proactive Discord messages, typing indicators, and bot-authenticated requests when `discordChannel()` is configured without explicit credentials.
- 89cd2d6: Eval assertion `count` options now accept predicates, allowing ranges such as “at least two” while preserving exact numeric counts.
- fdf56ef: feat(eve): mounted extensions

  Package eve capabilities — tools, connections, skills, instructions, hooks — as a reusable package and mount it under `agent/extensions/`, as a file (`crm.ts`) or a directory with co-located override slots that shadow the extension's own contributions. Contributions compose into the agent under a `<namespace>__` prefix. Author with `defineExtension` from `eve/extension`, taking an optional Standard-Schema `config` read via `extension.config`; `defineState` is auto-scoped to the package. `eve build` compiles the package to runnable JavaScript with type declarations and fills its `exports`, so a published extension installs and mounts with no second compiler. `eve` is a peer dependency whose declared range eve enforces at mount; an extension cannot declare a sandbox, agent config, schedules, or limits, or mount other extensions.

- 89f13e0: Hardened frontmatter parsing and OpenAPI connection loading.

  All frontmatter parsing now runs through a single safe-by-default helper with gray-matter's code-capable engines disabled, so a `---js` / `---javascript` fence throws instead of being `eval()`d. Previously only authored markdown (skills, schedules, instructions) was hardened; the eval YAML loader and the OpenAPI spec loader used gray-matter's defaults and would execute such a fence. This closes that path for OpenAPI specs, which are fetched over the network. Parsing untrusted frontmatter as code is now opt-in only, and a direct import of the bundled gray-matter outside the wrapper fails CI.

  OpenAPI spec URLs and the resolved base URL are now required to use `https` (plain `http` is still allowed for loopback hosts during local development), so neither the spec fetch nor the credentialed operation calls run over cleartext; the spec transport is also re-checked after redirects.

- aff35e2: Stop `eve dev` source snapshots from copying nested Git repositories and worktrees, preventing duplicate checkouts from inflating each development snapshot.
- 9087496: Prevent brokered credential values from being exposed to commands running in Microsandbox. Guest Git configuration continues to use broker-managed placeholders for authenticated requests.
- 72c58ae: Recover `eve dev <url>` authentication when Vercel Deployment Protection returns an SSO redirect or a structured protected-deployment response.
- 87688f9: Slack outbound messages now preserve literal bare `@` tokens, including scoped package names, while explicit `<@USER_ID>` mention syntax continues to pass through unchanged.
- c1c4ee5: Preserve query parameters passed to `eve dev` and send them on every agent request, including session POSTs and streams.

## 0.22.2

### Patch Changes

- 4da4d86: Fixed Anthropic prompt caching placing the final cache breakpoint one message too early. Fresh tool results were billed as uncached input every turn and only entered the cache on the following request, capping the effective cache hit rate near 50%; the breakpoint now sits on the last message of each request, so agentic tool loops get near-full prefix hits.
- 4446f96: Update the vendored Workflow SDK packages to the latest 5.0 beta releases. eve now delegates world target selection and construction to the upstream SDK instead of maintaining parallel factory and compatibility logic, and no longer disables stable Workflow Turbo mode.
- 3da5def: Retry transient provider overload errors delivered inside model streams. Classified transient failures get at most three fresh model-call attempts, while other recoverable task-mode errors fall back to Workflow's durable step retries without multiplying retry budgets.
- 2afed3b: Update `withEve()` to generate Vercel Build Output service routes for eve instead of the legacy Next.js rewrite setup. The generated output now uses the stable `services` field and service routes, including in hosted Vercel builds where no local `.vercel/project.json` exists, so Vercel builds the eve service without Next.js rewrites.
- 3983d36: The Slack channel's default typing indicator for `actions.requested` now shows the action's contents instead of a generic `Running <tool>...` label: the tool name plus its most telling argument (`grep useEveAgent`, `read_file agent/agent.ts`), the subagent or remote-agent name for dispatched calls, and `+N more` for batches. The label helpers are exported from `eve/channels/slack` as `describeActionRequest` and `describeActionRequests` for use in custom handlers.
- 15309f3: New projects created with `eve init` now use stable TypeScript 7.0.2 instead of the release candidate.

## 0.22.1

### Patch Changes

- 9c63a4e: Export `callSlackApi` and `resolveSlackBotToken` from `eve/channels/slack`. Code running outside a webhook-side handler — schedules resolving reactions or reading history, for example — has no `ctx.slack` handle; these were the internal primitives behind `slack.request`, already public-shaped and documented, and are now importable so apps stop hand-rolling `fetch` against the Slack Web API.
- 210f097: Session sandboxes are now keyed per durable session instead of per deployment, so redeploying no longer discards a session's `/workspace` state. A session gets a fresh sandbox only when the sandbox definition itself changes (authored sandbox source, workspace seed content, or `revalidationKey`), and `onSession` runs again on the replacement sandbox.
- a3efd4b: Render Slack HITL button prompts as card blocks, move approval tool input into collapsible containers, and keep answered-card updates scoped to the answered request so sibling batched approval buttons remain clickable.
- 3c6abbf: Surface authorization prompts and completion updates from local subagents on the parent channel, including through nested delegation chains, while keeping the authorization callback scoped to the child session.

## 0.22.0

### Minor Changes

- 2958abf: feat(eve): add `konsistent` with initial config to enforce structural conventions

### Patch Changes

- b7d1089: Add `defineDynamic({ fallback, events })` support for scoped dynamic agent model selection. Agents can choose a model once per session, once per turn, or per model step while keeping a compiled fallback for metadata and unset scopes.
- bd287b1: fix(eve): pass error messages when tool call input is invalid back to model instead of throwing so that it can try again

## 0.21.1

### Patch Changes

- 0b42ba1: `eve eval` now shuts down tracked sandbox handles after a local one-shot eval run completes. This prevents local sandbox compute, including microsandbox sessions, from outliving the eval process.

## 0.21.0

### Minor Changes

- 79e9959: Expand the Chat SDK channel (`chatSdkChannel`): post completed assistant messages as markdown, stream replies via post-then-edit (configurable with `streaming` and `streamingEditIntervalMs`), surface typing status on turn start and tool calls, and degrade optional adapter operations (`startTyping`, `editMessage`) gracefully when an adapter does not implement them. Add the `messageToUserContent` inbound helper and export `isNotImplemented`. The default adapter webhook route is now `/eve/v1/{adapter}`.
- 73a9bf9: feat(eve): write skills into `$HOME/.agents/skills` instead of the workspace directory

### Patch Changes

- 99c2380: Subagents now report their token usage back to the caller — local, runtime, and remote alike. A completed turn carries the session's token totals (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`) on its terminal result; remote agents transport the same totals over the session callback. The parent's turn emits one `invoke_agent` span per usage-bearing result (`gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `gen_ai.usage.*`, per the OpenTelemetry GenAI semantic conventions) in the caller's trace. Remote usage requires both sides to run this version; collection stays best-effort everywhere.
- c5cddb6: `message.received` events now include structured `parts` with text and file metadata so clients can render user attachments without parsing the flattened message summary. The default message reducer projects those attachments as `file` message parts while keeping raw bytes and internal sandbox paths off the stream.
- 5ef4ec6: Reintroduce the `ExperimentalWorkflow` opt-in marker in `eve/tools`. Re-exporting it from `agent/tools/workflow.ts` enables the `Workflow` orchestration tool, which can spawn the agent's subagents from model-authored JavaScript. Workflow-spawned subagent calls are now capped per program by the new `limits.maxSubagents` agent setting (default 100) — calls beyond the budget resolve with a `WORKFLOW_SUBAGENT_LIMIT_REACHED` error result instead of starting a child session — and the tool stays root-only, so delegated subagent sessions never receive it.
- 61745d5: Slack channel posts that combine Markdown and file uploads now send the Markdown message first and upload files as a threaded follow-up. This preserves Slack's full Markdown rendering, including tables, instead of downgrading the response into a file upload comment.
- d408d0b: Reaching a session token limit no longer fails interactive sessions outright. The harness now pauses and sends a deterministic HITL continuation prompt; answering "Continue" grants a fresh budget window of the configured size, while "Stop" ends the session gracefully with `session.completed`. Task-mode sessions keep the structured `SESSION_TOKEN_LIMIT_REACHED` failure so parent tool calls receive an error result.
- da2ec6c: Delegated subagent sessions now receive a share of the parent's remaining token quota at dispatch time — the remainder split across the batch's delegated calls — instead of a fixed 5M input-token cap, and a completed child's usage counts against the parent's quota, so a delegation tree can never outspend the budget configured at its root. Session token limits also accept `false` to uncap a session explicitly. Delegated children likewise inherit the parent's delegation caps (`limits.maxSubagentDepth` and `limits.maxSubagents`); on every inherited axis the tighter of the configured and inherited value wins.

## 0.20.0

### Minor Changes

- 6f9364a: Sandboxes are now stopped when the eve server shuts down. Self-hosted production servers stop every open sandbox (microsandbox VMs, Docker containers, Vercel sandboxes, just-bash interpreters) on `SIGTERM`/`SIGINT`, matching the cleanup `eve dev` already performs, and sessions reattach from persisted state on the next start. Breaking change for custom sandbox backends: `SandboxBackendHandle` gains a required `shutdown()` and the unused `dispose()` is removed.

### Patch Changes

- 7699e98: `eve eval` now prints a clear, actionable message when it finds no evals but detects `*.eval.ts` files placed inside `agent/`. Instead of the generic "No evals found", it names the offending directories and reminds you that eval files belong in the top-level `evals/` directory (a sibling of `agent/`).
- f3a05c5: `ToolContext` and `ApprovalContext` now expose `callId`, the tool call id carried by the call's stream events, so approval-gated tools can key records to one identity across proposal, rejection, and execution.
- f9621b6: Resuming a durable session whose history references a file attachment no longer fails the turn when the staged bytes are gone (for example after a redeploy pointed the session at a fresh sandbox). The missing attachment degrades to a `FileNotFound` text notice the model can interpret, so the run continues instead of ending in `session.failed`.
- c233a6a: The turn harness now propagates a cooperative `AbortSignal` end to end: model calls, retries, recovery, compaction, and tool executions all honor it, and an aborted turn settles with a canonical `TurnCancelledError` that is never retried or misclassified as a failure. Authored tools receive the signal as `ctx.abortSignal` (and via the AI SDK execute options), and framework tools forward it into sandbox commands, file I/O, `web_fetch`, and MCP/OpenAPI connection calls. This is the lowest layer of turn cancellation — no trigger exists yet, so runtime behavior is unchanged until the cancellation API ships.

## 0.19.0

### Minor Changes

- 92f5162: add generic chat sdk channel for adapter-backed agents

### Patch Changes

- 8892504: Render the deployment home page with the eve SVG wordmark, baked-in agent name, and refined ready-state layout.
- 3daaba0: Reduce development runtime snapshot disk usage by excluding `.env*`, generated dependency, and build output directories, using clone-friendly file copies where supported, and pruning stale snapshots after dev rebuilds.
- 74ce164: reuse chat sdk twilio primitives for webhook, api, and voice helpers
- c0a0ae2: Terminal model-call failures in delegated subagent runs (e.g. an unresolvable model id returning 404) now propagate to the parent as a failed subagent result instead of a successful empty output, so orchestrator sessions no longer report success when a delegation failed.
- 0498252: Tool execution failures now return failed tool results to the model instead of leaving streamed tool calls without matching result history. Agents can recover from failed calls such as a missing `load_skill` target within the same turn.

## 0.18.2

### Patch Changes

- c5da8e7: Sandbox API requests now append an `eve/<version>` token to the `user-agent` so the sandbox control plane can attribute traffic to eve.

## 0.18.1

### Patch Changes

- 68365e8: Show tool call input in Slack approval prompts so operators can inspect approval-gated actions before approving.
- 68365e8: Harden Slack HITL posting against API limits: large approval batches now split across multiple messages instead of exceeding Slack's 50-block cap, and long freeform answers are truncated so the answered-card update cannot fail.

## 0.18.0

### Minor Changes

- a75dd47: Vercel sandbox: drop the `runtime` option. eve now always boots its hosted sandboxes from the published eve image.

### Patch Changes

- afc7ded: Allow `eve dev` to start from a package-less flat agent that only has `instructions.md`. Development runtime snapshots now generate private package metadata when the authored app has none.
- 7d1084d: fix(eve): remove unnecessary preview deployment check that prevented production access from `eve dev`
- 63f94f0: Remove optional framework peer dependencies from the published package metadata so installs no longer resolve unused framework packages.
- ba2e0ce: Create new Vercel projects through `vercel link` instead of posting directly to the projects API. This lets the Vercel CLI apply its framework and local config handling while eve reads the resulting link metadata, keeps framework-specific eve host integrations when detected, and otherwise ensures new projects use the eve framework preset.

## 0.17.2

### Patch Changes

- afa22f8: Cap recursive subagent delegation at three child-session levels by default, configurable with `defineAgent({ limits: { maxSubagentDepth } })`. At the limit, eve no longer advertises subagent tools and blocks stale delegated calls before starting another child session.
- 55e9ad5: Update the scaffold's default agent model to `anthropic/claude-sonnet-5`. New agents created with `eve init` (and the setup model picker's pre-selected default) now use Claude Sonnet 5 instead of Claude Sonnet 4.6.
- f26d600: use Chat SDK Slack format primitives for Slack mrkdwn conversion
- 087d6fd: use chat sdk slack api primitives for slack channel api helpers
- 70ebe69: use Chat SDK Slack webhook primitives for Slack channel parsing and verification
- ed8a935: Keep the `Workflow` orchestration tool root-only. Delegated subagent sessions can still call visible subagent tools directly until the configured depth cap, but eve no longer advertises `Workflow` from those child sessions.
- 37bd2bb: Use authored `eveChannel()` auth for `GET /eve/v1/info` so remote `eve dev` can authenticate with the same policy as the session routes.
- 2fdc561: Add `limits.maxInputTokensPerSession` and `limits.maxOutputTokensPerSession` to stop a durable session from starting more model calls after its accumulated provider-reported input or output token usage reaches the configured cap. Root sessions default to a 40M input-token budget, delegated subagent sessions default to 5M, and authored input limits override those defaults.
- 39c90de: Add explicit `dev:eve`, `build:eve`, and `start:eve` scripts to generated Web Chat projects so users can run the embedded eve app directly when needed.

## 0.17.1

### Patch Changes

- 97aa99b: Add HTTP Basic userinfo and repeatable `-H, --header` support to `eve dev` URL targets so the terminal UI can send credentials or routing headers to protected remote deployments.
- c7827fb: Stop injecting subagent tool descriptions into delegated child prompts. Child runs now receive only the caller's delegated message plus the stable subagent invocation wrapper.
- 739af96: Update eve's bundled Workflow SDK dependency set to the latest 5.0.0 beta releases, keeping the core package and local workflow world aligned.

## 0.17.0

### Minor Changes

- 02ed501: Remove the experimental `ExperimentalWorkflow` opt-in marker from the public `eve/tools` API and remove the dynamic Workflow docs. The internal runtime path remains in place for existing compiled manifests, but authored apps can no longer enable the tool through the public API.

### Patch Changes

- 6dc84fc: Keep Telegram proactive private chat sessions keyed to their chat or topic after outbound sends, while group and supergroup proactive sends still anchor to the bot message id.

## 0.16.2

### Patch Changes

- 9580a88: Disable the Workflow SDK turbo first-delivery path for eve. Workflow runs now stay on the fully ordered runtime path instead of the beta turbo mode.

## 0.16.1

### Patch Changes

- 8470695: HTTP channels can now opt into browser CORS with preflight handling. Use `defineChannel({ cors })` for custom channels or `eveChannel({ cors: true | options })` for the eve channel; omitted CORS remains disabled.
- aa3aca4: The GitHub channel now accepts Vercel Connect-forwarded webhook payloads that omit `x-github-event` and `x-github-delivery` by inferring the supported event type from the payload shape. Headerless forwarded payloads now emit a warning with the inferred metadata instead of being silently acknowledged and ignored.
- 8713a71: Fix human-in-the-loop approval resume behavior so text replies like `approve` resolve pending tool approvals and unrelated follow-up messages no longer synthesize a denial. Rejected approval results now include explicit approval and not-run metadata for clients.
- 7fd53f7: Update the curated Linear MCP connection to use Linear's Streamable HTTP endpoint at `https://mcp.linear.app/mcp`. The MCP and OpenAPI connection docs now include fuller setup guidance for Vercel Connect, static credentials, filters, and approvals.
- c0f9749: Fix Vercel Connect local interactive connection authorization when the dev server uses an IPv4 or IPv6 loopback address. OAuth callbacks now retain the active port while using the `localhost` hostname accepted by Connect, and local `/connect` refreshes the dev runtime before the next prompt can use the new connection.
- c14b022: The `eve dev` TUI retries one transient agent-inspection failure before treating a local or remote agent as unavailable.

## 0.16.0

### Minor Changes

- 24faac0: Add a searchable `/connect` flow to the local dev TUI. It scaffolds an MCP connection, resolves its Vercel Connect connector, and reuses the model setup flow to create or link a Vercel project when needed. Local Vercel users now authorize Connect with their Vercel user ID instead of a reserved OIDC issuer.

### Patch Changes

- ddda14c: Fresh agents now start model setup from their prefilled `/model` prompt, installing the Vercel CLI and logging in when those prerequisites are missing. Other `eve dev` sessions leave missing model setup as an attention prompt.
- ca8512a: Generated projects now emit peer-resolution metadata only for their selected package manager. pnpm scaffolds no longer include npm or Yarn fields that can make frozen Vercel installs fail.

## 0.15.5

### Patch Changes

- 8078807: Render authorization prompts in the default web chat projection. Scaffolded web UIs now show OAuth sign-in affordances from `authorization.required` events and update them when authorization completes.

## 0.15.4

### Patch Changes

- da83b03: Slack assistant-thread status text now strips lightweight Markdown before calling Slack, so model progress updates like `**Considering turbo tasks**` display without literal formatting markers.
- 5b31627: Add a deterministic `mockModel` eval helper with static, prompt-aware, and tool-calling responses.
- 2e00da7: Scope workflow queue prefixes to each eve agent so multiple uniquely named agents can deploy in the same project without consuming one another's workflow messages.
- 86ae773: Clarify Vercel build failures when an agent pins the Docker or microsandbox sandbox backend. The error now explains those local backends are unavailable on Vercel and directs users to `defaultBackend()` or an explicit Vercel-compatible backend.

## 0.15.3

### Patch Changes

- d8449cf: Keep provider-managed web search calls replayable when the model emits narration before results or when the provider returns an error.

## 0.15.2

### Patch Changes

- f1abdfd: Deduplicate repeated durable turn dispatches through turn-inbox ownership so a duplicate child workflow no longer fails the active session.
- f1abdfd: Keep each logical turn active while local or remote subagents run, including while proxying child input requests, so child completion resumes the same turn instead of starting a replacement turn.

## 0.15.1

### Patch Changes

- b049756: Use the active eve development server URL for connection authorization callbacks. Local Vercel Connect flows now return to eve's actual port instead of Workflow's port 3000 fallback.
- 2933ab2: The local `eve dev` status bar now shows a gray `:port` badge and retains it as terminal width narrows. Status segments now use tighter spacing.
- 2e4e15d: `eve init` now accepts `--yes` as a no-op compatibility flag and warns before continuing.
- 2933ab2: Running `eve dev` interactively now reconnects to the healthy loopback dev server recorded for the same app root, with a fresh session for each attached terminal UI. Eve replaces stale or malformed state when it starts a new server. `--host`, `--port`, or `PORT` skips reconnection and reports a healthy recorded server instead.

## 0.15.0

### Minor Changes

- 194a8bb: Add snapshot-based turn and session assertions, lifecycle-aware tool and subagent matching, typed event checks, recorded requirements, and explicit skipped results. The simplified API uses `succeeded`/`parked`, completed calls by default, exact `count` options, and `require*` lookups so evals no longer need manual event scans or thrown assertion errors.

### Patch Changes

- f618bef: New Vercel project names now show the suggested name as a placeholder, so typing replaces it instead of editing a prefilled value.
- 194a8bb: Make `isChannel` recognize authored channel imports evaluated in a different local runtime bundle from the route instance.
- d83b418: eve's health endpoint (`/eve/v1/health`) now responds to `HEAD` requests, not just `GET`, so load balancers and uptime monitors that probe with `HEAD` (UptimeRobot, Kubernetes probes, and others) no longer report a healthy deployment as down.
- e5ccf93: Self-hosted `eve start` now registers the workflow queue handler for custom (non-Vercel) worlds, so jobs dispatched by a configured world no longer return `Unhandled queue` or leave runs stuck `pending` — and you no longer need `eve dev --no-ui` to run a local world in production. eve also fails fast at boot with an actionable error when a configured workflow world's `@workflow/*` version is incompatible with the line eve bundles, instead of surfacing a cryptic `ZodError` deep in workflow replay.
- 3865605: Stream `actions.requested` as each model tool call arrives, before the tool finishes or a runtime action is dispatched.

## 0.14.0

### Minor Changes

- 78ef30a: Standardize authored tools and connections on an `approval` function that receives the active session context and returns AI SDK 7 approval statuses, with synchronous and asynchronous policies supported. Boolean results remain supported as aliases for user approval and no approval, schedules no longer accept approval configuration, and no AI SDK 6 `needsApproval` adapter remains.
- 5c32eb0: Remove `defineAgent({ experimental: { codeMode } })` and the `EVE_EXPERIMENTAL_CODE_MODE` fallback. Tools are always exposed directly to the model; model-authored JavaScript orchestration remains available through the experimental `Workflow` tool for subagents and remote agents.

### Patch Changes

- a3d8441: Fix dynamic `Workflow` fan-out so concurrent subagent calls dispatch together, replay in deterministic program order, and resume reliably across runtime isolates. Generated pnpm workspaces now exempt the bundled code-mode package from release-age gating so fresh eve releases install immediately.
- 91e43ae: Upgrade eve to the stable AI SDK 7 release and copy vendored AI SDK declarations directly from the installed packages. Newly scaffolded pnpm workspaces now exempt the AI SDK, Vercel, and Workflow package families from minimum release age checks.
- 89969b2: Add a top-level `defineAgent({ reasoning })` option that forwards provider-agnostic reasoning effort to the agent's turn model calls.
- 5c32eb0: Strengthen the built-in `agent` tool guidance so models know when and how to split large tasks across a fixed batch of parallel recursive calls.
- 7c532fe: MCP and OpenAPI connections can now resolve `auth` providers and headers from the active session context, enabling per-caller and per-tenant credentials.
- 72b3d0e: Keep Slack sender ids attached to their message text and add an opt-in `threadContext` setting that injects ID-attributed thread replies since a configurable boundary. Workflow titles retain the original Slack text, while later turns and authorization prompts consistently use the current caller.

## 0.13.8

### Patch Changes

- 9d72bb1: Seed session, subagent, and turn workflow attributes when their runs are created so Workflow turbo mode cannot race tag writes against run creation.

## 0.13.7

### Patch Changes

- c8014d1: Improve Vercel Connect-backed connection auth by allowing authored definitions to include the `evict` hook and clarifying `principal_required` guidance when user-scoped connections run without an authenticated user principal.
- ff44c4c: Clarify scaffolded guidance for locating bundled eve package docs in workspaces and local installs.
- 30c5965: Preserve dynamic tool approval gates when session- and turn-scoped tools are replayed from durable metadata. If a replayed approval callback cannot be recovered, eve now requires approval by default instead of silently running the tool unguarded.
- 55af52e: Acknowledge Slack view submissions with an empty response body so submitted modals close without an error.
- dd960df: Fix Vercel CLI detection on Windows by invoking npm's command shims through `cmd.exe`, so an installed `vercel` command is no longer misreported as missing.

## 0.13.6

### Patch Changes

- 7f66a06: Add opt-in GitHub channel hooks for check suite, check run, and workflow run webhooks, with normalized CI metadata and pull request dispatch.
- a63dfa2: Project search now resolves exact names directly and ranks one fallback result page, avoiding unbounded substring-match pagination for short queries.
- a63dfa2: Fixed remote `/vc:login` rejecting a freshly resolved Vercel project with "The local Vercel OIDC token does not match the resolved deployment: owner_id." The verified deployment now takes its owner id from Vercel's response instead of the team slug used to scope the lookup, so it matches the OIDC token's `owner_id` claim.
- a63dfa2: In remote sessions, `/vc:login` resolves the target Vercel project and owning team from the deployment URL. When the target requires authentication and Vercel cannot resolve its host in the active scope, the flow asks you to select another team, then reruns the lookup in that scope. When access is denied, for example because a team SSO session expired, it re-authenticates and retries.
- a63dfa2: Remote `eve dev --url` now treats `/eve/v1/info` as best-effort inspection rather than a connection gate. Once authentication succeeds and the deployment is reachable, the session connects even when the agent info route is absent (confirmed via the public health route) or returns an unrecognized shape (e.g. a deployment built from an older eve). Inspection-only data is simply omitted from the header in that case, and the underlying parse failure now names the offending fields instead of an opaque message.
- a63dfa2: Remote `eve dev --url` sessions now show deployment and authentication state, try refreshed project-scoped OIDC credentials at startup, and open a cancellable `/vc:login` recovery flow when access is rejected. The flow can update the target project's Trusted Sources after confirmation.
- c5071e6: Ensure every eve Workflow runtime entrypoint installs the eve queue namespace through a single guarded boundary.
- c9e895b: Fix `eve dev` streaming throughput and time-to-first-token degrading as parked (`ask_question` / HITL) sessions accumulate. The dev runtime's NDJSON event-stream reader now forwards cancellation to the underlying run stream, so disconnecting from a parked session no longer leaks a filesystem polling loop for the life of the dev server.
- c6b2da8: Add `$eve.channel_request_id` workflow attributes from Vercel's `x-vercel-id` header so session and turn workflow runs can be joined back to the inbound request that started or resumed them.
- ab3e6e8: Give each threadless proactive Slack session a unique temporary continuation token so overlapping scheduled runs targeting the same channel do not conflict before they anchor to a Slack thread.
- a63dfa2: The dev TUI's `/vc` and `/login` commands are now `/vc:install` and `/vc:login`. `/vc:login` is the single Vercel authentication command: it logs in locally and, in remote (`eve dev --url`) sessions, recovers access with Vercel OIDC.

## 0.13.5

### Patch Changes

- c927ecd: Confirm continuation-token ownership before an agent turn starts or a session re-keys. Competing sessions now fail before processing input, and successful delivery reports the hook owner atomically.
- 5f0f69f: Use Parallel through AI Gateway for the built-in `web_search` tool with every string model. Gateway requests no longer select native provider search tools or pin routing to a model provider.
- 430ed8c: Teach agents that conditionally delivered work can finish successfully without sending a message. Polling schedules can now intentionally skip delivery without treating an accidental blank model response as success.
- 25b1b14: fix(eve): catch unserializable tool output values instead of sending them to the model

## 0.13.4

### Patch Changes

- efca390: Make optional sandbox engine loading more resilient after auto-install. eve now
  probes installed engine packages in a cache-isolated worker, checks ancestor
  `node_modules` directories for workspace-hoisted installs, and reports a clear
  post-install diagnostic when an engine package still cannot be loaded.
- 7079d08: Bundle client-safe vendored dependencies in a neutral chunk group so `eve/react` can use the Zod-backed `/eve/v1/info` validator without pulling in Node-only vendored runtime helpers.
- 598b5e0: Clear pending connection/tool authorization state after a matching callback resumes a session, so Slack threads do not keep waiting for already-completed auth and swallow follow-up messages.
- 9298c90: Upgrade the Workflow development packages to their latest beta releases.

## 0.13.3

### Patch Changes

- b33c611: use shared Chat SDK Block Kit primitives for Slack card rendering

## 0.13.2

### Patch Changes

- d82e8d1: Consolidate model provider setup into one choice between project-backed AI Gateway, an inline `AI_GATEWAY_API_KEY`, and direct provider credentials. Gateway key validation now reports its latest result inline without leaving stale errors in the setup panel.
- b29e2ae: Remote clients can now send Vercel OIDC credentials through a dedicated auth mode and reject malformed agent metadata before using it.

## 0.13.1

### Patch Changes

- 9d8bd6e: Existing production sessions now refresh their system prompt from the latest deployment before each model step. Long-lived channel conversations retain their history and state while adopting updated agent instructions.

## 0.13.0

### Minor Changes

- 306e14e: Remove the top-level `auth` field from `defineTool()` and require tool auth providers to be passed inline to `ctx.getToken(provider)` or `ctx.requireAuth(provider)`.
- f00ca73: Search every Vercel project in the selected team and preserve the selected project ID through linking.

### Patch Changes

- 36b67fc: Make `eve init` respect ancestor package-manager workspaces when scaffolding nested packages. The scaffold now updates workspace-owned package policy at the npm, pnpm, Yarn, or Bun workspace root instead of writing nested root-only config into the generated package.

## 0.12.3

### Patch Changes

- 680ff48: Text prompts now use block cursors, while active turns and model or channel setup use shared green progress pulses.
- 27a9701: Resolve extensionless relative imports whose target basename contains dots when bundling authored modules. Local files such as `./mock-registry.schemas` and dependency requires such as `./Reflect.getPrototypeOf` now probe Eve's configured `.ts` and `.js` extensions before being treated as asset imports.
- 3a64a8f: `eve init` with no target, when run by a coding agent, now prints a setup guide — what to ask the user, then the scaffold command — instead of scaffolding the current directory. The guide routes both channels (Slack credentials) and connections (per-user OAuth) through Vercel Connect so credentials are provisioned rather than hand-managed. `eve init <name>` and `eve init .` are unchanged.
- 3a64a8f: `eve init` now offers to open an installed coding-agent REPL when its CLI is on `PATH`, while keeping `eve dev` as the default. It detects Claude Code, Codex, Cursor, Droid, Gemini CLI, opencode, and Pi. The selected REPL starts with a project-specific setup prompt and `eve dev --no-ui` verification guidance. Coding-agent and non-interactive launches, plus systems without any supported CLI, keep the existing development-server handoff.
- 86a35eb: Add inline tool auth provider overloads so tools can call `ctx.getToken(provider, options?)` and `ctx.requireAuth(provider, options?)` without declaring a single top-level `auth`. Vercel Connect providers can be authored inline with `connect("service/agent")` or `connect({ connector, tokenParams })`; the existing top-level tool `auth` field and no-argument tool auth accessors remain supported for compatibility, but are now deprecated in favor of inline providers.
- 25ab1e7: Preserve dev-runtime snapshots that are still referenced by local durable workflow data so parked HITL turns can resume after `eve dev` rebuilds.
- 504f59e: Allow `eve eval` target checks to match a scoped package name such as `@acme/agent` against the runtime agent identity `agent`.
- 0dca794: Restore Slack authorization status updates by posting a link-free public status while sending the sign-in challenge privately, then updating the public status when authorization completes.
- 3548363: Strengthen Vercel and just-bash process streaming with deterministic completion, safe output cancellation, and idempotent process operations.

## 0.12.2

### Patch Changes

- 8f7d97b: Keep Vercel Sandbox option types synchronized with the installed SDK by vendoring its upstream declaration files instead of maintaining a hand-written copy. Vercel-backed file reads now convert provider Node streams to Eve's public Web stream contract.

## 0.12.1

### Patch Changes

- 3f3a86b: Improve conversation compaction for longer, more reliable sessions.
- e296fb8: The dev TUI now opens `/model` when the runtime confirms no model provider is configured and refreshes model access after setup. Selected rows now use padded inverse labels with a filled arrow.
- f68ecbe: Set the Eve Vercel framework preset when creating standalone Eve projects.
- c084232: Verify remote Vercel deployment origins against the owner and project supplied by `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID`, or by a local project link, before sending ambient credentials. Remote dev and eval clients now refresh scoped OIDC tokens per request and refuse to forward credentials across redirects. Remote `eve dev` and `eve eval --url` targets now require `https://` (loopback hosts may still use `http://`).

## 0.12.0

### Minor Changes

- 7df41e1: Dynamic map resolvers no longer auto-prefix entries with the file slug — the map key is the tool/skill name verbatim (a single `defineTool`/`defineSkill` is still named after the file slug). Namespace keys yourself (e.g. `team__playbook`) when a bare name might collide. A dynamic tool/skill overrides a same-named authored one; two dynamic resolvers emitting the same name now throw, recommending manual namespacing. Connection tools are renamed accordingly: the search tool is `connection_search` and discovered tools are `<connection>__<tool>` (e.g. `linear__list_issues`).

### Patch Changes

- 10e9237: Fix code-defined models under `eve dev`, including NodeNext `.js` imports that target authored `.ts` files. Runtime model resolution now reuses the active agent bundle's module map and node scope, so child agents resolve their own models without rebuilding authored modules on each step.

## 0.11.10

### Patch Changes

- c707ca3: Keep `eve init` and local `eve dev` progress on one terminal row. Init now includes elapsed completion times and preserves useful package-manager diagnostics on failure. With `EVE_LOG_LEVEL=debug`, both commands use plain phase logs instead of animation.
- 2197c14: Dynamic skill resolvers that return a map now name every entry `<slug>__<key>` even when the map holds a single entry, matching dynamic tools and the documented contract. Previously a one-entry map was advertised and materialized under the bare resolver slug, so `load_skill` failed to find it and adding a second skill silently renamed the first. `load_skill` failures now also list the available skill names so the model can correct a wrong id.

  Adds a `t.loadedSkill(skill, opts?)` eval assertion — sugar for `t.calledTool("load_skill", { input: { skill }, ... })`.

- d22fd04: In the dev TUI, Ctrl+C now clears a non-empty chat or freeform `ask_question` prompt instead of quitting. On an empty prompt it still quits, and during a running turn it still interrupts.
- d22fd04: The dev TUI prompt now takes multi-line input in both chat and freeform `ask_question` fields. Pasting multi-line text inserts it intact instead of submitting at the first line, `Shift+Enter` inserts a newline, a tall prompt scrolls within the terminal height, and editing moves by whole graphemes so wide and emoji characters aren't split.

## 0.11.9

### Patch Changes

- 4bfbaa0: Add root agent `experimental.workflow.world` configuration for selecting an installed Workflow world package. Eve now loads and registers the configured world at runtime and documents how self-hosted deployments can provide a custom Workflow world.

## 0.11.8

### Patch Changes

- 4622d94: Point the npm README, runtime landing page, and setup guidance at the canonical eve documentation domain.
- bfc7191: Use the official TypeScript 7 `tsc` compiler for eve builds, base generated projects, and fixture typechecks. Next.js projects and generated Web Chat apps pin `typescript@6.0.3`, which still provides the JavaScript compiler API Next.js requires.

## 0.11.7

### Patch Changes

- 11a9a3e: Report image-pull and VM-boot progress during microsandbox creation, and include phase and provider-specific recovery guidance when prewarm fails.
- 7b8df64: Serialize optional sandbox engine auto-installs and reload newly installed engines through their package entrypoint file instead of retrying the cached bare specifier. This prevents first-run `eve dev` sessions from racing microsandbox installation or surfacing Node's stale same-process module-not-found result after Bun installs `microsandbox`.

  `eve init` also supports `EVE_INIT_PACKAGE_SPEC` so local tarball/source validation can make the generated project install the same eve build under test instead of resolving the published semver range from the registry.

- 159d4af: Slack reasoning typing indicators now update progressively when the cumulative status grows by at least four characters, preventing opening fragments from remaining stale without issuing one Slack request per token.

## 0.11.6

### Patch Changes

- 23cb00f: Slack channels now refresh assistant thread typing status during streamed reasoning, using a truncated reasoning snippet so long reasoning steps keep visible progress before tool calls or final replies.

## 0.11.5

### Patch Changes

- 4761011: Avoid creating workflow park hooks with an empty continuation token. Sessions that start without a token now wait until the first turn anchors one before registering the park hook.
- 93ff280: The `eve dev` header now shows the beta-terms link inline (`eve is currently in preview: <url>`), clickable via the terminal's own URL matcher. The verbose preview notice is dropped from the boot banner and from `eve init` output.
- 432503d: Clarify the duplicate `eve dev` process error with a copyable package-manager command for connecting to the existing local server instead of stopping it.
- c0c5cbf: Upgrades the workflow dependency to 5.0.0-beta.19
- 602e9e0: Detect parent workspace package managers when running `eve init <name>` so fresh agents created inside monorepos install with the workspace manager instead of always following the launcher.
- 0bd7aca: Warn when a Vercel build skips sandbox template prewarming because `VERCEL_DEPLOYMENT_ID` is missing, and direct users away from deploying that output with `vercel deploy --prebuilt`.

## 0.11.4

### Patch Changes

- e5b777b: Resolve AI Gateway OIDC readiness through Vercel's token resolver so `eve dev` recognizes projects linked by the Vercel CLI without requiring an environment pull or showing a missing-credentials setup issue.

## 0.11.3

### Patch Changes

- 1e2e8ef: Standardize the product name as `eve` across documentation, CLI output, diagnostics, generated text, and runtime messages.
- ea35d0e: Changing a model or configuring its provider in `/model` now returns to the prompt and prints the result there. Cancelling or choosing an external provider still returns to the menu.
- ea35d0e: The dev TUI now shows `/vc` or `/login` before `/model` when Vercel authentication is blocking model setup.
- 29e27b8: Run `vercel link` non-interactively when connecting a project via the dev TUI `/model` menu (and `eve link`). The link is already fully specified by the team and project picked in the TUI, so the CLI no longer inherits a TTY and can no longer surface its interactive prompts (such as the agent/MCP setup question), which previously corrupted the TUI.

## 0.11.2

### Patch Changes

- dbac239: Fix dynamic connection tools so approval gates from OpenAPI and other connection-backed tools are preserved when the tools are exposed to the model. Calls to connections with `approval: always()` now correctly park for HITL approval before execution.

## 0.11.1

### Patch Changes

- e7cdefd: Handle missing sandbox template and session state more gracefully across Vercel, Microsandbox, and Docker backends. eve now treats stale Vercel template references, missing Microsandbox session/template snapshots, and Docker template image races as recoverable provisioning misses so the runtime can rebuild or create a fresh sandbox automatically.

## 0.11.0

### Minor Changes

- 31fb09f: Remove the `withEve` Vercel output opt-out option. Next.js projects now skip generated Vercel Build Output writes when no linked Vercel project or existing output context is detected.

### Patch Changes

- ff80e38: The `eve eval --verbose` help text now refers to `t.log` (the actual eval context logging API) instead of the outdated `ctx.log`.
- f6c5932: Emit a `rejected` `action.result` stream event when a tool call is denied at a HITL approval gate. Denied calls previously left no trace in the session stream (the denial lived only in model history), so consumers like observability never saw the tool call resolve. The `action.result` status union now includes `rejected`, and the message stream version is bumped to `16`.

## 0.10.0

### Minor Changes

- c2ac540: Initial public release of the eve framework

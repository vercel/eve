---
title: "Upgrade Within 1.x"
description: "Highlights for each eve 1.x minor release: migration steps and behavior changes, notable fixes, and new features, with fixes that let you remove a workaround."
navTitle: "Within 1.x"
---

This page curates what changed in each eve 1.x minor release. To upgrade, read every section newer than the version you run, newest first. Do the migration steps before you deploy, then check the fixes for workarounds you can remove. Each item links the pull request that made the change. The [eve changelog](https://github.com/vercel/eve/blob/main/packages/eve/CHANGELOG.md) lists every change.

Upgrading from 0.91 or earlier? Start with [Upgrade to 1.0](/docs/guides/upgrade).

## Workarounds you can remove

| Release | If you…                                                                                                                   | Now                                                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1.1     | Stop the sandbox from a `turn.settled` hook with `ctx.getSandbox()` and `stop()` to limit cost                            | eve stops idle sandboxes itself. Remove the hook, because opening the sandbox to stop it resumes or creates it ([#6560](https://github.com/vercel/eve/pull/6560)). |
| 1.7     | Set `modelContextWindowTokens` for Vertex AI or Bedrock models on AI Gateway, including Claude on Vertex                  | eve resolves the context window from AI Gateway metadata without the override ([#7120](https://github.com/vercel/eve/pull/7120)).                                  |
| 1.8     | Worked around Anthropic rejecting turns whose history ends on an assistant message, such as after an approval             | eve sends a transient `Continue.` user message, so Anthropic no longer rejects the turn ([#4802](https://github.com/vercel/eve/pull/4802)).                        |
| 1.10    | Filtered `ai.prompt.messages`, `ai.request.text`, or `ai.decision.*` out of traces for destinations that declined content | eve redacts these AI SDK span attributes from destinations that declined inputs or outputs ([#7210](https://github.com/vercel/eve/pull/7210)).                     |

On the Postgres world, run `@workflow/world-postgres`'s `bootstrap` before you deploy 1.2 or 1.5, and before 1.8 if the database was created before 5.0. These releases update the bundled Workflow runtime.

## 1.10

### Migration and behavior changes

- eve channel session routes now serve only the session's members: the principals recorded when it was created. Sending a message no longer lets a caller use a session it didn't create. If people answer approvals or share sessions across teammates, or tooling such as `eve eval --url` watches sessions that other channels or schedules start, return `true` for those callers from `eveChannel({ sessionAccess })`. Sessions created before 1.10 stay open to every authenticated caller until they age out. See [Session access](/docs/channels/eve#session-access) ([#7345](https://github.com/vercel/eve/pull/7345)).
- `localDev()` on `eve dev` refuses callers on other machines that reach it through a framework integration's development proxy, and the Vite, Nuxt, TanStack Start, and SvelteKit dev servers stop serving the project's `.eve` directory ([#7343](https://github.com/vercel/eve/pull/7343)).
- `eve dev` drops the no-op `--resume` flag and again resolves its port from `$PORT`, then `2000`. For local durable session recovery, use `eve build`, `eve start`, and `eve remote connect --url <url> --session <id>` ([#7355](https://github.com/vercel/eve/pull/7355)).
- Telegram group mentions, replies, and button presses share one session per chat or forum topic. Existing message-anchored group sessions are not resumed ([#7258](https://github.com/vercel/eve/pull/7258)).

### Fixes

- Turns with `outputSchema` retry up to two times when the model answers in prose without calling `eve__reply`, instead of failing with `OUTPUT_SCHEMA_NOT_FULFILLED` ([#7376](https://github.com/vercel/eve/pull/7376)).
- A provider rejecting an image, such as Anthropic's 3000-pixel limit, no longer ends the session; eve retries with the image replaced by a text note ([#6494](https://github.com/vercel/eve/pull/6494)).
- Claude requests through AI Gateway no longer fail when a local tool call is followed by provider-executed tool results in the same step ([#7412](https://github.com/vercel/eve/pull/7412)).
- Compaction summary calls turn model reasoning off and spend far fewer output tokens ([#7381](https://github.com/vercel/eve/pull/7381)).

### Features

- Warm MCP clients and sandbox connections are pooled across steps and turns, so follow-up steps skip repeated MCP handshakes and sandbox resume lookups on warm workers ([#7072](https://github.com/vercel/eve/pull/7072)).
- Discovered MCP tool schemas are cached, so `eve__search` and MCP tool calls skip re-listing unchanged servers ([#7068](https://github.com/vercel/eve/pull/7068)).
- Sandboxes, connection clients, and OAuth tokens pre-warm as soon as a tool call starts streaming ([#7071](https://github.com/vercel/eve/pull/7071)).
- `JustBashSandbox.environment()` accepts `python: true` and `javascript: true` ([#7289](https://github.com/vercel/eve/pull/7289)).

## 1.9

### Features

- `gh-signed-commit` in `eve/extensions/git` can merge branches with verified commits, with `--merge <ref>` or by publishing a merge you resolved locally ([#7279](https://github.com/vercel/eve/pull/7279)).
- Cold starts no longer load the Vercel CLI credential reader ([#6710](https://github.com/vercel/eve/pull/6710)).

## 1.8

### Migration and behavior changes

- The bundled Workflow runtime moves to 5.9.0. With `@workflow/world-postgres` 5.5.3, run `bootstrap` before deploying if the database was created before 5.0 ([#7256](https://github.com/vercel/eve/pull/7256)).
- `withEve` writes `.vercel/output/config.json` only during `next build`, with only eve's own routes ([#4751](https://github.com/vercel/eve/pull/4751)).
- `COMPUTER_USE_REVALIDATION_KEY` changes, so prepared sandbox templates that include it rebuild with the fixed `computer_use` driver ([#6379](https://github.com/vercel/eve/pull/6379)).

### Fixes

- Anthropic turns whose history ends on an assistant message, for example after answering an approval, are no longer rejected ([#4802](https://github.com/vercel/eve/pull/4802)).
- Tool and schedule schemas accept callable Standard Schema implementations such as ArkType types ([#4800](https://github.com/vercel/eve/pull/4800)).
- `computer_use` scrolling works ([#6379](https://github.com/vercel/eve/pull/6379)), and skill discovery follows symlinks ([#1147](https://github.com/vercel/eve/pull/1147)).
- MCP tool calls name the connection and URL origin when a server response can't be parsed ([#2728](https://github.com/vercel/eve/pull/2728)).

### Features

- `VercelSandbox.environment()` accepts `credentials: { npm: true }` so `prepare` and sessions install private npm packages without the token entering the sandbox ([#7240](https://github.com/vercel/eve/pull/7240)).
- `teamsChannel` `onMessage` hooks can call `ctx.send()`, `ctx.clear()`, `ctx.end()`, and the other session methods, matching Slack ([#7222](https://github.com/vercel/eve/pull/7222)).
- `createEveHandle()` proxies eve requests through a SvelteKit app's own origin outside Vercel ([#5327](https://github.com/vercel/eve/pull/5327)).
- Failed turn and model spans keep eve error codes such as `MODEL_CALL_FAILED` even when details are redacted ([#6643](https://github.com/vercel/eve/pull/6643)).

## 1.7

### Migration and behavior changes

- OpenAI Responses models, `openai/` on AI Gateway included, compact on OpenAI and keep its encrypted record as the history. Set `compaction.model`, or use `textCompaction()`, to keep text summaries ([#6811](https://github.com/vercel/eve/pull/6811)).
- `installCodeTooling()` and the `eve-git` image require GitHub CLI 2.82.1 or newer ([#7159](https://github.com/vercel/eve/pull/7159)).
- `httpBasic()` and `verifyHttpBasic()` reject requests when the configured username or password is unset or empty ([#7018](https://github.com/vercel/eve/pull/7018)).
- A call resumed after a connection sign-in asks for approval when its policy now requires a person ([#7022](https://github.com/vercel/eve/pull/7022)).

### Fixes

- AI Gateway context windows resolve for Vertex AI and Bedrock models, including Claude on Vertex, without `modelContextWindowTokens` ([#7120](https://github.com/vercel/eve/pull/7120)).
- Anthropic provider-executed tool calls stay in place when the same response calls local tools, so signed thinking blocks stay valid ([#7131](https://github.com/vercel/eve/pull/7131)).
- Prompts refused by OpenAI or Azure OpenAI fail only their turn instead of ending the session ([#7119](https://github.com/vercel/eve/pull/7119)).
- MCP discovery follows `tools/list` pagination, so tools after the first page are callable ([#7099](https://github.com/vercel/eve/pull/7099)).
- Parallel `bash` calls on `JustBashSandbox` settle instead of hanging ([#7109](https://github.com/vercel/eve/pull/7109)), and `JustBashSandbox` starts on Vercel without `SandboxTemplateNotProvisionedError` ([#7181](https://github.com/vercel/eve/pull/7181)).
- Parallel tool calls that share one sign-in reuse it instead of opening a second ([#7145](https://github.com/vercel/eve/pull/7145)).

### Features

- `experimental.compaction` in `agent.ts` replaces how eve compacts history ([#6806](https://github.com/vercel/eve/pull/6806)).
- Slack apps handle their own Block Kit modals with `onView` ([#6361](https://github.com/vercel/eve/pull/6361)).
- The Braintrust reporter logs token usage and cost as metrics ([#6860](https://github.com/vercel/eve/pull/6860)).

## 1.6

### Migration and behavior changes

- **Breaking for MCP `experimental.events`.** The per-connection subscription tools are removed. Find events with `eve__search`, then call `eve__subscribe` with `{ source, event, input, ttlMs }`. Subscriptions retire when the session finishes ([#6638](https://github.com/vercel/eve/pull/6638)).
- Local self-modification runs with `HostSandbox`, requires a POSIX host, and renames its subagent from `agent` to `modify` (`self__modify`) ([#6945](https://github.com/vercel/eve/pull/6945)).
- Vercel builds fail when agents in one deployment would run different eve versions. Install a single eve version, for example in the root `package.json` ([#6847](https://github.com/vercel/eve/pull/6847)).
- The default `bash` foreground wait rises from 60 to 120 seconds before a command is promoted to a background task ([#6898](https://github.com/vercel/eve/pull/6898), [#6890](https://github.com/vercel/eve/pull/6890)).

### Fixes

- Cancelled turns no longer record their stopped tools and model calls as exceptions in traces ([#6629](https://github.com/vercel/eve/pull/6629)).
- `eveSvelteKit` includes the eve service in Vercel builds of SvelteKit 3 apps ([#6909](https://github.com/vercel/eve/pull/6909)).
- In 1.6.1, `HostSandbox` template preparation works in `eve dev` for agents with skills ([#6979](https://github.com/vercel/eve/pull/6979)).

### Features

- Session `history` accepts tool exchanges and file parts ([#6891](https://github.com/vercel/eve/pull/6891), [#6907](https://github.com/vercel/eve/pull/6907)), and evals can start from it with `t.session({ history })`.
- `TurnFailedError` and `SessionFailedError` in `eve/client` distinguish recorded failures ([#6902](https://github.com/vercel/eve/pull/6902)).
- `HostSandbox` (`eve/sandbox/host`) runs against a host directory and shell ([#6942](https://github.com/vercel/eve/pull/6942)).
- Dynamic schedules move to `eve/schedules`; `eve/experimental/schedules` imports keep working ([#5348](https://github.com/vercel/eve/pull/5348)).

## 1.5

### Migration and behavior changes

- `routeAuth` honors only `HttpError` instances. Throw `HttpError` or `TooManyRequestsError` from `eve/channels/auth` instead of a custom error with a `response` property ([#6814](https://github.com/vercel/eve/pull/6814)).
- Workflow 5.8.0 creates spec 10 runs. With `@workflow/world-postgres` 5.5.0, run `bootstrap` before deploying; set `WORKFLOW_SPEC_VERSION=8` to keep spec 8 ([#6837](https://github.com/vercel/eve/pull/6837)).
- `@eve/board`'s wake route moves to `POST /eve/v1/board/wake`; `POST /board/wake` is served for one more release ([#6844](https://github.com/vercel/eve/pull/6844)).
- Self-modification subagents without a configured model run on the parent's provider model instead of AI Gateway ([#5990](https://github.com/vercel/eve/pull/5990)).

### Fixes

- AI Gateway cost, generation id, and routing stay on model call events and spans when the trace policy doesn't record content ([#6598](https://github.com/vercel/eve/pull/6598)).

### Features

- `targetAuth` in `evals.config.ts` sends credentials to eval targets ([#6597](https://github.com/vercel/eve/pull/6597)).
- `getStepMetadata()` from `eve/workflow` returns a step's attempt count ([#6599](https://github.com/vercel/eve/pull/6599)).
- Memory slots accept `supersede: "append"` ([#6827](https://github.com/vercel/eve/pull/6827)).

## 1.4

### Migration and behavior changes

- On self-hosted Workflow Worlds, connection event subscriptions an earlier eve started are retired on upgrade, so the agent must watch those events again ([#6754](https://github.com/vercel/eve/pull/6754)).

### Fixes

- Upgrading eve on a self-hosted Workflow World no longer replays legacy sessions against renamed steps, which failed with a replay divergence ([#6754](https://github.com/vercel/eve/pull/6754)).
- Reading a session from an earlier eve no longer fails with `session_version_unsupported` when the first-line check is slow; the route answers a retryable `503` ([#5780](https://github.com/vercel/eve/pull/5780)).
- Linq and Photon webhook redeliveries run one turn, not two ([#6593](https://github.com/vercel/eve/pull/6593)).

### Features

- `offloadContent()` from `eve/tools` writes large tool results to a sandbox file instead of filling the context window ([#6642](https://github.com/vercel/eve/pull/6642)).
- `ctx.end()` in hooks retires a session from any event ([#6783](https://github.com/vercel/eve/pull/6783)).
- `turnPolicy` takes `principal: "retain"` so another person's message can steer a running turn ([#6312](https://github.com/vercel/eve/pull/6312)).
- `sessions.end()` and `sessions.prewarm()` in `eve/server` end or hand off a session by ID ([#6784](https://github.com/vercel/eve/pull/6784)).
- MCP tool calls reuse the connection earlier steps of the turn opened ([#6746](https://github.com/vercel/eve/pull/6746)).

## 1.3

### Fixes

- A message to a pre-1.0 session's address on a local or self-hosted World ends the stranded session and starts a fresh one ([#6653](https://github.com/vercel/eve/pull/6653)).
- `eve build` works for apps that import `eve/extensions/code/sandbox` and mount `@eve/self-improvement` ([#6725](https://github.com/vercel/eve/pull/6725)).

### Features

- `eve/solid` adds `useEveAgent` for Solid 2. With npm, a Solid 1 project adds an `overrides` entry for eve's `solid-js` peer ([#6621](https://github.com/vercel/eve/pull/6621)).
- The MCP client loads only when an agent first connects to an MCP server ([#6709](https://github.com/vercel/eve/pull/6709)).

## 1.2

### Migration and behavior changes

- Workflow 5.7.0 lowers the default `WORKFLOW_ORCHESTRATOR_LINGER_MS` to 5 seconds. With the Postgres world, run `bootstrap` before deploying ([#6657](https://github.com/vercel/eve/pull/6657)).
- `eveVite()` deploys Vite single-page apps without a `vercel.ts`; the client build needs a root `index.html` ([#6620](https://github.com/vercel/eve/pull/6620)).

### Fixes

- Custom skills let the requester approve their own shared skill changes ([#6532](https://github.com/vercel/eve/pull/6532)).
- Workflow 5.7.0 fixes stranded runs after a crashed first delivery ([#6657](https://github.com/vercel/eve/pull/6657)).

### Features

- Traces include an `agent.channel.deliver` span for channel replies and failed deliveries ([#6644](https://github.com/vercel/eve/pull/6644)), and agent call spans record `agent.task.id` ([#6654](https://github.com/vercel/eve/pull/6654)).

## 1.1

### Migration and behavior changes

- eve stops a session's sandbox after 5 idle minutes. Processes in the sandbox end with the stop, including servers your `defineSandbox()` started. Set `idleTimeoutMs` to change the window, or `false` for the old behavior ([#6560](https://github.com/vercel/eve/pull/6560)).
- The local world stores runs in one SQLite database. Sessions in progress before the upgrade can't resume, and `eve start` refuses `WORKFLOW_QUEUE_AUTH=off` ([#6561](https://github.com/vercel/eve/pull/6561)).
- `eve dev --no-ui` prints `[DEV] ready at <url>` instead of `[DEV] server listening at <url>`; update scripts that match the old text ([#6578](https://github.com/vercel/eve/pull/6578)).
- `ChannelEventContext` gains `waitUntil`. Test fixtures that build the context by hand add one, such as `waitUntil: () => {}` ([#6529](https://github.com/vercel/eve/pull/6529)).
- On Vercel, the first stream line is no longer held in a 10 ms flush window; set `WORKFLOW_STREAM_FLUSH_INTERVAL_MS=10` to restore it ([#6583](https://github.com/vercel/eve/pull/6583)).

### Fixes

- `useEveAgent` no longer crashes with React error #185 when many earlier lines arrive at once ([#6538](https://github.com/vercel/eve/pull/6538)).
- A completed sign-in is no longer reported as failed when its resumed call can't run ([#6154](https://github.com/vercel/eve/pull/6154)).
- Vercel sandbox timeouts extend while eve runs commands or transfers files ([#6603](https://github.com/vercel/eve/pull/6603)).

### Features

- `defineModel({ id, auth, create })` from `eve/models` gives a model connection-style `auth` ([#6555](https://github.com/vercel/eve/pull/6555)).
- Channel event handlers pass non-blocking work to `ctx.waitUntil()`, so Slack status updates no longer delay model calls ([#6529](https://github.com/vercel/eve/pull/6529)).

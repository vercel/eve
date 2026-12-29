## Upgrade within 1.x

Read the notes for every release newer than yours. The [eve changelog](https://github.com/vercel/eve/blob/main/packages/eve/CHANGELOG.md) lists every change.

On the Postgres world, run `@workflow/world-postgres`'s `bootstrap` before you deploy 1.2, 1.5, or 1.12, and before 1.8 if the database was created before 5.0.

### Sessions from before 1.28

From 1.28, workspace members and agents on custom public routes use separate session addresses. Standalone agents on `/` or `/eve` keep their existing addresses. For an affected agent, a reply can start a new chat instead of finding the original. The change does not delete the old chat.

To reconnect selected Workflow sessions, verify which agent owned each session from your own trusted records. Set `EVE_LEGACY_SESSION_OWNERS` on the server to a JSON object such as `{"wrun_example":"route:/eve/sales"}`. Use the same mapping across the deployment. Use `route:` followed by the normalized custom public path, or `workspace:` followed by the agent name for a workspace member without a custom path. Never assign an ambiguous or shared conversation.

Only unstamped sessions from stable 1.10 through 1.27 releases qualify. Existing reader and invocation permissions still apply. A current conversation at the new address takes priority. The mapping does not merge conversations, revive expired runs, or migrate channel event subscriptions. Recreate those subscriptions separately. Test a reply and a history read before switching traffic. Remove entries when access is no longer needed.

### 1.22

- **Breaking (experimental):** `experimental.compaction` and the `eve/experimental/compaction` subpath are retired, and `extends: false` is replaced by `HarnessMount` (`Harness | { replace: Harness } | false`) on `defineAgent({ experimental: { harness } })`. Migrate compaction strategies such as `textCompaction()` to `eve/experimental/harness` mounted under `experimental.harness`; see [Harness](/docs/experimental/harness) ([#8027](https://github.com/vercel/eve/pull/8027), [#8056](https://github.com/vercel/eve/pull/8056)).

### 1.21

- Agents with no configured model (including newly scaffolded projects) now default to `google/gemini-helium` with `reasoning: "medium"`; explicit `model` and `reasoning` settings are unchanged ([#8065](https://github.com/vercel/eve/pull/8065)).
- eve removes `undici` from its production dependencies (using `node:http`, `node:https`, and native `fetch` instead); if your own code imported `undici` transitively, add it to your project's dependencies ([#8068](https://github.com/vercel/eve/pull/8068)).
- Bare Slack user and channel IDs outside code blocks, inline code, and links are now converted into Slack mentions when delivering Slack replies ([#7856](https://github.com/vercel/eve/pull/7856)).

### 1.20

- `slackChannel()` now defaults `preserveAuthAttributes` to `["action_token"]` and sets `action_token` on Slack's inbound default auth so it carries forward across same-principal steering and coalesced deliveries; configure `preserveAuthAttributes` on `defineChannel()` or `slackChannel()` to customize which keys carry forward ([#8018](https://github.com/vercel/eve/pull/8018)).

### 1.19

- **Breaking (experimental):** `modelOptions.promptCache.experimentalCacheAwareWaits` moved to `modelOptions.experimentalCacheAwareWaits` so it works on non-Anthropic AI Gateway models too. The nested spelling is no longer accepted—change `{ promptCache: { experimentalCacheAwareWaits: true } }` to `{ experimentalCacheAwareWaits: true }` ([#7984](https://github.com/vercel/eve/pull/7984)).
- `slackChannel()` now answers an @mention from its `message` event when Slack never delivers the matching `app_mention` (deduplicated by channel and `ts`); mention hooks (`onAppMention`, or `onMessage` with `isBotMentioned()` true) can now receive either event ([#7817](https://github.com/vercel/eve/pull/7817)).

### 1.18

No migration steps.

### 1.17

- Dynamic subagent return types now reject `experimental`, `build`, `defaultTools`, `approval`, and `limits.sessionUsage` at compile time to match runtime validation; remove those fields from dynamic subagent resolvers ([#7868](https://github.com/vercel/eve/pull/7868)).
- `eve dev` defers sandbox preparation until first use or prewarming, so sessions that never open a sandbox no longer install `just-bash` at startup ([#7874](https://github.com/vercel/eve/pull/7874)).
- Oversized inline values on `call.settled` and `content.completed` facts are withheld and oversized progress lines are dropped instead of failing commits with `SessionLineTooLargeError` ([#5655](https://github.com/vercel/eve/pull/5655)).

### 1.16

- `slackChannel()` now handles Slack's native Stop button (`agent_session_stopped`). When `onStop` and `onEvent` are omitted, only the person who started the active turn can stop it; author `onStop` to let teammates or custom roles stop a turn ([#7883](https://github.com/vercel/eve/pull/7883)).

### 1.15

No migration steps.

### 1.14

- `tracePolicy` now suppresses AI Gateway transcripts (`providerOptions.gateway.transcripts: false`) and aligns AI SDK telemetry content capture (`recordInputs` and `recordOutputs`) across turns, compaction, `decide()`/`auto()`, local subagents, and remote `eve.audience` baggage, even when OpenTelemetry is disabled ([#7850](https://github.com/vercel/eve/pull/7850)).

### 1.13

- Unversioned local Workflow runs now use package-relative step IDs instead of `rootDir`-relative IDs, so runs persisted under older unversioned IDs won't match after upgrading ([#7723](https://github.com/vercel/eve/pull/7723)).
- `openCodeChannel()` now resolves `{ status: "opened", channelId, sessionId }`, and `ctx.to(slack, target).send()` returns a `SlackDelivery` that adds `channelId` to `Delivery` ([#7264](https://github.com/vercel/eve/pull/7264)).

### 1.12

- On the Postgres world, upgrade `@workflow/world-postgres` to 5.6.3 or later and run `bootstrap` before deploying so migrations `0035` and `0036` apply. Workflow runs now enable speculative decisions by default; during a rolling deploy sharing a Postgres queue with older eve workers, set `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` until every worker runs 1.12 or later ([#7643](https://github.com/vercel/eve/pull/7643)).
- `read_file` and `edit_file` now reject files larger than 20 MiB with an error pointing to working on the file in the sandbox ([#7629](https://github.com/vercel/eve/pull/7629)).
- Compiled `agent-entry.mjs` modules now export `bundleFormatVersion`, `agentEntryData`, and `createAgentEntry(data)` instead of a default `agentEntry`, and `compile-metadata.json` records `bundleFormatVersion`; update custom loaders that import compiled entries directly ([#7570](https://github.com/vercel/eve/pull/7570)).

### 1.11

- When a Workflow session moves to a new deployment, idle resumable tasks (declared subagents, built-in `agent` copies, and `serve` workflow tools) are now retired with `task.ended` (`reason: "deployment-handoff"`), ending the old deployment's idle task runs while preserving unread results and late usage accounting ([#7529](https://github.com/vercel/eve/pull/7529)).
- Recalled memory messages are wrapped in `<recalled_memory slot="…">…</recalled_memory>` tags, and `fileMemory()`'s `save_memory` and `remove_memory` tools now return structured confirmation objects (`{ status, index, text? }`) instead of nothing ([#7530](https://github.com/vercel/eve/pull/7530)).
- Running the `eve` CLI directly under Bun now fails with an explicit error; `withEve` starts the dev server on Node.js when Next.js runs under `bun --bun` ([#7477](https://github.com/vercel/eve/pull/7477)).
- eve now shares the app's installed `@opentelemetry/api` package instead of colliding with a vendored copy, so apps using `@opentelemetry/api` 1.10 (OpenTelemetry JS SDK 3) no longer need workarounds ([#7175](https://github.com/vercel/eve/pull/7175)).

### 1.10

- Return `true` from `eveChannel({ sessionAccess })` for callers that use sessions they didn't create, such as teammates answering approvals or `eve eval --url` watching sessions others start. Session routes now serve only the session's members, so sending a message no longer grants access; see [Session access](/docs/channels/eve#session-access). Older sessions stay open to every authenticated caller until they age out ([#7345](https://github.com/vercel/eve/pull/7345)).
- eve redacts `ai.prompt.messages`, `ai.request.text`, and `ai.decision.*` from trace destinations that declined inputs or outputs, so filters you added for those destinations are no longer needed ([#7210](https://github.com/vercel/eve/pull/7210)).
- Remove `--resume` from `eve dev` commands; `eve dev` now rejects it ([#7355](https://github.com/vercel/eve/pull/7355)).
- `localDev()` refuses callers on other machines that reach `eve dev` through a framework dev proxy ([#7343](https://github.com/vercel/eve/pull/7343)).
- Telegram groups share one session per chat or forum topic, and existing message-anchored group sessions aren't resumed ([#7258](https://github.com/vercel/eve/pull/7258)).

### 1.9

No migration steps.

### 1.8

- Anthropic no longer rejects turns that end on an assistant message, such as after an approval ([#4802](https://github.com/vercel/eve/pull/4802)).
- `withEve` writes `.vercel/output/config.json` only during `next build` ([#4751](https://github.com/vercel/eve/pull/4751)).

### 1.7

- Remove `modelContextWindowTokens` overrides you set for Vertex AI or Bedrock models on AI Gateway: eve reads the context window from Gateway metadata ([#7120](https://github.com/vercel/eve/pull/7120)).
- To keep text summaries on OpenAI Responses models, which now compact on OpenAI, set `compaction.model` or set `experimental.compaction` to `textCompaction()` (in 1.22, `experimental.compaction` moved to `experimental.harness` from `eve/experimental/harness`) ([#6811](https://github.com/vercel/eve/pull/6811)).
- Extension mounts that import an undeclared package subpath now fail with `discover/extension-mount-subpath-unsupported` instead of mounting the package root ([#7111](https://github.com/vercel/eve/pull/7111)).
- `httpBasic()` rejects requests when its username or password is unset ([#7018](https://github.com/vercel/eve/pull/7018)).

### 1.6

- Find MCP `experimental.events` with `eve__search`, then call `eve__subscribe` with `{ source, event, input, ttlMs }`; the per-connection subscription tools are removed ([#6638](https://github.com/vercel/eve/pull/6638)).
- Local self-modification requires a POSIX host, and the self-modification subagent is renamed from `agent` to `modify` (`self__modify`, `self-modification-remote__modify`) ([#6945](https://github.com/vercel/eve/pull/6945)).
- Install one eve version per Vercel deployment: builds fail when its agents would run different versions ([#6847](https://github.com/vercel/eve/pull/6847)).

### 1.5

- Throw `HttpError` from `eve/channels/auth` instead of an error with a `response` property: `routeAuth` honors only `HttpError` ([#6814](https://github.com/vercel/eve/pull/6814)).
- New Workflow runs use spec 10; set `WORKFLOW_SPEC_VERSION=8` to keep spec 8 ([#6837](https://github.com/vercel/eve/pull/6837)).

### 1.4

- On self-hosted Workflow Worlds, upgrading retires connection event subscriptions, so the agent must watch those events again ([#6754](https://github.com/vercel/eve/pull/6754)).

### 1.3

- A message to a pre-1.0 session's address on a local or self-hosted World starts a fresh session ([#6653](https://github.com/vercel/eve/pull/6653)).
- With npm, a Solid 1 project that installs eve adds `"overrides": { "eve": { "solid-js": "$solid-js" } }` to `package.json` ([#6621](https://github.com/vercel/eve/pull/6621)).

### 1.2

- Add a root `index.html`, or `nitro()` from `nitro/vite`, to `eveVite()` apps where no framework or adapter writes `.vercel/output` ([#6620](https://github.com/vercel/eve/pull/6620)).

### 1.1

- eve stops a sandbox after 5 idle minutes, ending its processes. Remove `turn.settled` hooks that stop the sandbox, and set `idleTimeoutMs` on the sandbox environment to change the window, or `false` to keep sandboxes running ([#6560](https://github.com/vercel/eve/pull/6560)).
- The local world moves to SQLite, so sessions in progress before the upgrade can't resume, and `eve start` refuses to start with `WORKFLOW_QUEUE_AUTH=off` ([#6561](https://github.com/vercel/eve/pull/6561)).
- Update scripts that match `server listening at`: `eve dev --no-ui` prints `[DEV] ready at <url>` ([#6578](https://github.com/vercel/eve/pull/6578)).
- Test fixtures that build `ChannelEventContext` by hand add `waitUntil: () => {}` ([#6529](https://github.com/vercel/eve/pull/6529)).

### 1.0.1

- The default `web_search` provider for AI Gateway models is Parallel. To keep Exa, `export default webSearch({ provider: "exa" })` from `agent/tools/web_search.ts` ([#6530](https://github.com/vercel/eve/pull/6530)).

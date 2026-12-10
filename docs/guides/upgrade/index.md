---
title: "Upgrade to 1.0"
description: "Move an eve project from 0.91 or earlier to 1.0, or between 1.x releases: the upgrade order, which guide pages apply to your project, rollout, verification, troubleshooting, and 1.x release notes."
navTitle: "Overview"
---

Already on 1.x? See [Upgrade within 1.x](#upgrade-within-1x).

This guide moves a project from eve 0.91 or earlier to 1.0. On eve 0.84 through 0.91, start with [Upgrade from 0.84 through 0.91](#upgrade-from-084-through-091). From 0.83 or earlier, most of the work is mechanical: renamed APIs, moved imports, and stricter definitions that `eve build` and your typechecker point out. Two areas need more care, because mistakes there compile cleanly:

- **Code that reads session events.** The session stream moves from format v26 to v27, and most event names change. A hook or channel `events` handler keyed on a removed v26 name such as `message.completed` fails to load, and the error names the v27 replacement. A dashboard, stream reader, or string filter that still matches v26 names builds without errors and then matches nothing.
- **Session history your application stores.** Events saved from eve 0.69 through 0.83 are in v26 format. Re-read or convert them before you load them into a v27 client.

This page gives the order of work and links to a page for each part of a project. Read only the pages that apply to you. After the upgrade, the [stability policy](/docs/reference/typescript-api#stability-policy) tells you which APIs are stable and which are experimental.

## Upgrade in this order

1. **Rebuild your extensions.** eve refuses to load extensions built with 0.83 or earlier. Rebuild and republish the extensions you maintain, and upgrade third-party extensions to releases built for 1.0.
2. **Fix the agent build.** Upgrade `eve` in the agent server, then follow [Upgrade agent files](/docs/guides/upgrade/agent-files) until `eve build` and your typecheck pass.
3. **Update event consumers.** Move hooks, channel handlers, instrumentation, and stream readers to [v27 session events](/docs/guides/upgrade/session-events) before you deploy, so they don't silently stop firing.
4. **Deploy the server.** On the Postgres world, first upgrade `@workflow/world-postgres` to 5.1.1 or later and run its `bootstrap` command; see [Workflow worlds](/docs/guides/deployment/workflow-worlds). Keep the old deployments running, because existing sessions finish their current work there; see [Existing sessions](#existing-sessions). If you use remote agents, upgrade callers before the remote agents they call; see [Remote agents](#remote-agents).
5. **Upgrade clients and frontends** once the new server is live. New clients call routes, such as `/end`, that older servers don't serve; see [Upgrade clients and frontends](/docs/guides/upgrade/clients).
6. **Migrate saved history** if your application stores session events; see [Migrate saved history](/docs/guides/upgrade/saved-history).
7. **Check the result** with [Verify the upgrade](#verify-the-upgrade).

## Pick the pages you need

The pages are ordered from the changes that affect most projects to the ones that affect few.

| Page                                                                 | Read it if your project has…                                                                              |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [Upgrade agent files](/docs/guides/upgrade/agent-files)              | Any agent. Covers `agent.ts`, connections, tools, sandboxes, memory, imports, and Workflow tools.         |
| [Upgrade to v27 session events](/docs/guides/upgrade/session-events) | Hooks, channel `events` handlers, instrumentation, stream readers, or approvals, questions, and sign-ins. |
| [Upgrade clients and frontends](/docs/guides/upgrade/clients)        | `eve/client`, `useEveAgent`, `SessionStore`, or HTTP callers.                                             |
| [Upgrade channels](/docs/guides/upgrade/channels)                    | Slack, Teams, MCP, Chat SDK, or custom channels, including proactive `from(address)` sends.               |
| [Upgrade evals and CLI scripts](/docs/guides/upgrade/evals-and-cli)  | Evals, or scripts that call the `eve` CLI.                                                                |
| [Migrate saved history](/docs/guides/upgrade/saved-history)          | Session events saved in your own storage, or your own reducers and stream followers.                      |

## Upgrade from 0.84 through 0.91

eve 0.84 and later already use v27 session events, so skip the session event and saved history pages. Make these changes, then deploy as in [Upgrade in this order](#upgrade-in-this-order):

| Change in 1.0                                                      | What to do                                                                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `agentWithModel` from `eve/tools/agent` is removed                 | [Replace `agentWithModel`](/docs/guides/upgrade/agent-files#replace-agentwithmodel).                                          |
| A dynamic tool can't take the name of a static tool                | [Keep tool names unique](/docs/guides/upgrade/agent-files#keep-tool-names-unique-across-static-and-dynamic-tools).            |
| The code extension adds no `code__worker` subagent                 | [Remove the `worker` option](/docs/guides/upgrade/agent-files#remove-the-code-extensions-worker-option).                      |
| The code extension adds no `code__apply_patch` tool                | [Move to `edit_file`](/docs/guides/upgrade/agent-files#replace-the-code-extensions-apply_patch-tool).                         |
| The code extension adds no `code__grep` tool                       | [Add a `grep` tool](/docs/guides/upgrade/agent-files#add-a-grep-tool-to-code-extension-agents).                               |
| The Postgres world needs `@workflow/world-postgres` 5.1.1 or later | Upgrade it and run its `bootstrap` command before you deploy; see [Workflow worlds](/docs/guides/deployment/workflow-worlds). |

## Existing sessions

Sessions on a deployment that runs eve 0.81.1 or later move to the new deployment on their own. An idle session moves the next time it receives a message, or earlier when a channel prepares it for one. Until then, it stays on the deployment that started it, so keep that deployment running.

Two kinds of session stay on the old deployment:

- A session with a background task that is still working, or whose results the model hasn't read yet, stays until that clears.
- A session on a deployment that runs eve 0.81.0 or earlier never moves. Finish or end those sessions before you upgrade.

On Vercel, callbacks go to the current production deployment, but a workflow tool run or a task keeps running on the deployment that started it. Once production runs 1.0, it refuses two kinds of callback for a run on a deployment with an earlier eve release:

- A reply from a remote agent. The remote agent stops retrying after a few seconds, and the call keeps waiting.
- A sign-in that a `"use step"` function in a workflow tool asked for. The sign-in page answers `404`, and the step keeps waiting.

That covers a call in flight when you deploy, anything a session starts while it stays on the old deployment, and an idle task that a session from eve 0.84 or later keeps when it moves. A task stays affected for as long as it lives, so finishing its current call doesn't help. If your agent calls remote agents or signs in from workflow steps, end its sessions after production runs 1.0, and start new ones. A session that moves to the new deployment with no task from before the upgrade isn't affected. A sign-in that an ordinary tool or connection asked for isn't affected.

For a session from eve 0.81.1 through 0.83, an idle resumable task, such as a subagent that already answered, doesn't keep the session on the old deployment. When the session moves, eve ends the task's run on the old deployment, and the model starts a new task on the new deployment the next time it needs one. The new task doesn't continue the old task's conversation.

When a session moves, eve compacts its earlier conversation. The model continues from a summary, and the stored transcript stays intact. Remembered tool approvals and usage limits start over, so people may be asked to approve a tool again.

On worlds without deployment routing, follow the [stranded-session recovery guidance](/docs/concepts/execution-model-and-durability#stranded-sessions).

## Verify the upgrade

1. Run your typecheck and `eve build`.
2. Create a conversation, send a message, end it, and start another.
3. Restore a saved session state and send to it.
4. Approve a tool call. Then cancel a turn while an approval is pending, and send a message while a sign-in is pending.
5. Run a recorded v27 stream through each event consumer, and check that hooks, dashboards, and UI show the expected output.
6. If your application stores history, test the paths it supports; see [Verify migrated history](/docs/guides/upgrade/saved-history#verify-migrated-history).
7. Call `client.info()` with an operator credential if your tooling uses it.
8. Test proactive Slack messages and durable workflow waits your project defines.

Review [run-data retention](/docs/agent-config#run-data-retention) before you rely on a finished transcript staying readable. Outside development, the default trace policy for private and unknown-audience sessions requests deletion when the session ends; whether data is deleted depends on the backend.

## Troubleshooting

| What you see                                                                    | What to do                                                                                                                          |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Extension "<name>" uses an old epoch-based distribution manifest`              | Rebuild the extension with the new release, or install a compatible extension release.                                              |
| `Export defineAgent({...}) from "<path>".`                                      | [Export `defineAgent`](/docs/guides/upgrade/agent-files#export-defineagent-from-every-agentts) from that file.                      |
| `Rename "compaction.thresholdPercent" to "compaction.threshold"`                | [Rename the field](/docs/guides/upgrade/agent-files#rename-compactionthresholdpercent) and keep its value.                          |
| ``Import from `eve/workflow` (or `eve/workflow/api`) instead of "workflow"``    | [Update Workflow imports](/docs/guides/upgrade/agent-files#workflow-imports).                                                       |
| Sandbox commands fail with `pnpm: command not found` or a refused `pip install` | [Install them in `prepare`](/docs/guides/upgrade/agent-files#choose-one-sandbox-layout-and-install-your-tools).                     |
| `handles "<event>" was removed in session stream version 27`                    | Use the v27 event the error names; see [Event mapping](/docs/guides/upgrade/session-events#event-mapping).                          |
| Hooks, dashboards, or UI show nothing after the upgrade, with no errors         | A consumer still matches v26 event names; see [Find every consumer](/docs/guides/upgrade/session-events#find-every-consumer).       |
| `end()` or `POST /eve/v1/session/:sessionId/end` fails against an older server  | Deploy the upgraded server before the upgraded client.                                                                              |
| `400` naming unknown fields from the eve channel                                | Remove or correct the fields, or upgrade the server; see [Check request shapes](/docs/guides/upgrade/clients#check-request-shapes). |
| `InvalidSessionHistoryError`                                                    | Map `history` entries to `{ id, role, text }`.                                                                                      |
| `403` with code `info_forbidden`                                                | Call `client.info()` with an [operator credential](/docs/guides/upgrade/clients#read-agent-info-with-an-operator-credential).       |
| `REMOTE_AGENT_PROTOCOL_MISMATCH`                                                | Upgrade both deployments; see [Remote agents](#remote-agents).                                                                      |

## Remote agents

Remote agent calls use protocol 3. While you upgrade deployments one at a time, callers and remote agents can run different protocol versions:

- A protocol-3 caller relays approvals, questions, and sign-ins from a protocol-2 remote agent.
- A protocol-3 remote agent can't relay them to a protocol-2 caller. Upgrade callers before the remote agents they call, or upgrade both together.
- Callers and remote agents on different protocols can still exchange results.
- Calls to or from eve 0.66 through 0.68 fail at the start with `REMOTE_AGENT_PROTOCOL_MISMATCH`. Upgrade both deployments.

See [Upgrading callers and remote agents](/docs/guides/remote-agents#upgrading-callers-and-remote-agents).

If the caller is protected by Vercel Deployment Protection and the remote agent is in another project, its callbacks need two settings. On the caller, configure Trusted Sources to admit the remote's project and environment. On the remote deployment, list the caller's origins in `EVE_CALLBACK_TRUSTED_ORIGINS`. Callback URLs don't carry the caller's deployment protection bypass secret. See [How remote dispatch and callbacks work](/docs/guides/remote-agents#how-remote-dispatch-and-callbacks-work).

## Upgrade within 1.x

Read the notes for every release newer than yours. The [eve changelog](https://github.com/vercel/eve/blob/main/packages/eve/CHANGELOG.md) lists every change.

On the Postgres world, run `@workflow/world-postgres`'s `bootstrap` before you deploy 1.2 or 1.5, and before 1.8 if the database was created before 5.0.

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
- To keep text summaries on OpenAI Responses models, which now compact on OpenAI, set `compaction.model` or set `experimental.compaction` to `textCompaction()` ([#6811](https://github.com/vercel/eve/pull/6811)).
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

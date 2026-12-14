---
title: "Data Storage, Retention, and Residency"
description: "Where an eve agent stores and sends data, how long each store keeps it, what deletion covers today, and what to review for a single-region deployment."
---

An eve agent's data lives in several places: the Workflow world that runs its sessions, its trace destinations, the model path, the sandbox, memory providers, and the channels and services it talks to. Each one keeps data on its own terms. This page maps those stores, describes what eve deletes today, and lists the settings to review when a deployment must keep its data in one region.

This page describes eve's behavior. Whether a configuration meets a legal, regulatory, or contractual requirement is for you and your providers to decide. eve's docs don't say where Vercel-managed services store data or how long each Workflow world keeps it by default; see the [Vercel documentation](https://vercel.com/docs) and [Workflow data retention](https://workflow-sdk.dev/docs/observability/retention). See [Data flow at a glance](/docs/concepts/security-model#data-flow-at-a-glance) for how data moves between these parts.

## Where data lives

| Store or processor                                                                                  | What it holds                                                                                                                                                                   | How long                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workflow world](/docs/guides/deployment/workflow-worlds)                                           | Each session's event log, step results, pending input, and streams. Vercel Workflow on Vercel, SQLite under `.eve/.workflow-data` for `eve start`, process memory for `eve dev` | The World's default period, or shorter under [run-data retention](#run-data-retention). The Postgres world keeps finished runs until you delete them                                                                                        |
| [Local traces](/docs/observability/otel#local-traces)                                               | Spans recorded by `eve dev` under `.eve/traces/`. A custom destination also receives `eve dev` spans, which `local.ts` and `EVE_TRACES=off` don't stop                          | Pruned by age (7 days), size (512 MB), and a keep-newest floor (20 traces); see [`eve traces` retention](/docs/reference/cli#retention)                                                                                                     |
| [Vercel Agent Runs](/docs/observability/agent-runs)                                                 | Traces of sessions, turns, and tool calls, by default from preview and production deployments                                                                                   | 30-day retention on all plans during beta                                                                                                                                                                                                   |
| [OpenTelemetry destinations](/docs/observability/otel#add-an-opentelemetry-destination)             | The spans and attributes each destination's policy lets through                                                                                                                 | The destination's own retention                                                                                                                                                                                                             |
| Runtime logs                                                                                        | eve's log records and whatever your code writes to stdout and stderr                                                                                                            | Your host's log retention                                                                                                                                                                                                                   |
| Model provider, [through AI Gateway or direct](/docs/agent-config#set-the-model)                    | Model requests and responses. For OpenAI and Anthropic models, a SHA-256 fingerprint of the caller, unless `auth.current` is `null`                                             | AI Gateway's and the provider's terms and controls                                                                                                                                                                                          |
| [Sandbox](/docs/sandbox)                                                                            | Workspace files, and copies of [inbound attachments](/docs/sandbox#inbound-attachments) under `.eve/attachments/`                                                               | Until the session ends, when eve asks the provider to delete it. `HostSandbox` never deletes its working directory, MCP [tool-session](/docs/channels/mcp#tool-sessions) sandboxes outlive sessions, and Drive contents outlive the sandbox |
| [Memory provider](/docs/memory)                                                                     | What the provider recalls and captures for each memory scope                                                                                                                    | Until the provider deletes it                                                                                                                                                                                                               |
| [Dynamic schedules](/docs/dynamic-schedules)                                                        | Each schedule's payload and creator reference, in Vercel Schedules (delivered through Vercel Queues) on Vercel, or your own provider                                            | Until the schedule is deleted                                                                                                                                                                                                               |
| [Custom skills](/docs/experimental/custom-skills) (experimental)                                    | Saved skills with every version, in Vercel Blob or the store you pass                                                                                                           | Until removed. Removal overwrites versions with empty documents; a store's object history keeps old content                                                                                                                                 |
| [Channel platforms](/docs/channels)                                                                 | Messages and files the agent receives and posts, such as a Slack thread                                                                                                         | The platform's retention                                                                                                                                                                                                                    |
| [Tools](/docs/tools), [connections](/docs/connections), [remote agents](/docs/guides/remote-agents) | Whatever the agent sends to each external service, MCP server, or remote deployment                                                                                             | Each service's retention                                                                                                                                                                                                                    |

## What deletion covers today

### Run-data retention

Under the default trace policy, private and unknown-audience sessions outside development request deletion (`retention: 0`) when each run ends; see [Run data retention](/docs/agent-config#run-data-retention). At `0`, a supporting World deletes inputs, outputs, errors, event payloads, and stream contents, and these remain:

- **Run, step, and event records**, for the World's default period. They include IDs, timestamps, statuses, step names, and attributes, which can contain content such as eve's session title.
- **Session timeout and [workflow tool](/docs/tools/workflows) runs**, which always keep the World's default retention.

Workflow deletion doesn't touch traces or data held outside the World. At `0`, payloads still stay until the session ends, 30 idle days by default. Lower `limits.sessionTimeoutMs` to shorten that.

### Session end

A session ends when it stays idle past `limits.sessionTimeoutMs`, or when a client or your code ends it, such as with `sessions.end()` or `ctx.end()`. See [Sessions, runs, and streaming](/docs/concepts/sessions-runs-and-streaming#identity-by-surface). At session end:

- **Workflow data** follows the session's run-data retention, described above.
- **The sandbox** is deleted: eve calls the provider's `onSessionEnd()`. See [Sandbox lifecycle](/docs/sandbox#lifecycle) for exceptions.
- **Memory** stays in the provider's store.
- **Traces** stay at each destination for its retention.

[`clear()`](/docs/concepts/default-harness) isn't a deletion path. It drops model-message history from the session's context and records a `clear` context change on the stream, and it doesn't delete data from a memory provider's store.

### What eve can't delete

eve has no deletion API for these:

- **A session or one person's sessions.** No call deletes a session's stored data on demand, or every session that belongs to one person.
- **Memory.** Deletion depends on the provider. File memory removes entries only through the model's `<slot>__remove_memory` tool, such as `file__remove_memory`; to erase a whole document, delete it in the backend store. Other providers enforce their own [retention policies](/docs/memory/custom-provider#requirements).
- **Exported traces, channel messages, and provider data.** Delete these with each destination, platform, or provider.

## Review a single-region deployment

Review each item for a deployment whose data must stay in one region, such as the EU. On Vercel, also confirm with Vercel where Vercel Workflow, Agent Runs, and AI Gateway store data.

1. **Set the function region.** On Vercel, the agent's functions process every turn and run in `iad1` unless you choose another [function region](https://vercel.com/docs/functions/configuring-functions/region). Set it before you run `eve add memory/file`, which creates its Blob store in that region. Enterprise `functionFailoverRegions` can move execution to other regions.
2. **Choose where the Workflow world stores data.** On a self-hosted deployment, run the local world on persistent storage in your region, or point the [Postgres world](/docs/guides/deployment/workflow-worlds#use-the-postgres-world) at a database in your region. Protect that database and its backups. On Vercel, sessions use Vercel Workflow. `experimental.workflow.world` is set on the root agent only.
3. **Turn off Agent Runs export.** Default-export `disableInstrumentation()` from `agent/instrumentation/agent-runs.ts`:

   ```ts title="agent/instrumentation/agent-runs.ts"
   import { disableInstrumentation } from "eve/instrumentation";

   export default disableInstrumentation();
   ```

   To keep Agent Runs with less content instead, use [`exportPolicy`](/docs/observability/agent-runs#filter-agent-runs-exports).

4. **Export traces to an endpoint in your region.** Add an [`otelIntegration()`](/docs/observability/otel#add-an-opentelemetry-destination) with an OTLP exporter whose URL is in your region. Use `otel({ tracePolicy })` to limit content for every destination, and `exportPolicy` to [filter one destination](/docs/observability/otel#filter-a-destination). Unless you set retention explicitly, a trace policy that drops a trace or excludes inputs or outputs also sets run-data retention to `0` and sends `providerOptions.gateway.transcripts: false` on AI Gateway model calls (turns, compaction, and `decide()` / `auto()`), including when OpenTelemetry is disabled under the default audience policy.
5. **Call model providers directly.** A string model ID routes through the AI Gateway. Pass a model instance instead. eve's `openai()` and `anthropic()` helpers take only a model ID, so use an AI SDK provider package to choose a regional endpoint in code. A [local model](/docs/agent-config#use-a-local-model) through an OpenAI-compatible server also works. Check every model the agent uses: the root agent, each [subagent](/docs/subagents), a [dynamic model](/docs/agent-config#choose-the-model-dynamically), every [`auto()` option and `fallback`](/docs/guides/decide#route-to-provider-models-and-set-reasoning), a [`compaction.model`](/docs/agent-config#compaction), and every [`agent({ models })`](/docs/concepts/built-in-tools#agent) option. A local [dynamic subagent](/docs/guides/dynamic-capabilities#dynamic-subagents) takes only a string model ID, which routes through AI Gateway. Don't use `models: "*"`, which lets the model pick any AI Gateway model for a delegated task.
6. **Set every decision model.** The decision model of [`auto()`](/docs/guides/decide#choose-from-gateway-models) model selection, of any [`auto()` approval policy](/docs/human-in-the-loop#let-a-decision-model-review-calls), and of any [`decide()`](/docs/guides/decide) call defaults to `typesafe-ai/jev` through AI Gateway, unless you configure a global AI SDK default provider. This holds even when every turn model is a direct instance. These calls see the conversation or tool inputs. Pass a [provider's decision model](/docs/guides/decide#use-a-provider-directly) instead.
7. **Run the sandbox in your region.** Pass `region` to [`VercelSandbox.environment()`](/docs/sandbox/vercel), and create any [Drive](/docs/sandbox/vercel#mount-a-drive) in the same region. Or run [Docker](/docs/sandbox/docker) or a [custom provider](/docs/sandbox/custom-providers) on your own infrastructure.
8. **Check where memory is stored.** If the project moves to another primary region after `eve add memory/file`, setup keeps the existing store and warns. For other storage, pass a [custom backend](/docs/memory/file#custom-backend). Third-party memory providers store data in their own services.
9. **Review every external service.** Channel platforms, tools, connections, MCP servers, remote agents, and eval reporters each receive the data the agent sends them. On Vercel, [dynamic schedules](/docs/dynamic-schedules) live in Vercel Schedules and [custom skills](/docs/experimental/custom-skills) in Vercel Blob; to keep them elsewhere, use your own [schedule provider](/docs/dynamic-schedules#create-a-provider-for-your-use-case) and pass custom skills a `storage` backend.

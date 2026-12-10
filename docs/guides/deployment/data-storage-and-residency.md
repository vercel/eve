---
title: "Data Storage, Retention, and Residency"
description: "Where an eve agent stores and sends data, how long each store keeps it, what deletion covers today, and how to keep a deployment's data in one region."
---

An eve agent's data lives in several places: the Workflow world that runs its sessions, its trace destinations, the model path, the sandbox, memory providers, and the channels and services it talks to. Each one keeps data on its own terms. This page maps those stores, describes what eve deletes today, and lists the settings to review when a deployment must keep its data in one region.

This page describes eve's behavior. Whether a configuration meets a legal, regulatory, or contractual requirement is for you and your providers to decide. See [Data flow at a glance](/docs/concepts/security-model#data-flow-at-a-glance) for how data moves between these parts.

## Where data lives

| Store or processor                                                                                  | What it holds                                                                                                                                                                                                                  | How long                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Workflow world](/docs/guides/deployment/workflow-worlds)                                           | Each session's event log, step results, pending input, and streams, plus run, step, and event records                                                                                                                          | The World's default period, or shorter payload retention under [run-data retention](#run-data-retention). The Postgres world keeps finished runs until you delete them         |
| [Local traces](/docs/observability/otel#local-traces)                                               | Spans recorded by `eve dev` under `.eve/traces/`, on your machine                                                                                                                                                              | Pruned by age (7 days), size (512 MB), and a keep-newest floor (20 traces); see [`eve traces` retention](/docs/reference/cli#retention)                                        |
| [Vercel Agent Runs](/docs/observability/agent-runs)                                                 | Traces of sessions, turns, and tool calls, as narrowed by `otel({ tracePolicy })` and the destination's `exportPolicy`                                                                                                         | 30-day retention on all plans during beta                                                                                                                                      |
| [OpenTelemetry destinations](/docs/observability/otel#add-an-opentelemetry-destination)             | The spans and attributes each destination's policy lets through                                                                                                                                                                | The destination's own retention                                                                                                                                                |
| [AI Gateway](/docs/agent-config#set-the-model)                                                      | Model requests and responses for string model IDs, which AI Gateway forwards to an upstream provider. On OpenAI and Anthropic models, eve also sends a SHA-256 fingerprint of the turn's caller, which AI Gateway forwards too | AI Gateway's and the upstream provider's terms and controls                                                                                                                    |
| [Direct model provider](/docs/agent-config#set-the-model)                                           | Model requests and responses. On OpenAI and Anthropic models, eve also sends a SHA-256 fingerprint of the turn's caller                                                                                                        | The provider's terms and controls                                                                                                                                              |
| [Sandbox](/docs/sandbox)                                                                            | Workspace files, and copies of [inbound attachments](/docs/sandbox#inbound-attachments) under `.eve/attachments/`                                                                                                              | Across turns and deployments while the provider has it; deleted when the session ends. [Vercel Sandbox Drive](/docs/sandbox/vercel#mount-a-drive) contents outlive the sandbox |
| [Memory provider](/docs/memory)                                                                     | What the provider recalls and captures for each memory scope                                                                                                                                                                   | Until the provider deletes it. eve doesn't expire provider content                                                                                                             |
| [Dynamic schedules](/docs/dynamic-schedules)                                                        | Each schedule's payload, such as a task prompt, and its creator reference. On Vercel, `vercelScheduleProvider()` stores them in Vercel Schedules and delivers through Vercel Queues                                            | Until the schedule is deleted. Self-hosted apps store them with their own provider                                                                                             |
| [Custom skills](/docs/experimental/custom-skills) (experimental)                                    | Skills that people save, with every version, in Vercel Blob or the store you pass                                                                                                                                              | Until removed. Removal overwrites versions with empty documents; a store that keeps object history still holds them                                                            |
| [Channel platforms](/docs/channels)                                                                 | Messages and files the agent receives and posts, such as a Slack thread                                                                                                                                                        | The platform's retention                                                                                                                                                       |
| [Tools](/docs/tools), [connections](/docs/connections), [remote agents](/docs/guides/remote-agents) | Whatever the agent sends to each external service, MCP server, or remote deployment                                                                                                                                            | Each service's retention                                                                                                                                                       |

Some defaults depend on the host:

- **Workflow world:** Vercel Workflow on Vercel, the local world's SQLite database under `.eve/.workflow-data` for `eve start`, and process memory for `eve dev`. A self-hosted deployment can select the [Postgres world](/docs/guides/deployment/workflow-worlds#use-the-postgres-world), which stores inputs, outputs, and stream contents without encryption.
- **Agent Runs:** preview and production deployments export to Agent Runs by default. See [Configure Agent Runs](/docs/observability/agent-runs#configure-agent-runs).
- **Model access:** a string model ID routes through the AI Gateway, which groups generations by conversation in its logs and decides whether to sample its own spans; a model instance calls its provider directly. See [Set the model](/docs/agent-config#set-the-model).
- **Sandbox:** Vercel Sandbox on Vercel, and Docker on a self-hosted build that can reach Docker. See [Providers](/docs/sandbox#providers).
- **File memory:** [`fileMemory()`](/docs/memory/file#storage-backends) stores to a private Vercel Blob store on Vercel, to process memory in `eve dev`, and to the backend you pass elsewhere.

## What deletion covers today

### Run-data retention

[Run-data retention](/docs/agent-config#run-data-retention) decides whether eve asks the Workflow world to delete a session's run payloads when each run ends. Without `experimental.workflow.retention`, eve derives it from the session's [trace policy](/docs/observability/otel#configure-opentelemetry): under the default policy, private and unknown-audience sessions outside development request deletion (`0`), and public and development sessions keep the World's default.

At `0`, a World that supports retention deletes these when the run reaches a terminal state:

- Run and step inputs, outputs, and errors
- Event payloads
- Stream contents

The data stays readable while the session is active. After deletion, reading the ended session's history returns an empty stream or `410 session_expired`, depending on the World.

At `0`, these remain:

- **Run, step, and event records**, for the World's default period. They include IDs, timestamps, statuses, step names, and attributes, which can contain content such as eve's session title.
- **Session timeout and [workflow tool](/docs/tools/workflows) runs**, which always keep the World's default retention.
- **Traces**: local traces, Agent Runs, and every other exported telemetry. Workflow deletion doesn't delete exported traces, and destination `exportPolicy` filters don't change Workflow retention.
- **Data held outside the World**, by tools, channels, memory providers, and model providers.

The World enforces deletion. A World older than spec version 4 rejects `0`, and a spec version 4 World without retention support keeps the data. Confirm support with your World provider.

### Session end

A session ends when it stays idle past `limits.sessionTimeoutMs` (30 idle days by default), or when a client or your code ends it, such as with `sessions.end()` or `ctx.end()`. See [Sessions, runs, and streaming](/docs/concepts/sessions-runs-and-streaming#identity-by-surface). At session end:

- **Workflow data** follows the session's run-data retention, described above.
- **The sandbox** is deleted: eve calls the provider's `onSessionEnd()`. A subagent step still running at that moment can reopen the sandbox after cleanup, and eve doesn't remove a sandbox created that late. A sandbox left behind by an earlier provider, after you change providers, isn't deleted either. See [Sandbox lifecycle](/docs/sandbox#lifecycle).
- **Memory** stays in the provider's store.
- **Traces** stay at each destination for its retention.

[`clear()`](/docs/concepts/default-harness) isn't a deletion path. It drops model-message history from the session's context and records a `clear` context change on the stream, and it doesn't delete data from a memory provider's store.

### No deletion path today

These have no eve deletion API yet:

- **A session or a person's sessions.** There's no call that deletes a session's stored data on demand or every session that belongs to one principal. Tracked in [#7189](https://github.com/vercel/eve/issues/7189).
- **Run metadata, timeout and workflow-tool runs, and Agent Runs traces.** Run, step, and event records outlive `retention: 0`, session timeout and workflow-tool runs keep the World's default, and Agent Runs traces stay for their retention period. Per-user deletion of these is tracked in [#6992](https://github.com/vercel/eve/issues/6992).
- **Run records themselves.** Supported hard erasure of run records, including stream writes that arrive after a run record is removed, is tracked in [#6815](https://github.com/vercel/eve/issues/6815).
- **Postgres world records.** The Postgres world keeps the records of finished runs until you delete them; see [Manage run data](/docs/guides/deployment/self-hosted-operations#manage-run-data).
- **Memory.** Deletion depends on the provider. File memory removes entries through the model's `remove_memory` tool; to erase a whole document, delete it in the backend store. Other providers enforce their own [retention policies](/docs/memory/custom-provider#requirements).
- **Exported traces, channel messages, and provider data.** Delete these with each destination, platform, or provider.

## Keep a deployment in one region

Review each item for a deployment whose data must stay in one region, such as the EU. Every store on this page has its own region, so check all of them.

1. **Choose where the Workflow world stores data.** On a self-hosted deployment, run the local world on persistent storage in your region, or point the [Postgres world](/docs/guides/deployment/workflow-worlds#use-the-postgres-world) at a database in your region. Protect that database and its backups. On Vercel, sessions use Vercel Workflow, which Vercel manages; eve's docs don't state where it stores data. `experimental.workflow.world` is experimental and set on the root agent only.
2. **Turn off Agent Runs export.** Default-export `disableInstrumentation()` from `agent/instrumentation/agent-runs.ts`:

   ```ts title="agent/instrumentation/agent-runs.ts"
   import { disableInstrumentation } from "eve/instrumentation";

   export default disableInstrumentation();
   ```

   To keep Agent Runs with less content instead, use [`exportPolicy`](/docs/observability/agent-runs#filter-agent-runs-exports).

3. **Export traces to an endpoint in your region.** Add an [`otelIntegration()`](/docs/observability/otel#add-an-opentelemetry-destination) with an OTLP exporter whose URL is in your region. Use `otel({ tracePolicy })` to limit content for every destination, and `exportPolicy` to [filter one destination](/docs/observability/otel#filter-a-destination). Unless you set retention explicitly, a trace policy that excludes inputs or outputs also sets run-data retention to `0`.
4. **Call model providers directly.** A string model ID routes through the AI Gateway. Pass a model instance from eve's `openai()` or `anthropic()` helpers or an AI SDK provider package instead, and configure the provider's endpoint according to that provider. A [local model](/docs/agent-config#use-a-local-model) through an OpenAI-compatible server also works. Check every model the agent uses: the root agent, each [subagent](/docs/subagents), a [dynamic model](/docs/agent-config#choose-the-model-dynamically), a [`compaction.model`](/docs/agent-config#compaction), and every [`agent({ models })`](/docs/concepts/built-in-tools#agent) option. Don't use `models: "*"`, which lets the model pick any AI Gateway model for a delegated task.
5. **Set every decision model.** The decision model of [`auto()`](/docs/guides/decide#choose-from-gateway-models) model selection, of any [`auto()` approval policy](/docs/human-in-the-loop#let-a-decision-model-review-calls), and of any [`decide()`](/docs/guides/decide) call defaults to `typesafe-ai/jev` through AI Gateway, even when every turn model is a direct instance. These calls see the conversation or tool inputs. Pass a [provider's decision model](/docs/guides/decide#use-a-provider-directly) instead.
6. **Run the sandbox in your region.** Pass `region` to [`VercelSandbox.environment()`](/docs/sandbox/vercel), and create any [Drive](/docs/sandbox/vercel#mount-a-drive) in the same region. Or run [Docker](/docs/sandbox/docker) or a [custom provider](/docs/sandbox/custom-providers) on your own infrastructure. Restrict sandbox egress with a [network policy](/docs/sandbox/vercel#network-policy).
7. **Check where memory is stored.** `eve add memory/file` creates the Blob store in the project's first configured function region, or `iad1`. If the project later moves to another primary region, setup keeps the existing store and warns. For other storage, pass a [custom backend](/docs/memory/file#custom-backend). Third-party memory providers store data in their own services.
8. **Review every external service.** Channel platforms, tools, connections, MCP servers, remote agents, and eval reporters each receive the data the agent sends them. On Vercel, [dynamic schedules](/docs/dynamic-schedules) live in Vercel Schedules and [custom skills](/docs/experimental/custom-skills) in Vercel Blob; to keep them elsewhere, use your own [schedule provider](/docs/dynamic-schedules#create-a-provider-for-your-use-case) and pass custom skills a `storage` backend.
9. **Set run-data retention.** Set `experimental.workflow.retention: 0` if you don't need ended transcripts, or `"default"` to keep them readable. See [Run-data retention](#run-data-retention) for what each keeps.
10. **Check development traces.** `eve dev` writes local traces to `.eve/traces/` on your machine. Turn them off with `disableInstrumentation()` in `agent/instrumentation/local.ts` or `EVE_TRACES=off`. With a custom destination under `agent/instrumentation/`, `eve dev` also exports traces to it, and neither switch stops that export.

## What eve's docs don't cover

eve's docs don't state where Vercel Workflow, Agent Runs, AI Gateway, Vercel Schedules, or Vercel Queues store data, which region the custom-skills Blob store uses, how long Vercel Schedules keeps a completed schedule, or how long each Workflow world keeps data by default. See the [Vercel documentation](https://vercel.com/docs), [Workflow data retention](https://workflow-sdk.dev/docs/observability/retention), and each provider's documentation and terms.

## Workflow world

The Workflow world is the backend that stores and runs sessions, so they survive restarts and redeploys. Omit
`experimental.workflow.world` to use Vercel Workflow on Vercel and the SDK's
local world in `eve start`; local `eve dev` runs sessions in memory. Self-hosted deployments can
select a world package in the root `agent.ts`:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    workflow: {
      world: "@workflow/world-postgres",
    },
  },
});
```

Install the package in your app; it must export a default factory or a
`createWorld()` function. Install a version built against the same
`@workflow/*` major version as your eve release, currently `5.x`:

```bash
pnpm add @workflow/world-postgres
```

eve fails at startup, naming the version to install, when the world targets a
different major version.

Put credentials, such as the Postgres connection string, and host-specific
options in the environment variables the world package reads, not in
`agent.ts`. If the package must stay external in hosted output, list it in
`build.externalDependencies`. See [Workflow worlds](/docs/guides/deployment/workflow-worlds)
to choose a world and set up the Postgres world's database.

## Workflow VM engine

By default, eve runs durable workflows on Workflow's Node.js VM (`"node"`). Set
`experimental.workflow.vm: "quickjs"` in the root `agent.ts` to opt into the
experimental QuickJS WebAssembly engine:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    workflow: {
      vm: "quickjs",
    },
  },
});
```

This option is root-agent only; subagents inherit the root agent's choice.
Enabling `"quickjs"` bundles the QuickJS engine assets and prebuilt baseline
heap into the workflow route during `eve build`. Default `"node"` builds omit
those assets.

The `WORKFLOW_VM` environment variable (`"node"` or `"quickjs"`) overrides
`experimental.workflow.vm`. Set `WORKFLOW_VM=quickjs` at both build time and
runtime to opt in without editing `agent.ts`, or set `WORKFLOW_VM=node` at
runtime to roll a QuickJS build back to Node without rebuilding. This option is
experimental and may change or disappear in any release.

## Workflow checkpoint batching

eve saves a Workflow step after every model call and its inline tool calls. `experimental.workflow.modelCallsPerStep` lets one step run several
sequential model calls:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    workflow: {
      modelCallsPerStep: 4,
    },
  },
});
```

The value is a positive-integer maximum. Omit it for `1`. It applies
separately to each root agent or declared subagent. A higher value can reduce
save overhead in sequential tool loops, but more work runs again after a crash.
If the step is interrupted, its earlier model calls and inline tool calls can
run again, repeating provider costs, events, and side effects. Use stable
idempotency keys for non-idempotent tools.

A batch ends before eve waits for input, authorization, or other blocking work.
It can end below the maximum when the turn completes, steering arrives, or the step has already run for 75 seconds, so slow calls do not push one step past the function duration limit. Before assistant output begins, steering can interrupt pending model
generation; running tools finish before the batch yields. This option is
experimental and may change or disappear in any release. See [Execution model
and durability](/docs/concepts/execution-model-and-durability#resuming-after-a-crash)
for the retry behavior.

## Run data retention

Run-data retention is how long the Workflow World keeps a session's run data.
Omit `experimental.workflow.retention` to derive it from the session's resolved
[OpenTelemetry trace policy](/docs/observability/otel#configure-opentelemetry) when
the session starts:

- When the policy allows both inputs and outputs, eve uses the World's default
  retention period.
- When the policy drops the trace or excludes either content direction, eve
  requests deletion when the run ends (Workflow's `experimental_retention: 0`).
  Workflow can't delete inputs and outputs separately.

Without a custom policy, public conversations and development sessions use the
World's default. Private and unknown-audience sessions outside development
request `0`, even with no OpenTelemetry destination installed. Destination
export filters and lifecycle-provider policies don't change the decision.

Set `experimental.workflow.retention` to `0` to always request deletion, or to
`"default"` to always keep run data for the World's default period. This
override is experimental and has no compatibility promise:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    workflow: {
      retention: 0,
    },
  },
});
```

The resolved value applies to every run of the session, including runs after a
redeploy, session timeout runs, and [workflow tool](/docs/tools/workflows) runs.

Retention applies per agent. A [subagent](/docs/subagents) with its own session uses
its own explicit value or derives retention from its resolved trace decision,
including any inherited content ceiling. `experimental.workflow.world` is root-only.

At `0`, supporting Worlds delete run and step inputs, outputs, and errors;
event payloads; and stream contents when the run reaches a terminal state. The
data remains available while the session is active. Run, step, and event records
remain for the World's default period. These records include IDs, timestamps,
statuses, step names, and attributes, which can contain content such as eve's
session title. Local traces, exported telemetry, and data stored by tools, channels, or
model providers are not deleted.

The Workflow World enforces deletion. A World older than spec version 4 rejects
`0`, and a spec version 4 World without retention support keeps the data.
Confirm support with your World provider. See
[Workflow data retention](https://workflow-sdk.dev/docs/observability/retention).
The Postgres world's default period is set by its
[retention settings](/docs/guides/deployment/self-hosted-operations#expire-postgres-run-data).

> ⚠️ **At `0`, ended session transcripts become unreadable.** Deletion races reads of finished runs, including a [stranded session](/docs/concepts/execution-model-and-durability#what-a-replacement-session-receives) that eve ends before starting its replacement. Depending on the World, reading deleted session history returns an empty stream or fails with `410` (`code: "session_expired"` over HTTP). Persist anything you need to keep from inside a tool, or set `retention: "default"` before those sessions start to keep transcripts readable independently of tracing.

## Eager tool execution

By default, eve waits for the model stream to finish before starting inline tool calls. Set `experimental.eagerToolExecution: true` to start auto-approved inline tool calls as each `tool-call` part arrives in the stream, overlapping earlier calls with remaining model output:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    eagerToolExecution: true,
  },
});
```

Tools that require human approval, are denied by policy, declare `endsTurn`, or run as workflow tools continue waiting for stream completion. Inline tools that can promote to background tasks (such as `bash`) also run eagerly; if one promotes, it hands off after stream completion or is cancelled if the stream fails or ends early. This option is experimental and may change or disappear in any release.

Because eager calls start before the provider sends a finish reason, auto-approved inline tools emitted before a response ends early (`length`, `content-filter`, or a mid-stream error) may already have run. On a mid-stream failure before any eager call starts, eve retries normally. Once an eager call has started, eve settles in-flight calls (cancelling any tasks they promoted), appends an interrupted-attempt note listing the executed call names, truncated inputs, and completion status (without raw tool outputs) to session history so retries and follow-up turns do not repeat completed side effects, and only suppresses automatic retries if settlement itself fails or an eager call triggered an authorization pause.

## Other defineAgent fields

All other `defineAgent` fields are optional. For the exported types, see the [TypeScript API Reference](/docs/reference/typescript-api).

| Field          | Type                                  | Default          | Description                                                                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reasoning`    | `AgentReasoningDefinition`            | provider default | Provider-agnostic reasoning effort forwarded to the agent's turn model calls.                                                                                                                                                                                                                                       |
| `modelOptions` | `AgentModelOptionsDefinition`         | none             | Provider option overrides forwarded to the model call, [`promptCache`](#prompt-caching) settings, the [`experimentalCacheAwareWaits`](#prompt-caching) opt-in, and the [`gatewayAgentTag`](#attribute-ai-gateway-spend-per-agent) opt-in.                                                                           |
| `limits`       | `AgentLimitsDefinition`               | field-specific   | eve's [runtime limits](#runtime-limits).                                                                                                                                                                                                                                                                            |
| `experimental` | `AgentExperimentalDefinition`         | unset            | Unstable opt-ins: [`harness`](/docs/experimental/harness), [`eagerToolExecution`](#eager-tool-execution), [`workflow.world`](#workflow-world), [`workflow.vm`](#workflow-vm-engine), [`workflow.modelCallsPerStep`](#workflow-checkpoint-batching), and [`workflow.retention`](#run-data-retention).                |
| `build`        | `{ externalDependencies?: string[] }` | none             | Hosted-build packaging controls. `externalDependencies` keeps listed packages unbundled and includes them in the hosted output.                                                                                                                                                                                     |
| `tool`         | `boolean \| "deferred"`               | `true`           | Exposes this agent to its parent model as a tool. `"deferred"` hides it from the tool list until the model finds it with `eve__search` and calls it with `eve__tool`. On the root agent, controls the built-in `agent` tool. With `false`, authored workflow tools can still call a subagent through `ctx.agent()`. |

`externalDependencies` only controls packaging; it doesn't authorize, configure, or review any third-party service those packages call.

During `eve dev`, packages listed in `externalDependencies` use normal Node.js resolution instead of being bundled, so restart the dev server after replacing one.

## Where adjacent settings live

| Concern                       | Lives in                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| Instructions prompt           | `agent/instructions.md`, [Instructions](/docs/instructions)                          |
| Per-tool approval (HITL)      | `agent/tools/*.ts`, [Tools](/docs/tools)                                             |
| Agent-wide approval policy    | `approval` in `agent.ts`, [Human-in-the-Loop](/docs/human-in-the-loop)               |
| Inbound auth & network policy | the channel layer, [Auth & route protection](/docs/guides/auth-and-route-protection) |
| Sandbox / workspace           | `agent/sandbox/`, [Sandbox](/docs/sandbox)                                           |
| Telemetry & debugging         | `agent/instrumentation/`, [Instrumentation](/docs/observability/instrumentation)     |

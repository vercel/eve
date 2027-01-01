# eve

eve is a filesystem-first framework for durable backend agents on Vercel.

You author an agent as a directory on disk. The directory is the contract — markdown for the parts a human should read like a spec, TypeScript for the parts that benefit from real types and runtime behavior.

The framework is called eve. The published npm package is `eve`. The CLI binary is `eve`.

## Quick Start

When creating a new eve project, run `eve init <name>` as your first step — before designing the architecture, reading feature docs, or writing `package.json`, `tsconfig.json`, and `agent/` files by hand:

```bash
eve init my-agent        # if eve is on your PATH
npx eve@latest init my-agent
```

In a non-interactive shell, CI, or coding agent, pass `-n` / `--non-interactive` (coding-agent invocations also return setup instructions automatically instead of opening the terminal UI):

```bash
eve init my-agent --non-interactive
```

Run `eve init` first because it scaffolds a minimal starter you edit afterward: `package.json` (with `eve dev`, `eve build`, and `typecheck` scripts), `tsconfig.json`, starter `agent/` files (`agent.ts`, `instructions.md`, `channels/eve.ts`), and `AGENTS.md`, installs dependencies with version-matched docs at `node_modules/eve/docs/`, and initializes Git. Read the generated `AGENTS.md` before planning or implementing features — it contains project authoring rules and scoping guidance. If the `eve` CLI is already on your `PATH`, prefer `eve init` over `npx eve@latest init` so the scaffold uses the installed `eve` version.

New projects default to `google/gemini-helium` with `medium` reasoning; pass `--model openai/gpt-5.5` to choose another AI Gateway model, or `--reasoning high` to set a reasoning effort. Targeting an existing project directory (`eve init .`) adds `agent/` and missing dependencies instead. Initialization does not create a Vercel project, configure browser sign-in, or deploy the agent.

To add Web Chat with **Sign in with Vercel**, run these commands from the agent's directory:

```bash
npx eve link
npx eve add channel/web
```

Choose **Next.js**, then **Sign in with Vercel**. The terminal UI's `/add`
channel picker offers the same setup. A team owner or a custom role with App and
environment permissions can provision access for members of the project's team.
Setup configures production and preview credentials; run `npx eve deploy` to publish.
Local development works without browser sign-in. See the
[Web Chat setup guide](https://eve.dev/docs/channels/eve#web-chat-with-sign-in-with-vercel)
for recovery steps.

CLI commands:

- `eve init <name>` — create a new agent (add `--non-interactive` in scripts or coding agents)
- `eve` (including `npx eve`) — initialize the current directory, or start development in an eve project
- `eve dev` — start the local runtime and terminal UI
- `eve info` — discovery results and compiled artifacts
- `eve set model [model] [--reasoning <effort>]` — change root model and reasoning settings
- `eve build` / `eve start` — compile `.eve/` and build or serve the host output
- `eve link` / `eve deploy` — link or deploy a Vercel project
- `eve add [item]` / `eve registry <command>` — install and browse registry items (such as `eve add channel/web`)
- `eve eval` — run evals against a local or remote target
- `eve logs` / `eve traces` — inspect local diagnostic logs and traces
- `eve remote` / `eve acp` — connect to a remote agent or serve over ACP
- `eve extension init <name>` / `eve extension build` — create and build extension packages

## Release notes

The installed package contains its release notes in `CHANGELOG.md`, with a link to the full changelog through that version. For an upgrade across releases, review the target version's history, replacing `<version>` with that version:

```text
https://raw.githubusercontent.com/vercel/eve/refs/tags/eve%40<version>/packages/eve/CHANGELOG.md
```

## Safeguards

As the deployer, it is your responsibility to ensure your agent complies with applicable laws.

You are responsible for configuring approval policies, tool restrictions, connection scopes, route/session authorization, sandbox controls, telemetry exports, and other safeguards appropriate for your use case.

Before using eve with non-public, sensitive, regulated, or production data, review which default tools, custom tools, MCP tools, shell/file/web tools, connected services, subagents, schedules, and external actions are available to the agent.

Require human approval or other safeguards for sensitive, irreversible, regulated, financial, healthcare, employment, housing, legal, safety-impacting, user-impacting, or external side-effecting actions.

Unless you configure stricter controls, eve agents may operate with permissive settings, including tool execution without human approval where approval is omitted and sandbox network egress that is not deny-all. Do not rely on model behavior alone to prevent sensitive or irreversible actions.

## What eve Prioritizes

- Markdown-first authoring for instructions and procedures
- TypeScript where typed runtime behavior matters
- Durable message runs and follow-up turns
- Inspectable compiled artifacts under `.eve/`
- Per-agent sandbox with optional authored overrides
- A stable HTTP protocol built around immutable session IDs
- A runtime model that keeps channels, harnesses, and workflow execution separate

## Authored Directory

```text
my-agent/
├── package.json
├── tsconfig.json
└── agent/
    ├── agent.ts           # additive runtime config (model, reasoning, build, compaction, …)
    ├── instructions.md    # always-on instructions prompt
    ├── tools/             # typed executable integrations
    ├── skills/            # optional named procedures the model can load on demand
    ├── hooks/             # lifecycle and stream-event subscribers
    ├── channels/          # message ingress and delivery (HTTP, Slack, …)
    ├── connections/       # external MCP and OpenAPI service connections
    ├── extensions/        # mounted extension packages
    ├── memory/            # cross-session memory slots
    ├── instrumentation/   # telemetry providers and destinations
    ├── sandbox/           # the agent's single sandbox (optional override)
    │   └── workspace/     # files seeded into the sandbox on each session
    ├── subagents/         # specialist child agents (reuse `defineAgent`)
    ├── schedules/         # recurring jobs
    └── lib/               # shared authored code imported by other files
```

## Authoring Helpers

Every authored directory has a typed helper. Import each from the matching subpath:

| Helper                                                          | Subpath                               | Authored Location                                |
| --------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------ |
| `defineAgent(...)`                                              | `eve`                                 | `agent.ts`, `subagents/<id>/agent.ts`            |
| `defineInstructions(...)`                                       | `eve/instructions`                    | `instructions.ts` (or `instructions.md`)         |
| `defineTool(...)`, `defineDynamic(...)`, `disableTool(...)`     | `eve/tools`                           | `tools/<name>.ts`                                |
| `bash`, `readFile`, `writeFile`, and other provided definitions | `eve/tools/<name>`                    | `tools/<name>.ts`                                |
| `defineSkill(...)`                                              | `eve/skills`                          | `skills/<name>.ts` (or `skills/<name>.md`)       |
| `defineHook(...)`                                               | `eve/hooks`                           | `hooks/<slug>.ts`                                |
| `defineChannel(...)`, `POST`, `GET`                             | `eve/channels`                        | `channels/<name>.ts`                             |
| `eveChannel(...)`, `slackChannel(...)`, `vercelOidc(...)`       | `eve/channels/eve`, `/slack`, `/auth` | reused from `channels/<name>.ts`                 |
| `defineSandbox(...)`                                            | `eve/sandbox`                         | `sandbox.ts` (or `sandbox/sandbox.ts`)           |
| `defineSchedule(...)`                                           | `eve/schedules`                       | `schedules/<name>.ts` (or `schedules/<name>.md`) |
| `defineEval(...)`, `defineEvalConfig(...)`                      | `eve/evals`                           | `evals/<name>.eval.ts`, `evals/evals.config.ts`  |

Tools, hooks, and other eve-invoked callbacks reach the runtime through `ctx`: `ctx.session` for the current session, turn, auth, and parent lineage, and `ctx.getSandbox()` for the agent's sandbox. Durable state is `defineState` (`eve/context`).

The complete API reference, including types and lower-level runtime primitives, is in the [TypeScript API Reference](https://eve.dev/docs/reference/typescript-api).

## Tiny Example

`agent/instructions.md`

```md
You are a weather-focused assistant. Be concise, accurate, and explicit when you use a tool.
```

`agent/tools/get_weather.ts`

```ts
import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Get the current weather for a city.",
  inputSchema: z.object({
    city: z.string(),
  }),
  async execute(input) {
    return {
      city: input.city,
      condition: "Sunny",
      temperatureF: 72,
    };
  },
});
```

`agent/agent.ts`

```ts
import { defineAgent } from "eve";

export default defineAgent({
  model: "openai/gpt-5.4-mini",
});
```

## Deploying

eve is built to be durable. The runtime is Nitro + Workflows. Read the [deployment guide](https://eve.dev/docs/guides/deployment) for the deployment path, environment variables, and configuration.

## Read Next

These files ship inside the installed package at `node_modules/eve/docs/`:

- [Full docs index](https://eve.dev/docs) — recommended entry point
- [Getting Started](https://eve.dev/docs/getting-started) — install, scaffold, and run locally
- [Project Layout](https://eve.dev/docs/getting-started#project-layout) — every authored directory in depth
- [`agent.ts`](https://eve.dev/docs/agent-config) — agent config reference
- [Automatic Model Selection](https://eve.dev/docs/guides/decide) — choose an agent model for each request
- [TypeScript API Reference](https://eve.dev/docs/reference/typescript-api) — complete `define*` and runtime helper reference
- [Vercel Deployment](https://eve.dev/docs/guides/deployment) — deploy to production

By authoring concern: [Tools](https://eve.dev/docs/tools) · [Channels](https://eve.dev/docs/channels) · [Hooks](https://eve.dev/docs/guides/hooks) · [Skills](https://eve.dev/docs/skills) · [Sandbox](https://eve.dev/docs/sandbox) · [Connections](https://eve.dev/docs/connections) · [Subagents](https://eve.dev/docs/subagents) · [Schedules](https://eve.dev/docs/schedules) · [Evals](https://eve.dev/docs/evals)

By runtime concern: [Sessions and Streaming](https://eve.dev/docs/concepts/sessions-runs-and-streaming) · [Session Context](https://eve.dev/docs/guides/session-context) · [Context Control](https://eve.dev/docs/concepts/context-control) · [Auth and Route Protection](https://eve.dev/docs/guides/auth-and-route-protection) · [CLI, Build, and Debugging](https://eve.dev/docs/reference/cli) · [Instrumentation](https://eve.dev/docs/observability/instrumentation)

## Architecture (Internals)

You do not need this section to author an eve agent — it documents the public HTTP protocol contracts so eve composes predictably with other systems.

eve's internal split is:

- the **channel** normalizes inbound transport, applies auth and delivery policy, and owns channel-local addresses
- the **harness** does one unit of AI work and returns `{ session, outcome }`
- the **runtime** persists state, follows `outcome`, streams events, and owns workflow primitives (`start()`, `resumeHook()`, `createHook()`, `getWritable()`)

The public HTTP protocol exposes one immutable identifier: `sessionId`. Create a
session explicitly, then use that ID for follow-up messages, controls, streaming,
and inspection. Channel-local addresses remain behind authored channel APIs.

## Changelog

The repository's `CHANGELOG.md` contains the full release history. For the installed package, see [Release notes](#release-notes).

---
title: "Self-Host eve"
description: "Run an eve agent as a Node service on your own infrastructure, and choose the Workflow world and sandbox it uses."
---

Self-host eve by running the Node server that `eve build` produces on your own servers, container platform, or behind your own reverse proxy. The server runs every session as a durable workflow, so conversations, human approvals, and subagent work survive process restarts. eve backs that durability with a [Workflow world](/docs/guides/deployment/workflow-worlds) and runs shell and file tools in a [sandbox](/docs/sandbox). Both have self-hosted defaults, and you can replace either one without changing your agent's behavior. If you are starting a new project, scaffold it first with `eve init <name>` (`--non-interactive` in scripts or coding agents) so you have the standard `package.json`, `tsconfig.json`, starter `agent/` files, and `AGENTS.md`; see [Getting Started](/docs/getting-started).

## What a self-hosted deployment needs

Every self-hosted deployment needs:

- A model credential and a production route policy; see [Configure model access and route auth](#configure-model-access-and-route-auth)
- Persistent storage for the Workflow world; see [Choose a Workflow world](#choose-a-workflow-world)
- A Node process serving the build; see [Build and start the server](#build-and-start-the-server)
- A reverse proxy that forwards both runtime route prefixes; see [Configure proxy routes](#configure-proxy-routes)

The sections below follow that order and end by verifying a real turn. Configure [additional features](#configure-additional-features) as your agent needs them.

## Configure model access and route auth

Set `AI_GATEWAY_API_KEY` to use a string model ID through the Vercel AI Gateway. It takes precedence over a `VERCEL_OIDC_TOKEN` pulled into `.env.local`, which expires and can't refresh on a server without a Vercel CLI login. To call a provider directly, install its [AI SDK provider package](https://ai-sdk.dev/docs/foundations/providers-and-models), pass its model object in `agent.ts`, and set its API key. See [Agent configuration](/docs/agent-config#set-the-model) for examples.

Outside Vercel, use an authenticator your host can validate as the production route policy, such as Basic auth, JSON Web Token (JWT) verification, generic OpenID Connect (OIDC), or a custom verifier, rather than `vercelOidc()` alone. See [Authentication](/docs/guides/auth-and-route-protection).

## Choose a Workflow world

For one process, use the default local world. It needs no configuration and stores session state under `.eve/.workflow-data`; mount that directory on persistent storage so sessions survive process and container replacement. For replicas or hosts without persistent disk, configure the [Postgres world](/docs/guides/deployment/workflow-worlds#use-the-postgres-world). To use your own world implementation, see [Use another world](/docs/guides/deployment/workflow-worlds#use-another-world).

See [Workflow worlds](/docs/guides/deployment/workflow-worlds) to compare and configure the available worlds.

## Build and start the server

If your agent uses sandbox tools or file attachments, make Docker available during the build and at runtime, or [select a sandbox provider explicitly](#run-the-sandbox). For Dockerfile builds, see [Build inside a container image](#build-inside-a-container-image) below.

```bash
eve build
PORT=3000 eve start --host 0.0.0.0
```

The build writes the eve server under `.output/`. `eve start` serves that output and accepts either `PORT` or the `--port` flag. To run the server from another directory, copy the app source, `.output/`, and installed dependencies together.

The output is a standard [Nitro](https://nitro.build) Node server. If you adapt it to a host or preset instead of running `eve start`, see [Run schedules](/docs/guides/deployment/self-hosted-operations#run-schedules).

Run the process under the same process manager or container platform you use for other Node web services, and configure Transport Layer Security (TLS), restarts, and log collection there.

### Build inside a container image

A `RUN eve build` step in a Dockerfile usually has no Docker daemon, so the build records no sandbox provider, even when the running container later mounts `/var/run/docker.sock`. Select `DockerSandbox.environment()` explicitly in that setup:

```typescript title="agent/sandbox.ts"
import { defineSandbox } from "eve/sandbox";
import { DockerSandbox } from "eve/sandbox/docker";

export const environment = DockerSandbox.environment();
export default defineSandbox(() => environment.open());
```

You can instead run `eve build` where Docker is reachable and copy the output into the image. See [Run the sandbox](#run-the-sandbox) for the other providers.

## Configure proxy routes

Forward both runtime route prefixes through your reverse proxy or ingress without rewriting their paths:

- `/eve/` serves health, sessions, streams, channels, tools, and subagents
- `/.well-known/workflow/` receives workflow callbacks

If the proxy forwards only `/eve/`, a session starts but the run stalls because its workflow callback can’t reach eve. On the [Postgres world](/docs/guides/deployment/workflow-worlds#use-the-postgres-world), eve delivers queued work inside each process, so forward only `/eve/`, plus `/.well-known/workflow/v1/webhook/` if your agent calls `createWebhook()`.

## Verify the service

After your proxy and authentication are active, check the health route:

```bash
curl https://your_agent.example.com/eve/v1/health
```

Then connect the development TUI and complete a real turn:

```bash
eve remote connect --url https://your_agent.example.com
```

## Configure additional features

| Feature                                                            | Configuration                                                                                                     |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Sandbox tools, file attachments, and skill supporting files        | [Run the sandbox](#run-the-sandbox) with Docker or another provider                                               |
| [Schedules](/docs/schedules)                                       | Keep schedules enabled on [one `eve start` process](/docs/guides/deployment/self-hosted-operations#run-schedules) |
| Slack, Microsoft Teams, and other [channels](/docs/channels)       | Expose `/eve/` over public HTTPS through your [proxy](#configure-proxy-routes)                                    |
| Connection sign-in and [remote agents](/docs/guides/remote-agents) | Set a [public callback origin](#set-the-public-callback-origin)                                                   |
| Agents in a workspace that call each other                         | Configure a [workspace-peer transport](/docs/subagents#vercel-workspace-peers)                                    |
| Traces                                                             | Configure an [OpenTelemetry](/docs/observability/otel) destination                                                |

## Run the sandbox

eve runs the sandbox in Docker when `eve build` can reach a Docker daemon, and records that choice in the build.

A session starts its sandbox when a tool, a file attachment, or a skill's supporting files need it, and early when a client [prewarms](/docs/guides/frontend/use-eve-agent#prewarming) the session. Sessions, approvals, subagents, schedules, and authored tools that don't call `ctx.getSandbox()` work without a sandbox. Without one, a file attachment reaches the model as a text note instead of a file.

To run sandboxes elsewhere, or when the build cannot reach Docker, select a provider in your sandbox module:

- `VercelSandbox.environment()` creates hosted [Vercel Sandbox](/docs/sandbox/vercel) sessions from any host. Outside Vercel and without a linked project, set `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`.
- `DockerSandbox.environment()` from `eve/sandbox/docker` selects [Docker](/docs/sandbox/docker) regardless of what the build can reach.
- `defineSandboxProvider()` connects a [custom provider](/docs/sandbox/custom-providers), such as your own container, virtual machine, or isolation service.

See [Sandbox](/docs/sandbox) for provider configuration and selection order.

## Set the public callback origin

Connection sign-in links and the callback URLs a parent passes to [remote agents](/docs/guides/remote-agents) start from the server's own address, which is `http://localhost:<port>` outside Vercel. Set `WORKFLOW_LOCAL_BASE_URL` to the agent's public origin, such as `https://support.example.com`, when your agent uses either feature:

```bash
WORKFLOW_LOCAL_BASE_URL=https://support.example.com eve start --host 0.0.0.0
```

With the local world, queued work is also delivered to that origin, so those deliveries pass through your proxy. Forward both [proxy route prefixes](#configure-proxy-routes), and keep a single process behind that origin; see [Use the local world](/docs/guides/deployment/workflow-worlds#use-the-local-world). The Postgres world delivers queued work inside each process, so its deliveries don't use this origin.

For an agent mounted under a path prefix, also set `EVE_PUBLIC_ROUTE_PREFIX`; see [Run workspace members](/docs/guides/deployment/self-hosted-operations#run-workspace-members).

## Continue configuring production

Use these guides to scale, secure, and observe the deployed agent:

- [Workflow worlds](/docs/guides/deployment/workflow-worlds): configure the local, Postgres, or another world
- [Operate a self-hosted agent](/docs/guides/deployment/self-hosted-operations): upgrade builds, run replicas and schedules, and troubleshoot
- [Run multiple deployments on Postgres](/docs/guides/deployment/postgres-multi-deployment): keep previous builds running while their work finishes
- [Authentication](/docs/guides/auth-and-route-protection): configure the host’s route policy
- [Instrumentation](/docs/observability/instrumentation): export traces and diagnose runtime failures
- [Sandbox](/docs/sandbox): select and secure a sandbox provider

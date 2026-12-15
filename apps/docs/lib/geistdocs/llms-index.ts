import { templateGalleryUrl } from "../templates/links";

const EVE_ORIGIN = "https://eve.dev";

export const createLlmsIndex = (): string => `# eve

> eve is a filesystem-first, Apache-2.0 framework for building durable backend AI agents that run on Vercel or self-hosted infrastructure.

Use this file to choose the smallest relevant documentation set. Use \`/sitemap.md\` for the exhaustive page map and \`/llms-full.txt\` only for offline indexing or a large context window. For an installed project, prefer \`node_modules/eve/docs/\`: those docs match the installed eve version, while eve.dev documents the \`main\` branch and can include unreleased changes.

eve.dev publishes framework documentation. It is not a shared API, authorization server, MCP server, or A2A server. Every deployed eve app exposes its own \`/eve/v1\` routes and authentication policy. External API, OpenAPI, and MCP URLs in these docs describe third-party connections or examples unless stated otherwise.

Documentation links below point directly to Markdown. Remove the \`.md\` suffix for the canonical HTML page.

## Introduction

- [Getting Started](${EVE_ORIGIN}/docs/getting-started.md): Create a project, configure model credentials, and run your first agent.
- [Project Structure](${EVE_ORIGIN}/docs/concepts/project-structure.md): Choose a layout for agents and application code, add specialist subagents, and grow into an agent workspace.

## Core Concepts

- [Execution Model and Durability](${EVE_ORIGIN}/docs/concepts/execution-model-and-durability.md): Understand sessions, checkpointed steps, and parked work.
- [Sessions, Runs, and Streaming](${EVE_ORIGIN}/docs/concepts/sessions-runs-and-streaming.md): Understand session IDs, NDJSON events, controls, and reconnecting.
- [Default Harness](${EVE_ORIGIN}/docs/concepts/default-harness.md): Understand model context and compaction in the built-in loop.
- [Built-in Tools](${EVE_ORIGIN}/docs/concepts/built-in-tools.md): Review default tools and add opt-in tools such as Workflow, glob, grep, and sleep.
- [Context Control](${EVE_ORIGIN}/docs/concepts/context-control.md): Choose what the model sees and when.
- [Security Model](${EVE_ORIGIN}/docs/concepts/security-model.md): Review trust boundaries, secret handling, credentials, and fail-closed behavior.

## Build

- [Agents](${EVE_ORIGIN}/docs/agent-config.md): Configure the model, reasoning effort, compaction, and runtime behavior.
- [Instructions](${EVE_ORIGIN}/docs/instructions.md): Write the agent's always-on system prompt.
- [Channels](${EVE_ORIGIN}/docs/channels.md): Expose the agent through HTTP, Slack, Discord, and other messaging surfaces.
- [Base eve Channel](${EVE_ORIGIN}/docs/channels/eve.md): Understand the HTTP API exposed by each running eve app.
- [Skills](${EVE_ORIGIN}/docs/skills.md): Add procedures that the model loads on demand.
- [Tools](${EVE_ORIGIN}/docs/tools.md): Define typed actions and gate sensitive calls on human approval.
- [Code Mode](${EVE_ORIGIN}/docs/tools/code-mode.md): Let the model write one JavaScript program to compose tools, connections, approvals, and subagents across pauses and restarts.
- [Connections](${EVE_ORIGIN}/docs/connections.md): Connect external MCP and OpenAPI servers without exposing credentials to the model.
- [Sandbox](${EVE_ORIGIN}/docs/sandbox.md): Configure the isolated shell, filesystem, lifecycle, and network policy.
- [Memory](${EVE_ORIGIN}/docs/memory.md): Give an agent cross-session context through eve-managed slots backed by Supermemory, the built-in file provider, or your own provider.
- [File Memory](${EVE_ORIGIN}/docs/memory/file.md): Configure the built-in bounded document provider and its storage backends.
- [Build a Memory Provider](${EVE_ORIGIN}/docs/memory/custom-provider.md): Implement the recall, capture, and tools contract for any store or memory service.
- [Subagents](${EVE_ORIGIN}/docs/subagents.md): Delegate work to copies of the root agent or declared specialists.
- [Schedules](${EVE_ORIGIN}/docs/schedules.md): Run prompts or handlers on a cron cadence.
- [Dynamic Schedules](${EVE_ORIGIN}/docs/dynamic-schedules.md): Create and manage creator-owned runtime schedules; includes updates, approvals, and local delivery.
- [Hooks](${EVE_ORIGIN}/docs/guides/hooks.md): Subscribe to runtime stream events.
- [Dynamic Capabilities](${EVE_ORIGIN}/docs/guides/dynamic-capabilities.md): Resolve models, tools, skills, subagents, and instructions at runtime.
- [Evals](${EVE_ORIGIN}/docs/evals.md): Define repeatable scored checks and run them with \`eve eval\`.
- [Durable State](${EVE_ORIGIN}/docs/concepts/state.md): Persist per-session memory across step boundaries.
- [Session Context](${EVE_ORIGIN}/docs/guides/session-context.md): Use session metadata and runtime accessors in authored code.

## Integrate

- [Add Integrations](${EVE_ORIGIN}/docs/install-integrations.md): Discover and add official or third-party integrations.
- [Extensions](${EVE_ORIGIN}/docs/extensions.md): Package and mount reusable eve capabilities.
- [Remote Agents](${EVE_ORIGIN}/docs/guides/remote-agents.md): Call another eve deployment as a subagent.
- [Agent Client Protocol (ACP)](${EVE_ORIGIN}/docs/protocols/acp.md): Use local or deployed eve agents from ACP clients.
- [Universal Commerce Protocol (UCP)](${EVE_ORIGIN}/docs/protocols/ucp.md): Serve a UCP profile from a custom eve channel.
- [Frontend Frameworks](${EVE_ORIGIN}/docs/guides/frontend.md): Build browser chat interfaces with \`useEveAgent\`.
- [Next.js](${EVE_ORIGIN}/docs/guides/frontend/nextjs.md): Mount eve routes and use the React client in Next.js.
- [Nuxt](${EVE_ORIGIN}/docs/guides/frontend/nuxt.md): Mount eve routes and use the Vue client in Nuxt.
- [SvelteKit](${EVE_ORIGIN}/docs/guides/frontend/sveltekit.md): Mount eve routes and use the Svelte client in SvelteKit.
- [Solid](${EVE_ORIGIN}/docs/guides/frontend/use-eve-agent-solid.md): Mount eve routes with \`eveVite()\` and use the Solid client in Solid 2 apps.
- [TanStack Start](${EVE_ORIGIN}/docs/guides/frontend/tanstack.md): Mount eve routes and use the React client in TanStack Start.
- [Vite](${EVE_ORIGIN}/docs/guides/frontend/vite.md): Mount eve routes in any other Vite app.
- [Client SDK](${EVE_ORIGIN}/docs/guides/client.md): Call an eve app from scripts, services, tests, or custom UIs.

## Operate

- [Deployment](${EVE_ORIGIN}/docs/guides/deployment.md): Choose between Vercel and self-hosted infrastructure.
- [Deploy to Vercel](${EVE_ORIGIN}/docs/guides/deployment/vercel.md): Build and deploy with Vercel Workflow and Vercel Sandbox.
- [Self-Hosting](${EVE_ORIGIN}/docs/guides/deployment/self-hosting.md): Run eve as a Node service or container.
- [Workflow Worlds](${EVE_ORIGIN}/docs/guides/deployment/workflow-worlds.md): Choose the local, Postgres, or another Workflow world for self-hosted sessions.
- [Self-Hosted Operations](${EVE_ORIGIN}/docs/guides/deployment/self-hosted-operations.md): Upgrade, scale, and troubleshoot a self-hosted agent.
- [Run Multiple Deployments on Postgres](${EVE_ORIGIN}/docs/guides/deployment/postgres-multi-deployment.md): Release new builds while previous deployments finish their work.
- [Authentication](${EVE_ORIGIN}/docs/guides/auth-and-route-protection.md): Secure an agent's HTTP routes and establish caller identity.
- [Instrumentation](${EVE_ORIGIN}/docs/observability/instrumentation.md): Configure lifecycle instrumentation and OpenTelemetry destinations.
- [Terminal UI](${EVE_ORIGIN}/docs/guides/dev-tui.md): Work with a local or deployed agent from the interactive terminal UI.

## Patterns

- [Software Factory](${EVE_ORIGIN}/docs/patterns/software-factory.md): Start with one eve agent that opens draft pull requests, then add a shared Board queue, more agents, and automated code and security review as needed.
- [Multi-Tenant Memory](${EVE_ORIGIN}/docs/patterns/multi-tenant-memory.md): Scope any memory provider to an authenticated tenant and caller.
- [Multi-Tenant Outbound Auth](${EVE_ORIGIN}/docs/patterns/multi-tenant-auth.md): Select tenant-scoped credentials for tools and connections.
- [Multi-Tenant Approvals](${EVE_ORIGIN}/docs/patterns/multi-tenant-approvals.md): Apply tenant policy to authored and connection tools.

## API Reference and Discovery

- [Agent Files](${EVE_ORIGIN}/docs/reference/agent-files.md): Look up filesystem slots, path-derived names, and discovery rules.
- [TypeScript API Reference](${EVE_ORIGIN}/docs/reference/typescript-api.md): Find public \`define*\` helpers, runtime context, and import paths.
- [CLI Reference](${EVE_ORIGIN}/docs/reference/cli.md): Find every eve command and option.
- [Responsible Use](${EVE_ORIGIN}/docs/responsible-use.md): Review deployer responsibilities and safeguards.
- [Documentation Map](${EVE_ORIGIN}/sitemap.md): Browse every documentation and integration page with type and summary metadata.
- [Agent Instructions](${EVE_ORIGIN}/agents.md): Read operational guidance for coding agents working with eve.
- [Full Documentation Corpus](${EVE_ORIGIN}/llms-full.txt): Load all docs and integration content for offline indexing or a large context window.

## Optional

- [Benchmarks](${EVE_ORIGIN}/benchmarks.md): Compare stock eve against peer coding agent harnesses across OpenAI and Anthropic models and review eve authoring benchmarks.
- [Changelog](${EVE_ORIGIN}/changelog.md): Read eve release notes, including breaking changes and fixes. Follow the next-page links for older releases.
- [Integrations](${EVE_ORIGIN}/integrations): Browse official channels, connections, extensions, and observability integrations.
- [Templates](${templateGalleryUrl}): Browse eve example projects on Vercel.
- [Official eve Skill](https://github.com/vercel/eve/blob/main/skills/eve/SKILL.md): Install or inspect the coding-agent skill; its guidance defers to version-matched bundled docs.
- [Source Repository](https://github.com/vercel/eve): Read source, releases, issues, and contribution guidance.
`;

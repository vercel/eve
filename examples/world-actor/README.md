# eve on a Workflow World

> **Experimental exampleware.** `eve/experimental/world` embeds eve sessions in your own server on a Workflow World. It is not the default `eve deploy` host, and its API can change in any release.

An agent with an inline tool, durable state, an approval-gated tool, a durable `ctx.sleep()` tool, and a subagent, served from one standard Web `Request → Response` handler. Each session is one World run: turns run inside the request, commit their checkpoints in-band, stream live events, and hand over to a queue wake before the function's `maxDuration`.

| File         | Role                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.ts`   | The agent: `defineState` notes, a `remember` tool, an approval-gated `ship` tool, a `nap` tool built with `defineDurableTool`, and a `researcher` subagent.  |
| `model.ts`   | A deterministic mock model, so everything runs with no API key. Set `EVE_EXAMPLE_MODEL` and `AI_GATEWAY_API_KEY` to use a real model through the AI Gateway. |
| `runtime.ts` | `createWorldRuntime` on a `cachedLocalWorld`, with `encryption: "auto"` and `maxDurationMs: 60_000`.                                                         |
| `server.ts`  | `POST /api/chat` (detached send + SSE), `POST /api/answer`, and `POST /.well-known/workflow/v1/flow` wired to `runtime.handleQueue`.                         |
| `smoke.mjs`  | Drives every route end to end against a real `@workflow/world-local` World.                                                                                  |

## Run it locally

From the repository root, after `pnpm install` and `pnpm --filter eve build`:

```bash
node examples/world-actor/smoke.mjs     # chat, state, tools, approval, ctx.sleep() wake, subagent
node examples/world-actor/server.ts     # http://localhost:3000, data in .eve/world
```

```bash
curl -N localhost:3000/api/chat -d '{"sessionId":"s1","message":"ship staging"}'
curl localhost:3000/api/answer -d '{"sessionId":"s1","interactionId":"<id from interaction.opened>","optionId":"approve"}'
```

`/api/chat` returns as soon as the message is durable and streams the turn as server-sent events. Closing the connection stops the stream, not the turn.

## Use PostgreSQL

Swap the World in `runtime.ts`; nothing else changes:

```ts
import { createWorld } from "@workflow/world-postgres";

export const world = createWorld({ connectionString: process.env.DATABASE_URL });
```

Postgres runs its queue in process, like the local World, so `createWorldRuntime` registers its queue handler there by default.

## Mount it in Next.js or Vercel Functions

Use `@workflow/world-vercel` and keep detached turns alive with `after()`:

```ts
// lib/eve.ts
import { createWorld } from "@workflow/world-vercel";
import { after } from "next/server";
import { createWorldRuntime } from "eve/experimental/world";
import { agent } from "./agent";

export const runtime = createWorldRuntime({
  agent,
  world: createWorld(),
  encryption: "auto", // encrypts with the project's per-run keys, failing closed
  maxDurationMs: 60_000, // match the route's maxDuration
  waitUntil: after,
});

// app/.well-known/workflow/v1/flow/route.ts
export const POST = (request: Request) => runtime.handleQueue(request);
```

Subscribe that route to the `__eve_wkf_workflow_*` queue topics. To serve several agents from one route, give them the same `queueNamespace`, open their sessions under distinct `agentKey`s, and mount `createWorldQueueRouter({ agents })` instead. For per-tenant agents, pass `resolveAgent(sessionId, { agentKey })`: a session's `agentKey` is fixed when it is created, and any call with a different key is refused.

---
title: "Workflow Worlds"
description: "Choose and configure the Workflow world that stores and resumes eve sessions on a self-hosted deployment."
---

A Workflow world is the backend that stores eve sessions so they survive restarts and redeploys. eve runs every session as a [Workflow SDK](https://workflow-sdk.dev/) workflow. The world stores each run's event log, step results, pending input, and streams, and queues the work that resumes it. eve uses Vercel Workflow on Vercel and the local world for `eve start`. A self-hosted deployment can select another world package without changing the agent.

## Compare worlds

| World                               | Storage                            | Processes              | After an eve version upgrade                                                                                                    |
| ----------------------------------- | ---------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [Local](#use-the-local-world)       | SQLite under `.eve/.workflow-data` | One                    | Existing sessions cannot resume                                                                                                 |
| [Postgres](#use-the-postgres-world) | A PostgreSQL database              | Any number of replicas | Existing sessions cannot resume unless you keep their deployment running with [deployment routing](./postgres-multi-deployment) |
| [Vercel Workflow](./vercel)         | Managed by Vercel                  | Managed by Vercel      | Runs continue on their original deployments; eligible idle sessions can move to the new deployment                              |

Without deployment routing, a new build on the same eve version resumes existing sessions. See [Upgrade a self-hosted agent](./self-hosted-operations#upgrade-a-self-hosted-agent) for what happens when the eve version changes.

All three support compaction handoff, which moves a session to a fresh run while keeping its ID, event stream, and addresses; the Postgres world needs `@workflow/world-postgres` 5.0.4 or later. With deployment routing, Vercel Workflow and Postgres can also move eligible idle sessions between deployments. See [Execution model and durability](../../concepts/execution-model-and-durability#sessions-turns-and-steps).

eve needs a world with atomic start hooks, so a new session takes its channel address as it starts. All three worlds provide them; the Postgres world needs `@workflow/world-postgres` 5.1.1 or later. On a world without them, starting a session fails with an error that names this requirement.

## Use the local world

The local world is the default for `eve start` and needs no configuration. It stores run state under `.eve/.workflow-data` in the app directory. Mount that directory on persistent storage so runs survive process and container replacement.

Each `eve start` process accepts queue messages only from its own queue. Don't point `WORKFLOW_LOCAL_BASE_URL` at a load balancer, because another replica rejects forwarded messages with HTTP 401. `eve start` refuses to start with `WORKFLOW_QUEUE_AUTH=off`, which would turn that check off. To serve an agent from several replicas, use the [Postgres world](#use-the-postgres-world).

On startup, `eve start` queues pending and running local workflow runs again. Runs that were active when the previous process stopped continue when the eve version is unchanged. A step that was running when the previous process stopped, such as a model call, runs again right away. In a [spec 8 run](#set-the-workflow-spec-version), that interrupted attempt counts toward the step's retries, so a step that allows no retries fails instead. `WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS=0` or `false` doesn't disable this recovery.

Run one `eve start` process per `.eve/.workflow-data` directory. Recovery treats steps started before it booted as abandoned, so a second live process on the same directory runs them twice.

## Use the Postgres world

The [`@workflow/world-postgres`](https://www.npmjs.com/package/@workflow/world-postgres) package stores runs in PostgreSQL and queues their work with Graphile Worker. You can run replicas of one build behind a load balancer. To serve different builds without sharing their queued work, see [Run multiple deployments on Postgres](./postgres-multi-deployment).

1. Install the package in your app, pinned to an exact version. eve 1.14 works with `5.6.3`:

   ```bash
   pnpm add --save-exact @workflow/world-postgres@5.6.3
   ```

   A newer release can declare a Workflow spec version that eve's bundled runtime doesn't support yet. `@workflow/world-postgres` 5.7.0 declares spec version 11, and `eve start` on eve 1.14 then fails with an error that names both spec versions. Upgrade the package when you upgrade eve.

2. Select it in the root `agent.ts`:

   ```typescript title="agent/agent.ts"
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

3. Set the connection string in the runtime environment with `WORKFLOW_POSTGRES_URL`. The package also reads `DATABASE_URL`. When neither is set, it connects to `postgres://world:world@localhost:5432/world`.

4. Create the schema before the first start:

   ```bash
   pnpm exec bootstrap
   ```

   With npm, run `npx --package @workflow/world-postgres bootstrap`. The command reads the same connection variables. Run it again before you start a build that upgrades `@workflow/world-postgres`, so the database has the new version's migrations.

5. Build and start the server as usual with `eve build` and `eve start`.

eve runs the Postgres world's queued work inside each process, so nothing outside the process needs `/.well-known/workflow/v1/flow`. On this world that route accepts deliveries without authentication, so block it at your proxy. Forward `/.well-known/workflow/v1/webhook/` only if your agent calls `createWebhook()`.

### Tune the Postgres world

The package reads these optional variables:

| Variable                                   | Default | Description                                                                           |
| ------------------------------------------ | ------- | ------------------------------------------------------------------------------------- |
| `WORKFLOW_POSTGRES_WORKER_CONCURRENCY`     | `50`    | Queued jobs each process runs at once                                                 |
| `WORKFLOW_POSTGRES_MAX_POOL_SIZE`          | `10`    | Connections in each process's database pool                                           |
| `WORKFLOW_POSTGRES_POLL_INTERVAL_MS`       | `500`   | Milliseconds between idle job fetches per worker                                      |
| `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS` | unset   | Seconds before another process takes over the work of a process that stopped mid-step |

Set `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30` on every process, even with one replica, and use the same value everywhere. Unset, a session whose process stopped during a step, even through a graceful restart, waits 5 to 6 minutes before it continues. With `30`, it continues in about a minute.

Graphile Worker recommends a pool size of at least the worker concurrency plus 2. With the default concurrency, set `WORKFLOW_POSTGRES_MAX_POOL_SIZE=52`, and size the database's connection limit for every replica's pool. See the [package README](https://www.npmjs.com/package/@workflow/world-postgres) for the full list.

The Postgres world keeps finished runs until you turn on its retention settings. See [Manage run data](./self-hosted-operations#manage-run-data).

### Encrypt run data

Without encryption keys, the Postgres world stores workflow inputs, outputs, hook payloads, and stream contents in readable form. Protect database access and backups. With `@workflow/world-postgres` 5.6.0 or later, set `WORKFLOW_POSTGRES_ENCRYPTION_KEYS` to a JSON list of root keys to encrypt this data:

```bash
WORKFLOW_POSTGRES_ENCRYPTION_KEYS='[{ "id": "k1", "from": "2027-01-15T00:00:00Z", "key": "<base64 32-byte root key>" }]'
```

Generate a root key with `openssl rand -base64 32`, and store the whole value as a secret. eve creates the world without options, so the package reads this variable. Each run derives its own key from the root key and its run ID. Runs created before the first `from` stay unencrypted, so open sessions keep working. Run attributes, such as eve's session title, stay readable.

A process without the list fails every encrypted run it picks up. Give the same list to every process that reads runs:

- Every replica of every deployment, including the workers you keep for older deployments with [deployment routing](./postgres-multi-deployment). A draining deployment still starts runs for its open sessions, such as subagent sessions and session timeout timers.
- The Workflow CLI and web UI, if they should decrypt.

Set `from` to a time after all of those processes have loaded the list, such as a day after the deploy. A deployment built with an earlier package version can't load the list, so set `from` after you retire it. See [Encrypting Postgres World data](https://workflow-sdk.dev/worlds/postgres-encryption) for key sources, rotation, and rollback.

## Use another world

Select any installed Workflow world package in the root `agent.ts`:

```typescript title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: {
    workflow: {
      world: "@acme/eve-workflow-world",
    },
  },
});
```

The package must export a default factory or `createWorld()` function. It reads credentials and host options from runtime environment variables, not `agent.ts`. If the package must stay external in hosted output, list it in `build.externalDependencies`.

Install a world built against the same `@workflow/*` major version as your eve release, currently `5.x`. eve checks the world's `@workflow/core` or `@workflow/world` dependency at startup, and fails with the version to install when the major versions differ.

See [Workflow Worlds](https://workflow-sdk.dev/worlds) for the Workflow SDK abstraction, and [agent.ts](../../agent-config#workflow-world) for the configuration field.

## Set the Workflow spec version

eve uses Workflow's default spec version for new runs, currently spec version 10 on the local world, Vercel Workflow, and `@workflow/world-postgres` 5.5.0 or later. Spec 9 and 10 both drive each run from one orchestrator. To create spec 8 runs instead, set `WORKFLOW_SPEC_VERSION=8` in the runtime environment.

The setting applies only to new runs. Existing runs keep the version they started with. Older worlds that do not default to the single-orchestrator engine—including `@workflow/world-postgres` `5.1.0`–`5.4.0` unless upgraded to `5.5.0` or configured with `WORKFLOW_SPEC_VERSION=9`—create spec 8 runs.

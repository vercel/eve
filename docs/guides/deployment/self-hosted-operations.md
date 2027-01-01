---
title: "Operate a Self-Hosted Agent"
description: "Upgrade, scale, and troubleshoot an eve agent that runs on your own infrastructure."
---

Use this guide after your agent runs with [`eve start`](./self-hosting). It covers upgrades, replicas, schedules, workspace members, run data, and common failures.

## Upgrade a self-hosted agent

Without deployment routing, a self-hosted Workflow world serves one eve version at a time. To keep old and new builds running side by side, see [Run multiple deployments on Postgres](./postgres-multi-deployment).

Deploying a new build of your agent on the same eve release keeps existing sessions running. Upgrading eve strands sessions started by the previous version: their recorded history remains readable (until they end under [zero retention](../../agent-config#run-data-retention)), but they cannot resume. See [Recover a stranded session](#recover-a-stranded-session) for how a new channel message starts a replacement.

To deploy a new build:

1. Stop the processes running the previous build.
2. With the Postgres world, run `bootstrap` if the build upgrades `@workflow/world-postgres`; see [Use the Postgres world](./workflow-worlds#use-the-postgres-world).
3. Start the new build with `eve start`.

When the eve version is unchanged, the new build resumes runs that were active when the previous processes stopped.

### Recover a stranded session

A session is **stranded** when another eve version built its workflow run, so the current deployment cannot replay it. Its history stays readable (until the session ends under [zero retention](../../agent-config#run-data-retention)), but it cannot process new work. A new message to its channel address starts a replacement session, and `ctx.session.predecessor` names the stranded one. See [Stranded sessions](../../concepts/execution-model-and-durability#stranded-sessions) for behavior in each world and how the replacement reads the earlier conversation.

## Run replicas

Use the [Postgres world](./workflow-worlds#use-the-postgres-world) to serve an agent from several `eve start` processes. Replicas of the same deployment share queued work, so any of those replicas can continue its sessions. The local world serves one process.

Configure each replica the same way, and give every replica access to the same sandboxes. A session records its sandbox, and the next replica to run the session resumes it. A Docker sandbox lives on the Docker daemon of the host that created it. A replica that can't find it starts a fresh sandbox without the earlier files if its own daemon has the build's sandbox image, and fails with `SandboxTemplateNotProvisionedError` otherwise. For replicas on several hosts, use a provider every replica can reach, such as [Vercel Sandbox](../../sandbox/vercel) or a [custom provider](../../sandbox/custom-providers).

## Run schedules

`eve start` runs every authored schedule. On a custom HTTP-only host or preset, run Nitro scheduled tasks or invoke the same work from your scheduler.

On the [Postgres world](./workflow-worlds#use-the-postgres-world), eve releases after 1.34.0 run each tick of a schedule on one replica. Before a tick fires, each process claims it in the `eve.schedule_ticks` table, keyed on the schedule and the tick's scheduled time, and only the winner fires it. The database role must be able to create the `eve` schema on the first tick. Without that permission, every replica fires every tick and logs a warning. A tick whose winner stops before firing is skipped. A replica on an earlier eve doesn't claim ticks, so during a rollout from one, both versions can fire the same tick.

On other worlds, start one replica normally and start the others with `eve start --no-schedules`, or set `EVE_SCHEDULES_DISABLED=1` in their environment. See [`eve start`](../../reference/cli#eve-start). With the [Helm chart](./postgres-multi-deployment#deploy-with-the-helm-chart), `worker` pods skip schedules on their own.

## Run workspace members

An [agent workspace](../../concepts/project-structure#several-root-agents) needs neither Vercel nor a frontend at runtime. Build each member from its own directory, because a root `eve build` produces a Vercel workspace deployment.

For a workspace containing `support` and `research`, run these from the workspace root, outside a Vercel build environment:

```bash
(cd agents/support && npx eve build)
(cd agents/research && npx eve build)
```

Start each built agent in a separate terminal, or configure these commands in your process manager:

```bash
(cd agents/support && npx eve start --host 127.0.0.1 --port 3001)
(cd agents/research && npx eve start --host 127.0.0.1 --port 3002)
```

This Caddy example shows the [proxy routes](./self-hosting#configure-proxy-routes) for `support` (local world) and `research` (Postgres without `createWebhook()`). Point the hostnames at your server and run Caddy on the same machine:

```text
support.example.com {
    reverse_proxy /eve/* 127.0.0.1:3001
    reverse_proxy /.well-known/workflow/* 127.0.0.1:3001
}

research.example.com {
    reverse_proxy /eve/* 127.0.0.1:3002
}
```

Apply the [authentication, Workflow world, and sandbox configuration](./self-hosting) to each member. With the default local Workflow world, persist each member's own `.eve/.workflow-data` directory.

If agents delegate to one another, configure an explicit [workspace-peer transport](../../subagents#vercel-workspace-peers) with the peer's URL and credentials, because the default transport requires Vercel. Remote agent callbacks must reach a public address. Outside `eve dev`, eve refuses callback hosts that are, or resolve to, loopback, private, link-local, or reserved addresses. So callbacks between services over a private network or `127.0.0.1` don't work. See [How remote dispatch and callbacks work](../remote-agents#how-remote-dispatch-and-callbacks-work) and [Set the public callback origin](./self-hosting#set-the-public-callback-origin).

### Add a peer frontend

A frontend under `apps/web/` is a separate service that runs with its framework commands, not `eve start`. A browser client can call an agent origin directly with `useEveAgent({ baseUrl: "https://support.example.com" })`. Configure [CORS](../../channels/eve#cors) and browser credentials for that deployment. Alternatively, mount each agent on the frontend's origin through your reverse proxy.

For path-based mounts, strip the public prefix before forwarding to the agent. Set `EVE_PUBLIC_ROUTE_PREFIX` in that agent's build and runtime environments. Forward only the [routes for its world](./self-hosting#configure-proxy-routes). Keep the browser client, callback URLs, and peer transports consistent with the public mounts.

To have Next.js start the built agent processes and provide the browser-facing proxy routes, embed them with [`eve/next`](../frontend/nextjs#run-a-production-build). A self-hosted process manager ignores `eve/vercel` configuration.

## Manage run data

The Workflow world holds every session's history. Back it up with the rest of your application data:

- **Local world:** stop `eve start` and copy the `.eve/.workflow-data` directory, or copy its live `world.db` with SQLite's `.backup` command.
- **Postgres world:** back up the database. With [encryption](./workflow-worlds#encrypt-run-data), keep each root key for as long as you keep backups that need it.

eve can ask the world to delete a run's inputs, outputs, and stream contents when the run ends. See [Run data retention](../../agent-config#run-data-retention) for the default policy and the override.

### Expire Postgres run data

The Postgres world keeps finished runs until you turn on retention, available in `@workflow/world-postgres` 5.6.0 and later. Both settings are off by default and count days from when a run finished:

| Variable                                    | Eligible for deletion                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`     | A finished run's inputs, outputs, errors, event payloads, and stream contents. The run stays listed and reads back as expired. |
| `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` | A finished run and all of its records. A tombstone with the run's ID stays.                                                    |

A sweep runs every 5 minutes while at least one worker is active. A hook token held by `minRetention` can delay metadata deletion.

Set the same values on every process that shares the database and `WORKFLOW_POSTGRES_JOB_PREFIX`, including workers you keep for older deployments. The period also applies to runs that finished before you turned retention on, so the first sweeps can delete a backlog. Turn on metadata retention only when every one of those processes runs 5.6.0 or later, because earlier versions ignore tombstones.

Retention never deletes an unfinished run. A session's first run holds its stream and stays open until the session ends, so an open session's history stays readable. By default, [`sessionTimeoutMs`](../../agent-config#runtime-limits) ends the session after 30 idle days. Its history becomes unreadable when the data is deleted. Runs that finish while the session stays open, such as subagent sessions and workflow tool runs, count from their own finish.

These settings set the World's default period for eve's [run data retention](../../agent-config#run-data-retention). At `retention: 0`, payloads are deleted when each run ends. Metadata retention still applies. See [Retention](https://workflow-sdk.dev/worlds/postgres-configuration#retention) in the Workflow SDK docs.

## Troubleshoot a self-hosted agent

| Symptom                                                                         | Check                                                                                                                                | Next action                                                                                                                  |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Sandbox tools fail with `DefaultSandbox has no sandbox provider for this build` | Whether `eve build` could reach a Docker daemon, for example inside a Dockerfile `RUN` step                                          | Rebuild where Docker is reachable, or [select a provider explicitly](./self-hosting#build-inside-a-container-image)          |
| Workflow deliveries fail with HTTP 401 with the local world                     | Whether `WORKFLOW_LOCAL_BASE_URL` reaches a load balancer in front of several processes                                              | Serve the agent from one process, or use the [Postgres world](./workflow-worlds#use-the-postgres-world) for replicas         |
| Sign-in links or remote agent callbacks point at `localhost`                    | Whether `WORKFLOW_LOCAL_BASE_URL` is set                                                                                             | [Set the public callback origin](./self-hosting#set-the-public-callback-origin)                                              |
| A local world session stalls behind a proxy                                     | With `WORKFLOW_LOCAL_BASE_URL` pointing at the proxy, whether the proxy forwards `/.well-known/workflow/` without rewriting the path | Forward both [proxy route prefixes](./self-hosting#configure-proxy-routes)                                                   |
| Requests return `409` with `code: "session_stranded"` after an upgrade          | The eve version in the response                                                                                                      | End the session, or send a new message to its channel address; see [Recover a stranded session](#recover-a-stranded-session) |
| Schedules run more than once                                                    | Whether replicas without `--no-schedules` use a world other than Postgres, or run eve 1.34.0 or earlier                              | [Run schedules](#run-schedules) on one replica, or upgrade eve on every replica                                              |

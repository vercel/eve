---
"eve": minor
---

Add `eve/experimental/world`, which runs durable eve sessions natively on a Workflow Spec 9 World (`@workflow/world-local`, `@workflow/world-postgres`, or `@workflow/world-vercel`) from your own server.

`createWorldRuntime({ world, agent })` drives each session as one World run: turns run inside the request and commit compact in-band record deltas, stream live epoch-fenced events, hand over to a queue wake before `maxDurationMs` (foreground subagents never outlive their parent's cutoff), and wake `ctx.sleep()` tools from delayed queue messages. `send(message, { detached: true })` returns once the message is durable and finishes the turn under `waitUntil`, so a client disconnect never aborts it. `handleQueue(request)` serves queue deliveries as a Web `Request` and honors `world.getRuntimeDeadline()`. `resolveAgent` and `createWorldQueueRouter` serve several agents from one queue route, keyed by an immutable per-session `agentKey` that refuses cross-agent access. Sessions are AES-256-GCM encrypted at rest, failing closed by default whenever the World provides per-run keys, and payloads over 256 KB go to a pluggable, `sha256`-verified `WorldBlobStore`. The entry also exports `cachedLocalWorld`, `defineDurableTool`, `encryptedStorage`, `postgresStorage`, and `worldStreamBlobs`. This is experimental exampleware, not the default `eve deploy` host.

When an embedded parent session ends, for example on a `limits.sessionUsage` budget failure, its background subagent tasks now stop immediately, and `wake()` and `scanDueAlarms()` no longer revive them.

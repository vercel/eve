---
title: "Sessions, Runs & Streaming"
description: "The ID-addressed session contract: messages, controls, the NDJSON event stream, and reconnecting."
related:
  - /docs/concepts/execution-model-and-durability
  - /docs/channels
  - /docs/guides/client
  - /docs/guides/frontend
---

Every eve app serves the same stable HTTP API for [sessions](./execution-model-and-durability). The API returns a session handle, streams the session's events, and lets a reader reconnect from a cursor.

## Identity by surface

The HTTP API and TypeScript client address a session by one `sessionId` for messages, controls, and streams. Every operation targets that exact session and never follows or creates a replacement implicitly.

The session ID and its event stream stay the same across a deployment or [compaction handoff](./execution-model-and-durability#compaction-handoff). eve doesn't support caller-assigned session IDs or globally addressed streams.

Authored channels also use channel-local continuation tokens. A token addresses whichever session currently holds a platform conversation, such as a Slack thread. The eve HTTP session API never accepts or returns these tokens. See [Custom channels](../channels/custom#channel-operations-and-session-handles).

A session completes after 30 idle days by default. Set `limits.sessionTimeoutMs` in `agent.ts` to change the window, or `false` to disable it. The idle window restarts each time a turn ends. A session never expires while a turn is open. At expiration, eve emits `session.ended` with `outcome: "completed"` and releases the session's channel addresses. The next qualifying channel message then starts a fresh session. Stored data follows the session's [run-data retention policy](../agent-config#run-data-retention). Outside development, the default policy requests deletion when private and unknown-audience sessions end, if the Workflow world supports deletion. See [Agent config](../agent-config#runtime-limits).

React, Vue, Svelte, and Solid apps use [`useEveAgent()`](/docs/guides/frontend) instead of calling these routes directly. Next.js and Nuxt apps can proxy them to the eve runtime from the same origin.

## Start a session

Omit `message` to create a prewarmed session that waits for its first message:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session
```

The stream stays empty until the first message. Session setup and `session.started` are then recorded in the same line as that message's `delivery.admitted`, and the message is still `turn_0`. Creating a session without a message doesn't accept per-turn `clientContext`, `outputSchema`, callbacks, or activity observers.

Include `message` to create the session and start its first turn in one request:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session \
  -H 'content-type: application/json' \
  -d '{"message":"Summarize the latest forecast."}'
```

Both forms return `202` with the `sessionId` in the JSON body and the `x-eve-session-id` header as soon as the run is accepted. The session accepts messages, cancels, and `end()` from then on.

## Stream a session

```bash
curl http://127.0.0.1:2000/eve/v1/session/<sessionId>/stream
```

The stream is newline-delimited JSON (NDJSON), stream version 27 (`x-eve-stream-version: 27`). Each stored line is either an **event line** or a **progress record**:

```json
{"at":"2026-07-27T18:04:11.912Z","facts":[{"type":"turn.settled","scope":{"turnId":"turn_0"},"data":{"turnId":"turn_0","outcome":"completed","reply":["part_0"]}},{"type":"delivery.settled","data":{"deliveryId":"d_1","outcome":"handled","turnId":"turn_0"}}]}
{"progress":{"type":"content.delta","scope":{"turnId":"turn_1","runId":"run_2"},"data":{"partId":"part_3","delta":"Sunny"}}}
```

- An **event line** (`{at, facts}`) holds, in its `facts` array, every event one state change produced, in order. Readers never see half of a line: a turn that ends, the deliveries it answered, and the work it closed land together.
- A **progress record** (`{progress}`) carries streamed output that no state depends on: text and reasoning deltas, streamed tool input, and preliminary tool output.

The stream route also sends transport records that aren't session events:

- `{"$eve":"heartbeat"}` while the stream is quiet.
- `{"$eve":"stream.lease-ended"}` when a renewable read ends. Reconnect from your cursor.
- `{"$eve":"stream.ended"}` once the session has ended and its stream is closed.

[Session Stream Facts, Output, and Replies](./_parts/sessions-runs-and-streaming/stream-facts-and-output.md "eve:include")

[Session Deliveries, Turns, Tasks, and Failures](./_parts/sessions-runs-and-streaming/stream-deliveries-tasks-failures.md "eve:include")

## Query session state

Whenever you have a `SessionView`, use selectors from `eve/events` to inspect session state instead of reconstructing it from events. The same selectors work in evals, hooks, channel handlers, dynamic capabilities, and clients.

See [Session views & selectors](./session-views-and-selectors) for where to get a view, which selector answers each question, snapshot scope and completeness, and how to fold a stream yourself.

## Positions

A reader turns each entry in `facts`, and each progress record, into an event with a `meta` field:

```json
{
  "type": "content.completed",
  "scope": { "runId": "run_0", "turnId": "turn_0" },
  "data": {
    "partId": "part_0",
    "runId": "run_0",
    "kind": "text",
    "phase": "reply",
    "value": "Sunny and 72°F."
  },
  "meta": { "position": { "line": 6, "index": 0 }, "at": "2026-07-27T18:04:11.912Z" }
}
```

- **`meta.position`** is where the event sits: the zero-based stored `line`, and its `index` within that line. A line, once written, never changes or moves, so a position identifies its event across reconnects, rewinds, and replays.
- **`meta.at`** is the time of the line that holds the event, or, for a progress record, of the latest event line before it.
- **`meta.endOfLine`** is `false` while more events of the same line follow. Readers that stop on an event finish its line first.

That makes `(sessionId, line, index)` the key for ingesting a stream without duplicating rows when you re-read it:

```sql
insert into agent_events (session_id, line, index, type, data, emitted_at)
values ($1, $2, $3, $4, $5, $6)
on conflict (session_id, line, index) do nothing;
```

Positions are also a total order within a session: sort by `line`, then `index`.

A subagent's events live on its own stream. When a parent relays a child's request, the parent's `interaction.opened` is its own event at its own position. Correlate the two through `child.opened.data.sessionId` and the relayed event's `origin`.

Authored [hooks](../guides/hooks) and channels receive the same events, with their position as `ctx.position`, after the line is written.

[Session Follow-ups, Cancellation, Compaction, and Rewind](./_parts/sessions-runs-and-streaming/controls-and-rewind.md "eve:include")

## Use the client from TypeScript

`eve/client` wraps these routes in a typed client for scripts, server-to-server calls, tests, evals, and custom UIs. Start with the [Client SDK](/docs/guides/client) guide, which covers sending messages, session state, streaming, and per-turn `outputSchema` results.

## Read a session in process

Code inside the agent's deployment, such as a hook, tool, schedule, or channel route, can read, end, or prewarm sessions by ID with `sessions` from `eve/server`. It runs in process and needs no deployment URL, credentials, or HTTP round trip:

```ts
import { sessions } from "eve/server";

const events = sessions.attach(sessionId).stream({ startIndex, follow: false });

for await (const event of events) {
  await saveEvent(sessionId, event.meta.position, event);
}
```

`sessions.attach(sessionId)` returns a read-only `SessionReader` with `agent(target)` (`SubagentReadable`) for streaming local descendant subagents. Pass a `child.opened` event or descendant session ID to `session.agent(target)` (available on both `sessions.attach()` and `Session` handles) to get a read-only `ChildSessionReader` that verifies local lineage before streaming and supports nested `.agent(...)` traversal. `stream()` takes `SessionStreamOptions` from `eve/sessions`: `startIndex` (a line position; negative values count back from the tail), `follow`, and `signal`. Client readers also accept `reconnect: false` or a `ReconnectOptions` object from `eve/client`. With `follow: false`, the read ends at the recorded tail observed when it opens. Otherwise it follows new events until the stream closes or the signal aborts. Key stored events on [`meta.position`](#positions), which stays stable across reads.

A read sees only recorded events. A hook runs after its line is written, so a bounded read there includes the event that triggered it.

`sessions.end(sessionId, options?)` retires an active or [stranded](./execution-model-and-durability#stranded-sessions) session without creating a replacement and returns a `Delivery`. Pass `{ auth, reason }` using `SessionEndOptions` from `eve/server`. It throws `SessionNotActiveError` (from `eve/sessions`) when the session is not active.

`sessions.prewarm(sessionId)` prepares an idle session to move onto the current deployment without starting a model turn. It returns a `PrewarmSessionResult` whose `status` is `"ready"`, `"accepted"`, `"unsupported"`, or `"no_active_session"`.

`sessions.emitData(sessionId, kind, value, options?)` appends a session-scoped `data.emitted` event to an active session's stream by ID without waiting behind an in-flight model step. Pass `{ id }` via `SessionEmitDataOptions` from `eve/server` to reconcile updates in place. It throws `SessionNotActiveError` (from `eve/sessions`) when the session is not active.

`sessions` operates on any session ID without channel auth, so check that a caller may read, end, prewarm, or emit data to a session before passing an ID from a request. It's available only in code that runs inside the eve server.

## Inspect the agent over HTTP

`GET /eve/v1/info` returns agent-info version 5, a JSON snapshot of the effective compiled agent:

```bash
curl http://127.0.0.1:2000/eve/v1/info
```

The snapshot reports:

- the selected config;
- active tools, instructions, memory slots, skills, channels, schedules, sandbox, connections, hooks, and instrumentation, each with its source;
- dynamic resolvers, separately from their session-specific output;
- local and remote agents, in separate collections;
- prepared built-in effects;
- shadowed or disabled source diagnostics.

Memory tool wrappers include their selected memory-source dependency, and channel routes appear in the order the HTTP host uses. Static instructions are an ordered array of entries with `content` and `role`. The sandbox's opaque `revisionHash` identifies its compiler-discovered environment inputs.

The payload includes authored text and server paths, so the route serves only operator callers: `service` and `runtime` callers, and, when the channel's auth includes `localDev()`, callers it admits on a development server. Any other caller the channel admits, such as a `user` or `anonymous` caller, gets `403` with `{ "code": "info_forbidden", "ok": false }` and an `error` message. To give another credential access, return `principalType: "service"` or `allowAgentInfo: true` from its authenticator. See [Agent info access](../guides/auth-and-route-protection#agent-info-access).

The version changes only when the shape breaks. A server can add fields and enum values within a version, so ignore unknown fields and handle unknown enum values. `kind` discriminants, such as an owner's, a model endpoint's, or a module's backing `kind`, are closed: a new variant comes with a new version.

The info route belongs to the selected `channels/eve.ts` source and checks its auth policy before the operator check. Replacing or disabling that source replaces or removes the info route too. Without an authored source, eve uses the default auth chain `[vercelOidc(), localDev(), placeholderAuth()]`. A Vercel OIDC bearer takes precedence, and `localDev()` accepts requests to an `eve dev` or `vercel dev` server. Everything else is rejected. A deployed Vercel target requires a valid OIDC bearer, with a same-project bypass for in-deployment callers. See [auth & route protection](../guides/auth-and-route-protection).

## Dispatch order

Each new event line goes through these stages in order:

1. **Write**: the line is written to the stream.
2. **Channel handler**: the channel's event handler runs for each event and can update adapter state. eve then re-evaluates the channel's `metadata(state)`. Work a handler passes to `ctx.waitUntil()` continues in the background, and eve waits for it, for up to 30 seconds, before the step that ran the handler ends. See [Run platform calls in the background](../channels/custom#run-platform-calls-in-the-background).
3. **Hooks**: authored [hooks](../guides/hooks) subscribed to each event fire.
4. **Intents**: eve acts on cancellation requests from `ctx.cancel()` and session retirement requests from `ctx.end()`.

Before the next model call, eve evaluates [dynamic values](../guides/dynamic-capabilities) from `defineDynamic`. Hooks and dynamic values read the current `ctx.channel.metadata`.

Channels and hooks observe what was written and can't change it.

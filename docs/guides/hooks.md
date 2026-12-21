---
title: "Hooks"
description: "Subscribe to runtime stream events from agent/hooks/."
related:
  - /docs/tools
  - /docs/concepts/context-control
  - /docs/reference/typescript-api
  - /docs/concepts/sessions-runs-and-streaming
---

A hook runs your code after the agent records an event on its session stream, such as a session starting or a turn ending. Each hook is a file under `agent/hooks/`. Use hooks for audit logs, metrics and alerts, or copying sessions and messages to your own database. A hook sees events from every channel; to handle one channel's events, see [Scope side effects to a channel](#scope-side-effects-to-a-channel).

## Define a hook

```ts title="agent/hooks/audit.ts"
import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    async "session.started"(_event, ctx) {
      console.info("session started", { sessionId: ctx.session.id });
    },
    async "content.completed"(event) {
      if (event.data.phase !== "reply" || event.data.kind !== "text") return;
      console.info("reply part", { length: String(event.data.value ?? "").length });
    },
  },
});
```

The hook's name is its path without the extension: `agent/hooks/audit.ts` is `"audit"`, and `agent/hooks/auth/load-profile.ts` is `"auth/load-profile"`. `defineHook`, `HookDefinition`, and `HookContext` come from `eve/hooks`.

The `events` map keys each handler by event type, and `*` matches every hookable fact. Almost every event in [Sessions, runs and streaming](../concepts/sessions-runs-and-streaming) works as a named key—such as `session.started`, `turn.settled`, `content.completed`, and `call.settled`. `data.emitted` never triggers hooks (including `*`), and `child.sent` is not available as a named hook key (though `*` still receives it). Progress events (`content.delta`, `call.input`, and `call.progress`) reach only handlers keyed on their exact type, never `*`.

`session.ended` reaches hooks only when a turn fails in a way that ends the session: a model call fails terminally, model selection fails, or a session reaches its [usage limit](/docs/agent-config#runtime-limits) with `onExceed: "fail"` or without being able to prompt for input. When a hook calls [`ctx.end()`](#end-the-session-from-a-hook), or the session expires, is reset or closed, or its workflow fails, eve records `session.ended` on the stream and, when it can restore the session, delivers it to channel handlers and [instrumentation](../observability/instrumentation), but hooks don't run: the ending session may not restore, and no turn remains to run your code in. Ending a [stranded session](../concepts/execution-model-and-durability#stranded-sessions) runs none of your code, so only the stream records its `session.ended`. Recording `session.ended` on either path is best effort. To observe every session end, read the session stream.

Handlers can call external services, [cancel the running turn](#cancel-the-running-turn-from-a-hook), [continue a finished turn](#continue-a-turn-from-a-hook), [end the session](#end-the-session-from-a-hook), and [emit custom data events](#emit-custom-data-events). They can't add text to the model's context. To add model context at runtime, use `defineDynamic` and `defineInstructions` in `agent/instructions/`.

Import the SDK clients that a handler calls inside the handler, not at the top of the file. See [Keep the bundle small](/docs/guides/deployment#keep-the-bundle-small).

## Hook structure and context

Every handler receives a `HookContext`, which includes the shared [session context](./session-context) helpers. `HookContext<K>` is keyed by the handler's event key. Only `turn.settled` and `*` handlers get `continue`, so type a helper that calls it as `HookContext<"turn.settled">`:

```ts
type HookContext<K extends HookEventKey = HookEventKey> = HookBaseContext &
  (K extends "turn.settled" | "*" ? HookContinue : {});

interface HookContinue {
  continue(message: MessageContent, options?: HookContinueOptions): HookContinueResult;
}

interface HookBaseContext extends SessionContext {
  readonly agent: { readonly name: string; readonly nodeId?: string };
  readonly channel: {
    readonly kind: InstrumentationChannelKind;
    readonly continuationToken?: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  };
  readonly conversation?: ConversationContext;
  /** Where the event sits on the stream: its line, and its index in that line. */
  readonly position: { readonly line: number; readonly index: number };
  /** Immutable session snapshot as of the whole commit the event is in. */
  readonly view: SessionView;
  readonly turn: DynamicTurn | null;
  readonly parentSessionId?: string;
  readonly now: Date;
  readonly occurrence: { readonly idempotencyKey: string; readonly abortSignal: AbortSignal };
  readonly memo: Memo;
  cancel(reason?: string): void;
  end(reason?: string): void;
  emitData(kind: string, value: JsonValue, options?: EmitDataOptions): void;
}
```

- `ctx.turn` is the latest turn, including one that ended, or `null` before the first turn.
- `ctx.now` is the time eve recorded the event.
- `ctx.memo(key, fn)` follows the [dynamic-value memo rules](./dynamic-capabilities#memo-rules).
- `ctx.view` is a read-only snapshot of the session, taken with the event. Read what changed from the event; for session state, use selectors from `eve/events` on `ctx.view` instead of reconstructing it yourself. On `call.settled`, `call(ctx.view, event.data.callId)` returns the call's name, kind, input, output, and state. See [Session views & selectors](/docs/concepts/session-views-and-selectors).
- Hooks don't receive the assembled conversation history.

For `task.started`, `task.ended`, and `child.opened`, `ctx.session.id` is the session that started the task or opened the child session, even when the event arrives between turns. These hooks can call `ctx.getSandbox()` on that session, and their state and sandbox changes carry into its next turn.

eve stops an idle session's sandbox on its own, without starting it to stop it. Set `idleTimeoutMs` on the sandbox environment to choose when; see [Stop an idle sandbox](/docs/sandbox#stop-an-idle-sandbox).

### Narrowing tool results

`toolResultFrom` from `eve/tools` checks whether a finished call came from a specific authored tool or MCP or OpenAPI connection, and returns its typed output. Pass it the result of `call(ctx.view, callId)`:

```ts
import { defineHook } from "eve/hooks";
import { toolResultFrom } from "eve/tools";
import { call } from "eve/events";
import getWeather from "../tools/get-weather";
import linear from "../connections/linear";

export default defineHook({
  events: {
    "call.settled"(event, ctx) {
      const observed = call(ctx.view, event.data.callId);

      // Authored tool: output is typed as the tool's return type
      const weather = toolResultFrom(observed, getWeather);
      if (weather) {
        console.log(weather.output.temperature);
      }

      // Connection: output is unknown, toolName is qualified
      const linearResult = toolResultFrom(observed, linear);
      if (linearResult) {
        console.log(linearResult.connectionToolName, linearResult.output);
      }
    },
  },
});
```

| Call                            | `toolResultFrom` returns                                                       |
| ------------------------------- | ------------------------------------------------------------------------------ |
| Doesn't match, or didn't finish | `undefined`                                                                    |
| Authored tool                   | `{ output, toolName, callId }`, with `output` typed as the tool's `TOutput`    |
| Connection                      | `{ output, toolName, connectionToolName, callId }`, with `output` as `unknown` |

`toolResultFrom` matches by tool definition, not name, so it also works for tools from a mounted extension and for a tool object returned by `defineDynamic` when that name maps to one definition. Import an extension tool from its `./tools` export:

```ts
import { search } from "@acme/crm/tools";
import { call } from "eve/events";

// inside "call.settled":
const crmSearch = toolResultFrom(call(ctx.view, event.data.callId), search); // typed; matches crm__search
```

When one definition is mounted under several names, such as when a subagent re-exports an extension tool, `toolResultFrom` matches all of them.

### Persist events to your own database

`ctx.position` is the event's place on the stream. A position never changes, so `(session, line, index)` works as a primary key for an events table:

```ts title="agent/hooks/persist.ts"
import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    async "*"(event, ctx) {
      await db.query(
        `insert into agent_events (session_id, line, index, type, data)
         values ($1, $2, $3, $4, $5)
         on conflict (session_id, line, index) do nothing`,
        [ctx.session.id, ctx.position.line, ctx.position.index, event.type, event.data],
      );
    },
  },
});
```

Reading the stream again yields the same positions, so the key removes duplicates. After an interruption, eve doesn't run hooks again for events it already published. Some handlers for an event may have run and others not, so effects are not exactly-once.

Pass `ctx.occurrence.idempotencyKey`, which identifies this handler's run for this event, to services that support idempotency. For one effect per turn or call, key on `turnId` or `callId` instead. An effect such as one alert per session needs state you store yourself. `ctx.memo` caches lookups, not records of effects, and a deployment change can discard it.

See [Positions](../concepts/sessions-runs-and-streaming#positions) for the full contract.

## Execution order

eve handles each recorded line of the stream in this order:

1. Write. The line is saved to the session stream.
2. Channel. The channel's handler runs for each event.
3. Hooks. Typed handlers run first, then `*` handlers. Return values are ignored.
4. Hook actions. Requests from `ctx.cancel()` and `ctx.end()` take effect after the handlers return.

Hooks run after the line is saved, so a hook that throws can't corrupt the stream. [Dynamic functions](./dynamic-capabilities) don't subscribe to events; they run before each model call.

The turn waits for a line's hooks before it continues. A `turn.started` hook finishes before the turn's first model call, so [state](../concepts/state) it writes is what the turn's dynamic functions, tools, and [OpenTelemetry `runtimeContext`](../observability/otel#add-runtime-context) read. This lets a hook decide something once per turn, such as a model rollout keyed on the session, and every model call of the turn use it:

```ts title="agent/lib/turn-model.ts"
import { defineState } from "eve/context";

export const turnModel = defineState("my-agent.turn-model", () => "openai/gpt-5.4-mini");
```

```ts title="agent/hooks/choose-model.ts"
import { defineHook } from "eve/hooks";
import { modelForSession } from "../lib/rollout";
import { turnModel } from "../lib/turn-model";

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const model = await modelForSession(ctx.session.id);
      turnModel.update(() => model);
    },
  },
});
```

```ts title="agent/agent.ts"
import { defineAgent, defineDynamic } from "eve";
import { turnModel } from "./lib/turn-model";

export default defineAgent({
  model: defineDynamic(() => turnModel.get()),
});
```

A message that steers a running turn doesn't start a new turn, so the hook doesn't run again until the next one.

## What happens when a hook throws

An unhandled error fails the running turn before its next model call, or when the turn would end. Between turns, eve only logs the error. Catch errors from optional audit or metrics work if the turn should continue. To stop without a failure, call [`ctx.cancel(reason?)`](#cancel-the-running-turn-from-a-hook) or [`ctx.end(reason?)`](#end-the-session-from-a-hook).

eve doesn't retry a failed hook or undo the state changes and side effects it made before the error. Handle retries or compensation inside the hook. Runtime failures outside the handler, such as context setup or saving state, still propagate.

[Cancel Turns, Scope to Channels, Continue Turns, and End Sessions](./_parts/hooks/turn-and-channel-patterns.md "eve:include")

## Subagent isolation

A subagent can have its own `agent/hooks/` directory. Its hooks run only for the subagent's turns and see only its context. Parent hooks don't run for subagent turns.

A subagent's approvals, questions, and sign-ins appear on the parent stream as the parent's own `interaction.opened` events. Parent hooks see them with the parent's session, agent, and channel context. In a relayed request:

- `subject` names the parent call that waits on it.
- `origin` names the child session and request, and `origin.call` names the child's call.

While the parent's turn waits on that child, the relayed request makes it wait for the person too. When the child's request ends, the parent stream records `interaction.settled`.

## Emit custom data events

Call `ctx.emitData(kind, value, options?)` from a hook or tool — or `session.emitData(kind, value, options?)` / `sessions.emitData(sessionId, kind, value, options?)` from `eve/server` — to append app-defined structured data onto the session stream:

```ts title="agent/hooks/title.ts"
import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    "delivery.consumed"(_event, ctx) {
      ctx.emitData("session-title", { title: "Billing investigation" }, { id: "current" });
    },
  },
});
```

- Pass `{ id }` to reconcile updates in place by `(scope, kind, id)` so reconnecting clients read the latest value from `latestData(view, kind)` or `data(view, { kind?, turnId? })` (from `eve/events`), while live subscribers receive each update via `useEveAgent({ onData })`.
- Delivery/session hooks default to session scope, tools and in-turn hooks default to turn scope (and project items inline into `EveMessage.parts` as `{ type: "data", kind, id?, value }`), and server session handles (`session.emitData` / `sessions.emitData`) always emit session-scoped data. In hooks and tools, pass `{ scope: "session" | "turn" }` to override.
- Custom data events (`data.emitted`) never trigger authored hooks, including `*` handlers.

## Hook vs tool vs provider

| Need                                            | Use                                            |
| ----------------------------------------------- | ---------------------------------------------- |
| Watch runtime events (audit, metrics, alerting) | `events.<type>` (or a channel handler)         |
| Start the next turn after one finishes          | `ctx.continue()` from `events["turn.settled"]` |
| Permanently retire the session                  | `ctx.end()` from any event handler             |
| Give the model structured input on demand       | a tool                                         |
| Add model context at runtime                    | `defineDynamic` with `defineInstructions`      |
| Subscribe to platform-specific events           | a channel handler                              |

Hooks and channel event handlers have the same shape. When both handle an event, both run.

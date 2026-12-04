---
issue: https://github.com/vercel/eve/pull/7340
status: in-progress
last_updated: "2026-12-04"
---

# Custom Data Events

## Summary

Applications built on eve often need to stream app-defined structured data to clients alongside a session — for example, a session title generated from a `delivery.consumed` hook or background job, a turn preamble, or transient investigation progress from a tool. Today clients must poll out-of-band endpoints because the session stream has no app-defined data primitive.

This plan adds typed, opt-in custom data events on top of eve's existing session stream without bumping the stream version or opening the wire `family.verb` union.

## Wire format

Two records are added to the closed `family.verb` union under a new `"data"` family:

- **Durable (`CommitLine`)**: `data.emitted` (`role: "record"`, same role as `usage.recorded`)
  ```ts
  {
    type: "data.emitted",
    scope?: { turnId?, taskId?, runId?, changeId? },
    data: { kind: string, id?: string, value: JsonValue }
  }
  ```
- **Transient (`ProgressLine`)**: `data.progress`
  ```ts
  {
    type: "data.progress",
    scope?: { turnId?, taskId?, runId?, changeId? },
    data: { kind: string, id?: string, value: JsonValue }
  }
  ```

Both are constructed exclusively by the kernel (`harness/session-machine/data.ts`), which validates that `kind` is a non-empty string, `value` is JSON-serializable within the payload byte cap, and stamps the active `Scope`.

### Projection and reconciliation

- `data.emitted` folds into `SessionView.data`. When `id` is provided, it reconciles latest-wins by `(scope?.turnId, kind, id)`; when `id` is omitted, it appends.
- Turn-scoped `data.emitted` (where `scope?.turnId` is set) also projects inline as a `{ type: "data", kind, id?, value, stepIndex? }` part on `EveMessage.parts`, reconciling in place when `id` matches. Session-scoped `data.emitted` (no `turnId`) stays in `SessionView` only.
- `data.progress` is never folded into `SessionView` or `EveMessage.parts`; it surfaces only through live `onData` callbacks.
- Neither `data.emitted` nor `data.progress` is included in `HookEventMap` or dispatched to authored `*` hooks, preventing hook recursion.

## Authoring API

### Server-side emission

All three server emitters share `EmitDataOptions = { id?: string; transient?: boolean }`:

1. **Hooks (`HookBaseContext.emitData`)**: `ctx.emitData(kind, value, options?)`. Buffered while the hook runs and committed after the hook settles, inheriting `scope` from the triggering event (`delivery.consumed` emits session-scoped data; in-turn events emit turn-scoped data).
2. **Tools (`ToolContext.emitData`)**: `ctx.emitData(kind, value, options?)`. Streams during tool execution with the active turn scope.
3. **Server session handles (`Session.emitData` and `eve/server` `sessions.emitData`)**: `await session.emitData(kind, value, options?)` and `await sessions.emitData(sessionId, kind, value, options?)`. Delivers a server-only command to the active session so background jobs, schedules, and routes running alongside a turn can append session-scoped data without blocking hooks. Browser `ClientSession` does not expose `emitData`.

### Client consumption

- **Type map**: Optional generic `TData extends AppDataMap = AppDataMap` on `useEveAgent<TData>` (React, Vue, Solid, Svelte), `SessionStore`, and selectors for autocomplete and discriminated narrowing by `kind`.
- **Live callback**: `onData?: (data: CustomDataEvent<TData>) => void` on `SessionStoreCallbacks` and `useEveAgent` options. Fires only for live events (never catch-up replay), covering both `data.emitted` (`transient: false`) and `data.progress` (`transient: true`).
- **Projection selectors**: `latestData(view, kind)`, `sessionData(view, kind?)`, and `turnData(view, turnId, kind?)` for durable `data.emitted` state that survives reload and reconnect.

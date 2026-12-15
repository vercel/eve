---
issue: https://github.com/vercel/eve/pull/7340
status: in-progress
last_updated: "2026-12-04"
---

# Custom Data Events

## Summary

Applications built on eve often need to stream app-defined structured data to clients alongside a session — for example, a session title generated from a `delivery.consumed` hook or background job, a turn preamble, or investigation status updates from a tool. Today clients must poll out-of-band endpoints because the session stream has no app-defined data primitive.

This plan adds typed, opt-in custom data events on top of eve's existing session stream without bumping the stream version or opening the wire `family.verb` union.

## Wire format

One `"record"`-role fact is added to the closed `family.verb` union under a new `"data"` family:

```ts
{
  type: "data.emitted",
  scope?: { turnId?, taskId?, runId?, changeId? },
  data: { kind: string, id?: string, value: JsonValue }
}
```

It is constructed exclusively by the kernel (`harness/session-machine/data.ts`), which validates that `kind` is a non-empty string, `value` is JSON-serializable within the payload byte cap, and stamps the active `Scope`.

### Projection and reconciliation

- `data.emitted` folds into `SessionView.data`. When `id` is provided, it reconciles latest-wins by `(scope?.turnId, kind, id)`; when `id` is omitted, it appends.
- Turn-scoped `data.emitted` (where `scope?.turnId` is set) also projects inline as a `{ type: "data", kind, id?, value, stepIndex? }` part on `EveMessage.parts`, reconciling in place when `id` matches. Session-scoped `data.emitted` (no `turnId`) stays in `SessionView` only.
- Under `retention: "operational"`, `prune()` trims past-turn data rows, unkeyed session rows, and oversized payloads so durable runtime checkpoints stay bounded.
- `data.emitted` is excluded from `HookEventMap` and never dispatched to authored `*` hooks, preventing hook recursion.

## Authoring API

### Server-side emission

All three server emitters share `EmitDataOptions = { id?: string; scope?: "session" | "turn" }`:

1. **Hooks (`HookBaseContext.emitData`)**: `ctx.emitData(kind, value, options?)`. Buffered while the hook runs and committed after the hook settles. Defaults to session scope on `delivery.*` / `session.*` hooks and turn scope on in-turn hooks; no-op on `session.ended`.
2. **Tools (`ToolContext.emitData`)**: `ctx.emitData(kind, value, options?)`. Streams during tool execution, defaulting to the active turn scope.
3. **Server session handles (`Session.emitData` and `eve/server` `sessions.emitData`)**: `await session.emitData(kind, value, { id? })` and `await sessions.emitData(sessionId, kind, value, { id? })`. Always session-scoped; once the session has opened (`session.started` written), appends an `outOfBand: true` `data.emitted` commit line straight to the session stream without waiting behind an in-flight model step (falling back to the session inbox if called before `session.started`). Orphan reconciliation on step retries skips `outOfBand: true` lines so out-of-band writes never shift step line positions. Browser `ClientSession` does not expose `emitData`.

### Client consumption

- **Type map**: Optional generic `TData extends AppDataMap = AppDataMap` on `useEveAgent<TData>` (React, Vue, Solid, Svelte), `SessionStore`, and selectors for autocomplete and discriminated narrowing by `kind`.
- **Live callback**: `onData?: (data: CustomDataEvent<TData>) => void` on `SessionStoreCallbacks` and `useEveAgent` options. Fires only for live `data.emitted` events (never catch-up replay).
- **Projection selectors (`eve/events`)**: `latestData(view, kind)` and `data(view, { kind?, turnId? })` for durable `data.emitted` state that survives reload and reconnect.

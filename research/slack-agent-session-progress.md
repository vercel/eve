---
issue: "#7982"
status: implemented
last_updated: "2026-12-17"
---

# Slack Agent Session progress UX

## Summary

Slack apps using Agent Sessions (`features.agent_view`) display only Slack's fixed `"Working..."`
indicator and native Stop button while a session is `processing`. Slack's compatibility bridge maps
any non-empty `assistant.threads.setStatus` call to `processing` and ignores custom loading copy.

This plan makes responsive progress under Slack Agent Sessions first-class in `slackChannel()` with
a minimal, additive API:

1. **Coalesced `chat.update` + `Retry-After` on task cards** (automatic, zero config).
2. **Opt-in native Slack streaming** (`streaming` on `slackChannel()`) combining `task_update` /
   `plan_update` chunks and `markdown_text` reply chunks in one unified message, with automatic
   fallback to `chat.postMessage` + `chat.update`.
3. **Explicit task-card withdrawal** (`{ action: "delete" }`) and **monotonic `deferred` origin**
   on `TaskCard`, keeping `null` safe and `next(card)` backward-compatible.
4. **Exported event-delivery classification** (`isEventDelivery`) from `eve/events`.
5. **Agent Session hygiene & `workflow()` task visibility**: stop redundant
   `assistant.threads.setStatus` writes once `agents.sessions.setStatus` succeeds, expose
   `thread.setTitle()` and opt-in `sessionTitle` support on Agent Sessions, and surface background
   tasks spawned inside `workflow()` programs on `TaskCard`.

## Authoring API

### Native streaming

```ts title="agent/channels/slack.ts"
import { slackChannel } from "eve/channels/slack";

export default slackChannel({
  streaming: true, // defaults to { taskDisplayMode: "plan" }
  // or: streaming: { taskDisplayMode: "timeline", text: true }
});
```

- `SlackTaskDisplayMode = "plan" | "timeline"`
- `SlackStreamingOption = boolean | { readonly taskDisplayMode?: SlackTaskDisplayMode; readonly text?: boolean }`
- `SlackChannelConfig.streaming?: SlackStreamingOption` (defaults to `false`)
- Speculative raw `content.delta` text streaming defaults to `true` when no custom renderer handles
  `content.completed`, and `false` when one does (protecting reply redaction/replacement while still
  streaming task progress and delivering the canonical reply in `chat.stopStream`); pass `text: true`
  to opt into raw text deltas alongside a `content.completed` renderer, or `text: false` for
  task-progress-only streaming.

Apps keep authoring `renderers[].taskCard` once using standard `plan` / `task_card` Block Kit
blocks. When `streaming` is enabled, `eve` projects those blocks into diffed `plan_update` and
`task_update` chunks inside the turn's stream and falls back cleanly to `chat.postMessage` +
`chat.update` when Slack's streaming constraints apply.

### Task-card withdrawal & quiet-turn visibility

```ts title="agent/channels/slack.ts"
import { deliveries, isEventDelivery, reply } from "eve/events";
import { defineSlackRenderer, slackChannel } from "eve/channels/slack";

const progress = defineSlackRenderer({
  taskCard(card, next) {
    const turnDeliveries = deliveries(card.view, { turnId: card.turnId });
    if (turnDeliveries.length > 0 && turnDeliveries.every(isEventDelivery)) return null;
    if (card.deferred) return next(card);
    if (card.state === "finished" && reply(card.view, card.turnId).length === 0) {
      return { action: "delete" };
    }
    return next(card);
  },
});

export default slackChannel({ streaming: true, renderers: [progress] });
```

- `SlackDeleteTaskCard = { readonly action: "delete" }`
- `SlackTaskCardResult = SlackCardMessage | SlackDeleteTaskCard | null`
- `SlackRenderer.taskCard`: `(card: TaskCard, next: (card: TaskCard) => SlackCardMessage | null) => SlackTaskCardResult`
  (`next` keeps `SlackCardMessage | null` so existing renderers remain type-compatible; inner
  `{ action: "delete" }` propagates when an outer renderer passes through `null`.)
- `TaskCard.deferred?: boolean`: monotonic per turn—`true` whenever the turn started from a
  `status: "deferred"` message or an edit, never cleared when a tool call settles.

### Event-delivery classification (`eve/events`)

```ts
import { isEventDelivery } from "eve/events";
```

`isEventDelivery(delivery)` accepts a `DeliveryObservation`, `DeliveryAdmittedData`, or
`DeliverySource` and returns `true` when its channel is an unattended channel subscription or
MCP/connection event source.

### Agent Session title & rename

- `SlackThread.setTitle(title: string): Promise<void>` calls `agents.sessions.rename` (omitting
  `thread_ts` for code channels, truncating to 200 characters, deduplicating identical writes,
  deferring on `session_not_found`, and falling back to `assistant.threads.setTitle` when Agent
  Sessions is unsupported). Failures are logged and swallowed. Titles are visible to all channel
  members, and renaming a code channel also renames the channel.
- Returning `sessionTitle` from `onMessage` / `onAppMention` / `onDirectMessage` opts into setting
  the Slack Agent Session title (separate from internal workflow run `title`), passing it on
  `agents.sessions.setStatus` creation and falling back to `agents.sessions.rename` when the session
  already exists.

## Data flow & boundaries

```text
committed facts ──▶ taskCards(view, turnId, audience, { deferred })
                         │  (includes workflow() tasks where row.taskId !== undefined)
                         ▼
                renderers[].taskCard(card, next)
                    │                │
         { action: "delete" }   SlackCardMessage
                    │                │
                    ▼                ├── streaming off / fell back
           cancel pending +          │     ──▶ coalesced chat.postMessage / chat.update
           chat.delete(ts)           │         (immediate first post, ~2.5s trailing working,
                                     │          immediate blocked/finished, Retry-After)
                                     │
                                     └── streaming on
                                           ──▶ lazy chat.startStream (chunks mode)
                                               + diffed plan_update / task_update chunks
                                               + buffered markdown_text deltas (~400ms)
                                               + serialized chat.stopStream(session_status)
                                               (fallback at 9m, >11.5k chars, missing
                                                recipient, or unsupported stream error)
```

## Invariants

1. **Null stays safe.** Returning `null` from `taskCard` (or throwing, which `eve` catches) never
   deletes an already-posted card. Only `{ action: "delete" }` deletes a posted card.
2. **Ordered, rate-limited writes.** Task-card updates and stream chunks run through per-session
   serialized queues. Intermediate `working` `chat.update` writes coalesce on a trailing window and
   respect Slack's `Retry-After` header on HTTP 429. `blocked`, `finished`, card rotations, and
   withdrawals flush immediately.
3. **Details sent once per streamed task.** Slack concatenates repeated `task_update.details` for
   the same `id`; `eve` sends `details` at most once per `task_id` within a stream.
4. **Lazy stream opening & clean fallback.** Streams never open until the first visible task chunk
   or non-quiet text arrives. Turns approaching Slack's 10-minute cap (at 9 minutes), exceeding the
   12,000-character markdown limit, missing channel recipient fields, pausing for HITL, or
   receiving an unsupported error stop cleanly and fall back to `chat.postMessage` + `chat.update`
   / `postCompletedSlackReply` without dropping content.
5. **No redundant legacy status writes.** Once `agents.sessions.setStatus` returns `ok`, `eve`
   stops issuing `assistant.threads.setStatus` writes (including 75-second typing keepalives,
   post-card status restores, and redundant clears after native `chat.stopStream(active)`),
   remembering Agent Session capability on `agentSessionsSupported` while keeping per-turn
   `agentSessionStatus` scoped cleanly to the active turn. Legacy `assistant.threads.setStatus`
   remains the automatic fallback whenever Agent Sessions returns an unsupported or transient error.
6. **Zero leaked timers.** `adapter.close` cancels all pending status keepalive, task-card
   debounce, and stream flush timers.

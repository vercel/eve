---
issue: https://github.com/vercel/eve/issues/7371
status: in-progress
last_updated: "2026-12-04"
---

# Direct replies without a model call

## Summary

Hosts need to put literal text on a session's channel as the agent's reply: a human operator's
answer during takeover, a templated webhook notice, or a compliance disclosure. Today the only
ways are prompting the model to repeat text (slow, costly, and models paraphrase) or swapping in a
mock model with `defineDynamic`. This plan adds `Session.reply()`, which records and delivers the
text as a turn that never calls the model.

## Public API (`eve/sessions`)

```ts
import type { Session, SessionReplyOptions } from "eve/sessions";

const delivery = await attachSession(sessionId).reply(
  "Bob from support here: your refund went out today.",
  { auth: operatorAuth, idempotencyKey: `zendesk:${ticketEvent.id}` },
);
const { status, reply } = await delivery.result();
```

- `reply(text: string, options: SessionReplyOptions): Promise<Delivery>`, where
  `SessionReplyOptions` is `Pick<SessionSendOptions, "auth" | "idempotencyKey">`.
- `text` must be a nonempty string. Files and structured output are out of scope.
- Like `send()`, it throws `SessionNotActiveError` for a session that isn't active and never
  creates a session.

## Semantics

These settle the open questions on the issue:

- **Running turns.** A reply always queues: it waits for any running turn, including one paused
  on a person, to settle, and then runs as its own turn. It never steers, and the queue never
  coalesces it with another delivery, so the reply text can't merge into a person's message.
  A steering message that arrives later can still join the running turn ahead of it, as with any
  queued message.
- **Stream shape.** The turn records `delivery.admitted` with `reply: true` (plus the sender's
  principal and source), `turn.started` caused by that delivery, `delivery.consumed` with no
  user parts, one `content.completed` part (`kind: "text"`, `phase: "reply"`, `scope.turnId`, no
  `runId`), and `turn.settled` `completed`. There are no `model.*` or `usage.recorded` facts.
- **Telling it apart.** `reply: true` is explicit on the `delivery.admitted` fact, the delivery
  row, and `delivery(view, deliveryId)` from `eve/events`. A hook that gates turns, such as one
  that cancels while a person has taken over, checks it instead of inferring from empty `parts`
  or a missing `runId`.
- **History.** The text is appended to model history as an assistant message, so later turns
  see what the customer saw. Transcripts render it like any assistant reply.
- **Delivery.** Channels deliver it through their existing `content.completed` handling, so
  every channel posts it without changes. The channel's `deliver` hook is skipped for the
  reply, because the text isn't a person's input. The built-in channels skip their typing,
  status, or "working" activity on `turn.started` for a reply turn.
- **Hooks.** Hooks run on the turn's facts as usual. `ctx.cancel()` from `turn.started` or
  `delivery.consumed` stops the reply before it posts, and the turn settles `cancelled`.

```text
Session.reply(text)
  -> send command with reply: true, turnPolicy "queue"
  -> input queue: never steers, never coalesces
  -> turn step: skips channel deliver(); delivery.admitted reply: true,
     delivery.consumed with no parts
  -> kernel: sees the reply delivery row, opens the turn, appends assistant
     history, records the content.completed reply part, settles the turn
```

### Invariants

- The reply flag lives on the session command and the inbox delivery, never on a payload.
  Only `Session.reply()` sets it; `send()`, `deliver()`, and channel routes build commands field
  by field, so request bodies can't set it. The kernel reads it from the durable delivery row,
  not from step input a channel's `deliver` hook returned.
- A direct-reply turn makes zero model calls and records no usage.
- A session on a pre-0.45 legacy inbox rejects a reply instead of handing the text to the model
  as a person's message.

## Open questions

- A session whose owner still runs an older eve deployment doesn't know the flag and would
  treat the text as a person's message. Rejecting replies across that version skew needs a
  capability check at dispatch.

## Out of scope

- `ctx.reply()` on `HookContext`. Settling an in-flight turn with literal text from a hook
  needs its own cancel-and-reply semantics; it can reuse this turn shape later.
- `sessions.reply()` in `eve/server` for code outside channel routes.
- File parts and structured replies.

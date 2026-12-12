---
issue: https://github.com/vercel/eve/issues/7595
status: implemented
last_updated: "2026-12-10"
---

# Approval expiry

> **AI status:** Written entirely by AI; human review pending.

## Summary

A tool approval nobody answers keeps its turn paused for as long as the session lives. A session
never expires while a turn is open, and the only HITL timer, `RESPONSE_TTL_MS`, covers a response
that was already submitted and is waiting on its responder policy. Apps that need stale approvals
to settle on their own have to run their own timer and answer the request themselves.

This plan adds an opt-in deadline to an approval request. When it passes with no accepted answer,
eve settles the request as `expired`, denies the call, and continues the turn. The default stays
"no expiry".

## Authoring API

`ApprovalConfiguration` gains one optional field:

```ts
export default defineTool({
  approval: {
    request: always(),
    expiresAfterMs: 15 * 60_000,
  },
  // ...
});
```

- `expiresAfterMs` is a positive integer number of milliseconds. Load-time validation rejects any
  other value with a message that names the field.
- It applies to every request the tool's policy asks for. Connection tools accept the same field on
  their `approval` object.
- The function shorthand (`approval: always()`) has no expiry. A per-request override returned by
  the `request` policy is out of scope; the static field covers the reported need without widening
  `ApprovalStatus`.

## Observable semantics

| Moment                                  | Facts                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Request opens                           | `interaction.opened`, unchanged. The deadline is its line time plus `expiresAfterMs`.                                                |
| Deadline passes with no accepted answer | `interaction.settled` with `outcome: "expired"`, then `call.settled` `rejected` with `cause.interactionId`. Pending responses close. |
| Model reads the call                    | A `TOOL_EXECUTION_DENIED` result whose `approval.status` is `"expired"`.                                                             |
| Turn                                    | Continues in the same `turnId`, exactly as after a denial.                                                                           |
| Channels                                | Settled cards read `Expired` instead of `No longer needed`.                                                                          |

- An answer eve has already admitted wins over the deadline, even when the step that would expire
  the request runs late. A response still waiting on an `approval.response` policy does not hold
  the request open; it closes as `withdrawn` when the request expires.
- Each call has its own deadline. A batch can expire some approvals and keep waiting on others.
- Expiry is never remembered by `once()`.
- Deferred approvals (asked after a sibling workflow tool finishes) count from when they open, not
  from when the model called the tool.

## Boundaries and data flow

```
approvalRequest()            ApprovalAsk.expiresAfterMs ──► ApprovalHold.expiresAfterMs (turn state)
                                                                    │
interaction row.startedAt ──────────────────────────────────────────┤
                                                                    ▼
                                    approvalDeadline(view) = min(startedAt + expiresAfterMs)
                                       │                                   │
                     WaitFacts.requestDeadline                   TurnPause.wakeAt
                     sessionWait() → wakeAt                      host.until(wakeAt)
                     (fenced / core hosts park with it)          (Workflow and local hosts)
                                       │                                   │
                                       └──────────── next step ────────────┘
                                                        │
                                   settleHumanInput: expireApprovals(view, now)
                                   before settleApprovals
```

- **One home for the deadline.** It is derived from the hold's `expiresAfterMs` and the open
  interaction row's `startedAt`; nothing stores an absolute expiry separately.
- **Kernel stays pure.** `sessionWait()` only folds the precomputed `requestDeadline` into its
  `wakeAt`; the execution layer computes it from the view.
- **Durable wake.** Fenced and `@eve/core` hosts already persist `wakeAt` from a waiting outcome
  and wake the session when it is due. The Workflow and local hosts hold paused turns in
  `SessionExecution.resume()`, which now races the inbox against `host.until(wakeAt)` (a durable
  Workflow `sleep` in production) and runs one more step when it fires.
- **Settlement reuses existing facts.** The `expired` interaction outcome already exists in the
  protocol. The rejected `call.settled` fact and the model-facing tool result carry the same structured denial payload.

## Invariants

- A request with an admitted answer never expires, and is excluded from the deadline so the
  Workflow host cannot spin on a past `wakeAt`.
- Only open requests count; a settled or not-yet-opened request has no deadline.
- Expiry happens at most once per request because it settles the interaction.
- Sessions without `expiresAfterMs` see no change in facts, waits, or wakes.

## Not covered

- Subscription-action approvals built by connection event gates do not carry an expiry.
- Requests do not expose their deadline on `interaction.opened`, so channels cannot show a
  countdown. Adding `expiresAt` to `InteractionRequest` is an additive follow-up if needed.
- Relayed requests from subagents are owned by the child session, so the child's tool decides the
  expiry. This change adds no parent-side deadline and no relay-specific coverage.

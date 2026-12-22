---
issue: https://github.com/vercel/eve/issues/7595
status: implemented
last_updated: "2026-12-22"
---

# Interaction expiry (`limits.interactionTimeoutMs`)

> **AI status:** Written entirely by AI; human review pending.

## Summary

An unanswered human-in-the-loop prompt—a tool approval, `ask_question` / `ctx.ask()` question,
session usage budget prompt, or OAuth sign-in—keeps its turn paused for as long as the session
lives. `limits.sessionTimeoutMs` does not fire while a turn is open, so apps that need stale
prompts to settle on their own previously had to run external timers.

This plan introduces an interaction-wide expiry primitive: an opt-in agent default
`limits.interactionTimeoutMs` and a protocol-level `InteractionRequest.expiresAt` timestamp on
`interaction.opened`. When the deadline passes with no admitted answer, eve settles the
interaction as `expired` and resumes or ends the turn cleanly. The default remains no expiry.

## Authoring API

`AgentLimitsDefinition` gains one optional field alongside `sessionTimeoutMs`:

```ts
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    sessionTimeoutMs: 7 * 24 * 60 * 60_000,
    interactionTimeoutMs: 15 * 60_000,
  },
});
```

- `interactionTimeoutMs` is a positive integer number of milliseconds, or `false` to disable
  expiry (same validation as `sessionTimeoutMs`). Omitting it disables expiry.
- One setting covers every HITL interaction opened by the agent: `defineAgent({ approval })`,
  authored, built-in, extension, and connection tool approvals, `ask_question` / `ctx.ask()`,
  `budget` prompts, and `sign-in` requests.
- `InteractionRequest` exposes `readonly expiresAt?: string` (ISO-8601 timestamp) on
  `interaction.opened` so channels and custom frontends can render deadlines or countdowns.
- `ToolAnswer` and `AskQuestionOutput` add `{ status: "expired" }`.

## Observable semantics

| Kind       | When `now >= expiresAt` with no admitted answer                                                                                                                                                  | Turn behavior                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `approval` | `interaction.settled` (`outcome: "expired"`), `call.settled` (`rejected`), pending responses and responder sign-ins closed; model sees `TOOL_EXECUTION_DENIED` with `approval.status: "expired"` | Continues in the same turn                                                                                                                                                     |
| `question` | `interaction.settled` (`outcome: "expired"`); `ctx.ask()` and `ask_question` resolve with `{ status: "expired" }`                                                                                | Continues in the same turn                                                                                                                                                     |
| `budget`   | `interaction.settled` (`outcome: "expired"`), pending responses closed                                                                                                                           | Turn ends via `SessionLimitDeclinedError`                                                                                                                                      |
| `sign-in`  | `interaction.settled` (`outcome: "expired"`); honors earlier provider `signIn.expiresAt` if still in the future                                                                                  | Tool sign-ins fail waiting calls and continue; model sign-ins fail the turn without re-prompting and ask again next turn; responder sign-ins expire only that pending response |

- Channels render `outcome: "expired"` as `Expired` instead of `No longer needed`.
- An answer admitted before expiry always wins.
- Deferred approvals (waiting on sibling runtime work) stamp `expiresAt` when they actually open,
  not when the model emitted the call.
- Expiry is never remembered by `once()`.

## Boundaries and data flow

```
limits.interactionTimeoutMs ──► stamped as request.expiresAt on interaction.opened
                                                │
                         tables.interactions[id].request.expiresAt
                                     │                     │
                  kernel/wait.ts: sessionWait()     SessionExecution.resume()
                  earliestInteractionDeadline()     races host.until(wakeAt) on both
                  (pure kernel + fenced hosts)      "interaction" AND "calls" pauses
                                     │                     │
                                     └───── next wake ─────┘
                                               │
            approval / budget / sign-in: settled in HITL intake / calls expiry step
            question: settled in fenced durable-tools or Workflow control hook
```

- **One home for the deadline.** `InteractionRequest.expiresAt` on `interaction.opened` is the
  single source of truth for channels, `sessionWait()`, `inspectHooked()`, and host timers. No
  duplicate expiry fields live on `ApprovalAsk`, `ApprovalHold`, or `WaitFacts`.
- **Kernel stays pure.** `kernel/wait.ts` reads `tables.interactions` and `tables.responses`
  directly and folds the earliest open, unanswered deadline into `wakeAt` (or marks the session
  `runnable` once due).
- **Concurrent `CallWait` progress.** When open expiring interactions coexist with unfinished
  runtime work (e.g. a workflow tool asking `ctx.ask()` or a mixed step with both a running
  workflow call and an open approval), `SessionExecution.resume()` stays in `paused.on === "calls"`,
  keeps `CallWait` active, and races the interaction expiry timer alongside `CallWait` timers.

## Invariants

- An interaction with an admitted response never expires and is excluded from `wakeAt` so durable
  hosts never spin on a past timestamp.
- Only open interactions owned by the session (or its `workflowAsk` tool runs) contribute to its
  deadline; relayed subagent interactions expire in their owning child session.
- Sessions without `limits.interactionTimeoutMs` see no `expiresAt` stamped and no change in
  waits or wakes.

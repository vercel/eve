# `@eve/goals`

An eve extension for autonomous outcome goals with hard-rail budget, deadline, and stop enforcement plus composable `goal-intake` and `goal-swarm` skills.

## Tools

- `goal_create`: start a new autonomous goal with a budget cap, deadline, and idempotency `startKey`.
- `goal_stop`: halt a running goal immediately.
- `goal_complete`: mark a running goal complete after independent verification.
- `goal_update_budget`: update an active goal's USD budget cap mid-flight.

## Persistence & Enforcement

- Ships `@eve/goals/stores/libsql` (atomic `@libsql/client`-compatible store), `@eve/goals/stores/file` (local SQLite via `node:sqlite`), and `@eve/goals/stores/memory`, plus pluggable `GoalsHost`, `GoalStore`, `GoalEnforcement`, and `GoalTransport` interfaces from `@eve/goals/host`.
- When `goals()` is configured without `libsql`, `store`, or `dir`, it falls back to the in-memory store (non-durable across process restarts); pass `libsql` or `dir` for durable atomic spend, idempotency, session bindings, and stop accounting.
- Budget enforcement is fail-closed on unmetered usage: if a bound worker session emits a `usage.recorded` fact with non-zero tokens and no `costUsd` (for example from a provider without cost metadata), the hook cancels the turn and halts the goal as `failed` (`unmetered_usage`).
- Spend accounting is post-call: concurrent workers may overshoot while in-flight, and if a worker's accounting write fails during a store outage, same-session restarts fail closed immediately while the 10-minute in-flight grace window allows new requests from other workers before an abandoned call halts the goal (a single silent live model call exceeding 10 minutes without a retry or settlement hits the same cutoff).

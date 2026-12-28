# `@eve/goals`

An eve extension for autonomous outcome goals with hard-rail budget, deadline, and stop enforcement plus composable `goal-intake` and `goal-swarm` skills.

## Tools

- `goal_create`: start a new autonomous goal with a budget cap, deadline, and idempotency `startKey`.
- `goal_stop`: halt a running goal immediately.
- `goal_complete`: mark a running goal complete after independent verification.
- `goal_update_budget`: update an active goal's USD budget cap mid-flight.

## Persistence

Ships zero-config local stores (`@eve/goals/stores/memory` and `@eve/goals/stores/file`) and pluggable `GoalsHost` / `GoalStore` interfaces (`@eve/goals/lib/host`).

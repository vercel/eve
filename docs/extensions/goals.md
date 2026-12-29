---
title: "Autonomous Goals"
description: "Enforce hard-rail budget caps, wall-clock deadlines, and stop controls for autonomous eve agent goals."
---

`@eve/goals` adds autonomous outcome goals to an eve agent. Mounting it registers four lifecycle tools (`goal_create`, `goal_stop`, `goal_complete`, and `goal_update_budget`), a runtime enforcement hook (`goal-hook`), and two composable skills (`goal-intake` and `goal-swarm`).

## Install and mount

Install `@eve/goals` in your agent project (`eve >= 1.19.0`, Node.js `>= 24`):

```bash
pnpm add @eve/goals
```

Add a mount file at `agent/extensions/goals.ts`:

```ts title="agent/extensions/goals.ts"
import goals from "@eve/goals";

export default goals({
  dir: ".eve/goals",
});
```

Mounting at `agent/extensions/goals.ts` adds these contributions under the `goals__` prefix:

| Contribution                | Kind  | Purpose                                                                                             |
| --------------------------- | ----- | --------------------------------------------------------------------------------------------------- |
| `goals__goal_create`        | Tool  | Start a running goal with a USD budget cap, optional timeout, repository, metric command, and key.  |
| `goals__goal_stop`          | Tool  | Halt a running goal immediately as `canceled`.                                                      |
| `goals__goal_complete`      | Tool  | Mark a running goal as `completed` after verification.                                              |
| `goals__goal_update_budget` | Tool  | Update an active goal's USD budget cap mid-flight.                                                  |
| `goals__goal-intake`        | Skill | Group related intent and interview the user for reach criteria, period, and budget before starting. |
| `goals__goal-swarm`         | Skill | Coordinate isolated experiment waves, independent verification, and failure triage.                 |

## Configuration and entry points

Pass one storage backend when mounting `goals(config)`:

- `libsql`: a `@libsql/client`-compatible client for durable, atomic multi-table spend and session accounting across hosts.
- `dir`: a local directory path for an embedded SQLite ledger via `node:sqlite`.
- `store` or `host`: a custom `GoalStore` or `GoalsHost` adapter for host-managed persistence and authorization.
- `board`: an optional `GoalTransport` adapter to publish goal kickoff and terminal lifecycle updates to a Board.

If `libsql`, `dir`, `store`, and `host` are all omitted, `@eve/goals` falls back to an in-memory store that does not persist across process restarts.

| Subpath                    | Exports                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `@eve/goals`               | Default export (`goals`) extension factory.                                                 |
| `@eve/goals/tools`         | `goalCreate`, `goalStop`, `goalComplete`, and `goalUpdateBudget` tool definitions.          |
| `@eve/goals/host`          | `createLocalGoalsHost` and `GoalsHost`, `GoalStore`, `GoalLedger`, `GoalEnforcement` types. |
| `@eve/goals/stores/libsql` | `createLibsqlGoalStore` and `LibsqlClient`.                                                 |
| `@eve/goals/stores/file`   | `createFileGoalStore` (local SQLite store).                                                 |
| `@eve/goals/stores/memory` | `createMemoryGoalStore` (in-memory store for tests and local runs).                         |

## Enforcement behavior

The runtime hook listens to `model.requested`, `model.retried`, `model.settled`, `turn.settled`, and `usage.recorded`:

- **Budget, deadline, and stop checks**: before each model call and after each usage record, bound worker sessions are canceled and ended when a goal is halted, past `deadlineAt`, or at or above `budgetUsdMicros`.
- **Creator session survival**: the conversation session that called `goal_create` is released from the goal binding on halt instead of being ended, so the human conversation continues.
- **Delegated subagent spend**: child subagent sessions inherit their parent's goal binding and are charged once on their own `usage.recorded` facts, while parent delegated roll-up facts are skipped to prevent double-charging.
- **Fail-closed accounting**: unmetered model usage (non-zero tokens without `costUsd`), ledger write failures, and enforcement read failures cancel work and persist a durable pending marker so subsequent worker requests remain blocked across restarts until the halt is recorded.

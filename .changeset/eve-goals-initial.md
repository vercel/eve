---
"@eve/goals": minor
"eve": minor
---

Add `@eve/goals` extension with hard-rail goal lifecycle tools (`goal_create`, `goal_stop`, `goal_complete`, `goal_update_budget`), budget/deadline/stop enforcement, and composable `goal-intake` and `goal-swarm` skills.

Attach `childSessionId` to delegated `usage.recorded` facts emitted by `eve` so extensions can deduplicate shared-ledger child roll-ups without guessing child session IDs from tool call IDs.

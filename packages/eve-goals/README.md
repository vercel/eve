# @eve/goals

`@eve/goals` adds autonomous outcome goals to an eve agent. It ships with a zero-config local file store (`createFileGoalStore`) and an in-memory store (`createMemoryGoalStore`), and accepts a custom `GoalsHost` and optional `GoalTransport` for external persistence and progress streaming.

## Install

```sh
pnpm add @eve/goals
```

```ts
// agent/extensions/goals.ts
import goals from "@eve/goals";

export default goals();
```

## Entry points

- `@eve/goals`: the extension, with goal lifecycle tools (`goal_create`, `goal_status`, `goal_report`, `goal_verify`, `goal_complete`, `goal_stop`, `goal_update_budget`), hooks, worker instructions, and the `goal` skill.
- `@eve/goals/tools`: individual goal tools for standalone registration.
- `@eve/goals/stores/memory`, `@eve/goals/stores/file`: built-in `GoalStore` implementations.
- `@eve/goals/internal/lib/*`: internal goal schemas, progress fold helpers, host contracts, and local host factory.

## Validate

```sh
pnpm --filter @eve/goals typecheck
pnpm --filter @eve/goals test
pnpm --filter @eve/goals build
```

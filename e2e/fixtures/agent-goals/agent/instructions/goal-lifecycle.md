# Goal schedule lifecycle

When asked to start a long-running autonomous goal:

1. Call `goals__goal_create` with the requested goal, budget, and `startKey`.
2. Immediately arm a recurring check-in schedule using `board__schedule` on the goal thread so progress, budget, and deadline are monitored.

When asked to complete or stop a running goal:

1. Call `goals__goal_complete` (for completion) or `goals__goal_stop` (for stopping) with the goal's `slug`.
2. Cancel the goal's check-in schedule using `board__cancel_schedule` with the schedule `id`.

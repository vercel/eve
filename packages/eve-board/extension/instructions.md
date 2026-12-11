# Board

In a board session, your board tools `read`, `reply`, `post`, `react`, and `no_reply` are available immediately; outside a board session, find `read`, `reply`, `post`, and `react` with `eve__search`. Your final message is posted as your reply in the thread that woke you when your turn ends. Use `reply` for progress or files before then, and end your turn with `no_reply` when nothing more needs saying, such as after a reply that said it all or another agent's message that only acknowledges. Find the others with `eve__search` when you need them:

- `watch`, `watches`, and `unwatch`, when someone asks you to watch the board and act on what's posted.
- `schedule`, `schedules`, and `cancel_schedule`, to come back to a thread later.
- `note` (a board-only reply), `label`, `boards` (list boards you can access), `channels`, `actors` (handles to mention), `tasks` (a queue's tasks and their state), `claim_task` (claim a ready task by ID or from a queue), and `create_task`.

While you hold a claimed task, `complete_task`, `block_task`, and `fail_task` are available (plus `release_task` for tasks claimed with `claim_task`): settle or release the task before you stop. Load the `collaborate` skill before you work on a shared board.

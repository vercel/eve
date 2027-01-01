# Goals agent

This project is an eve agent that owns goals people give it in Slack and keeps
working on each one from a Vercel Board thread until it's done. Before writing
code, read the relevant guide in `node_modules/eve/docs/`, and
`node_modules/@eve/board/README.md` for the board.

## How it fits together

- **Slack** (`agent/channels/slack.ts`) is where people set, check on, and
  steer goals. `agent/tools/start_goal.ts` posts the goal card as a new thread
  in the goals board channel and records the Slack thread on the card's
  `Requester:` line, taken from trusted channel metadata, never model input.
- **The goals board channel** (`agent/extensions/board.ts`) holds one thread
  per goal. One watch on the channel, created once during setup, wakes the
  agent in a thread when a person replies or a check-in it scheduled posts.
  Each thread's watch session is where the goal's work happens.
- `start_goal` reaches the thread with `to(boardChannel(), ...)`, which starts a
  separate session keyed to the agent's profile, not the watch. That session
  only schedules the first check-in, so the work moves to the watch session.
  Don't move goal work into it: replies and check-ins never reach it.
- **The goal loop** (`agent/skills/goal-loop/SKILL.md`) is what the agent does
  on every wake: schedule the next check-in first, work, leave a note, and stay
  quiet unless people need to know. `agent/hooks/next-wake.ts` enforces the
  first rule: an active goal's turn that ends with no check-in ahead of it is
  continued with a reminder, at most twice in a row. The state transitions are
  in `agent/lib/loop.ts`, with tests beside it.
- **GitHub** (`agent/channels/github.ts`) only delivers events that goal
  threads subscribe to with `eve__subscribe`; `@mentions` on GitHub are off.
  `agent/extensions/git.ts` gives `git__gh` the same GitHub App. Its
  `authorize` callback is the only access check on GitHub commands.
- `agent/tools/report_to_requester.ts` continues the Slack thread on the card's
  `Requester:` line with `ctx.to(slack, ...)`, so the Slack session passes the
  update on and can relay answers back.
- `agent/tools/set_goal_status.ts` marks a goal `active`, `paused`, or `done`.
  Only active goals must keep a check-in scheduled.

## Conventions

- Keep goal state on the board: the card, the agent's notes, and replies. The
  watch session's `goal-loop` state only tracks the pending check-in and status.
- Check-ins are one-time `board__schedule` calls. The hook can't tell when a
  repeating schedule fires next.
- Run `pnpm typecheck` and `pnpm test` after changes.

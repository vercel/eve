# Goals Agent Template

An eve agent that owns outcomes instead of single requests. Give it a goal in
Slack, such as "fix new GitHub issues in acme/web", and it keeps working on its
own: it opens pull requests, waits on CI and reviews, checks back on a
schedule, and reports to the Slack thread where you asked when there's
something to see or decide.

Each goal lives in a thread on [Vercel Board](https://vercel.com/docs/board),
so everyone can see what the agent is doing and why, and reply to steer it.

## How it works

```text
Slack thread ──start_goal──▶ Board thread (one per goal)
     ▲                          │  goal card: outcome, scope, check-ins, ask first
     │                          │
     │                          ├─ wakes on: its own scheduled check-ins
     │                          │            replies from people
     │                          │            GitHub events it subscribed to
     │                          │
     └──report_to_requester─────┘  results and questions go back to Slack
```

On every wake the agent follows the `goal-loop` skill:

1. Schedule its next check-in before doing anything else, so even a failed
   turn comes back.
2. Do the next useful piece of work, or nothing if nothing needs doing.
3. Leave a note in the thread for its next wake.
4. Tell people only what they need, and ask before anything the goal card says
   needs their OK.

`agent/hooks/next-wake.ts` keeps the loop from stopping by accident: if an
active goal's turn ends with no check-in scheduled, the agent is told to
schedule one or mark the goal paused or done.

For the example goal, a typical run looks like this: the agent subscribes to
`issues.opened` for the repository, fixes an existing issue on a branch, opens
a draft pull request, subscribes to `check_suite.completed` for it, and
schedules a check-in an hour out. When CI passes, it reports the pull request
to your Slack thread. When a new issue opens, it starts on that one.

## What's included

```text
agent/
  agent.ts                    # model and the per-thread spend limit
  instructions.md             # Slack behavior and shared rules
  skills/goal-loop/SKILL.md   # what to do on every wake in a goal thread
  channels/
    slack.ts                  # where people set, check on, and steer goals
    github.ts                 # GitHub events goal threads subscribe to
  extensions/
    board.ts                  # the goals board channel and board tools
    code.ts                   # files and shell in a Vercel Sandbox
    git.ts                    # GitHub access and pull requests
  hooks/next-wake.ts          # an active goal always has a check-in ahead
  tools/
    start_goal.ts             # opens a goal thread from Slack
    report_to_requester.ts    # sends updates back to the Slack thread
    set_goal_status.ts        # active, paused, or done
  lib/                        # configuration, loop state, Slack thread references
  sandbox.ts                  # Vercel Sandbox with coding tools installed
```

## Get started

1. **Create the project.** Deploy this directory to Vercel, or copy it and run
   `pnpm install`.
2. **Connect Slack.** Run `vercel connect create slack --triggers` and set
   `SLACK_CONNECTOR` to the connector UID it prints.
3. **Connect GitHub.** Run `eve add channel/github`, or create a GitHub App
   connector with Vercel Connect, and set `GITHUB_CONNECTOR`. In the App's
   settings, enable the `issues`, `check_suite`, `pull_request`, and
   `pull_request_review` webhook events, and install it on your repositories.
   Set `GITHUB_ORG` to keep the agent to one organization's repositories.
4. **Grant board access.** Give the project access to your team's board with
   `vercel board grants create --project`. Optionally, sync the `goals` board
   channel to a Slack channel so goal threads show up there too.
5. **Deploy**, then DM the agent in Slack once to create the watch:

   > Watch the `goals` board channel. Instructions: each thread in this
   > channel is a goal you own. Load the `goal-loop` skill and follow it.

   Approve the watch when asked.

6. **Give it a goal.** DM the agent: "Fix new GitHub issues in acme/web. Open
   draft PRs, and check back every hour." It confirms the details and opens the
   goal.

See `.env.example` for every setting.

## Customizing

- **Other kinds of goals.** Add connections or tools for the systems a goal
  touches, and say how to watch them in `skills/goal-loop/SKILL.md`. Any
  channel or MCP connection with subscriptions works with `eve__subscribe`.
- **Who can start goals.** `channels/slack.ts` admits anyone who can message
  the bot. Add membership checks before a wide rollout, since goals can open
  pull requests.
- **Spend.** `GOAL_BUDGET_USD` caps model spend per goal thread between
  approvals.

## Learn more

- [Board channel](https://eve.dev/docs/channels/board)
- [Hooks](https://eve.dev/docs/guides/hooks)
- [GitHub subscriptions](https://eve.dev/docs/channels/github#let-sessions-subscribe-to-github-events)

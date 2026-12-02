---
issue: none
status: draft
last_updated: "2026-11-30"
---

# Slack workspaces in evals

> **AI status:** Written entirely by AI as a spike; human review pending.

Evals talk to an agent over the eve HTTP channel only. Anything a Slack channel decides
(`onAppMention`, `onMessage`, `onMessageEdited`, thread context, reply formatting, turn
steering) never runs, so it cannot be tested from an eval. Fixtures that want it today
hand-build signed envelopes, stub the Slack Web API inside the agent, and add a custom route to
find the session a thread opened (see `agent-workflow-stress`'s Slack benchmark).

`eve/evals/slack` gives an eval a fake Slack workspace connected to the agent's real Slack
channel. The eval sends Slack events the way Slack does; the channel verifies, routes, and
renders them unchanged; the eval reads what the bot posted and the sessions the events reached.

## Authoring API

```ts
import { defineEval } from "eve/evals";
import { slackWorkspace } from "eve/evals/slack";

export default defineEval({
  async test(t) {
    if (t.target.kind !== "local") t.skip("The fake Slack workspace needs a local target.");
    const slack = await slackWorkspace(t, {
      users: { U_ALICE: "alice", U_BOB: "bob" },
      threads: [
        {
          channel: "C_DOCS",
          ts: "1.000100",
          messages: [
            { user: "U_BOB", text: "Do I have to approve every query?", files: ["cards.png"] },
            { user: "U_ALICE", ts: "1.000200", text: "Not related to user billing." },
          ],
        },
      ],
      files: { "cards.png": "evals/data/cards.png" },
    });

    const mention = await slack.mention({
      user: "U_ALICE",
      channel: "C_DOCS",
      threadTs: "1.000100",
      text: "why one approval per query?",
    });
    await mention.waitForEvent("call.requested");
    const edit = await slack.edit({
      user: "U_ALICE",
      channel: "C_DOCS",
      ts: "1.000200",
      text: "Not related to team user billing.",
    });
    (await mention.result()).expectOk();

    slack.posts({ channel: "C_DOCS", threadTs: "1.000100", from: "bot" }); // what Slack shows now
    edit.deliveries; // [] when onMessageEdited returned null
  },
});
```

| Member                                        | Returns              | Meaning                                                                                                                                                |
| --------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `slackWorkspace(t, options)`                  | `SlackEvalWorkspace` | Registers users, threads, and files. Throws on a remote target.                                                                                        |
| `mention({ user, channel, threadTs?, text })` | `SlackEvalMention`   | Sends `app_mention`. A live turn (`waitForEvent`, `result`, run-level assertions) for the delivery the channel made. Throws when no hook delivered it. |
| `sendMention(...)`                            | `SlackEvalDelivery`  | Sends `app_mention` without following a turn, for a channel that may drop it.                                                                          |
| `message(...)`                                | `SlackEvalDelivery`  | Sends `message` without a mention.                                                                                                                     |
| `edit({ user, channel, ts, text })`           | `SlackEvalDelivery`  | Sends `message_changed` with `previous_message`.                                                                                                       |
| `posts({ channel, threadTs?, from? })`        | `SlackEvalPost[]`    | Messages after the bot's posts, updates, and deletes.                                                                                                  |
| `calls(method?)`                              | `SlackEvalApiCall[]` | Every Web API call the agent made, decoded.                                                                                                            |

A post's `app: { name, appId?, botId? }` sends it through a Slack app with the person's user token,
so the event carries the app's `app_id`, `bot_id`, and `bot_profile` while `user` stays the person.

`SlackEvalDelivery` is `{ ts, deliveries: { sessionId, deliveryId }[] }`: exactly the sessions the
channel's hooks sent the event to, after they ran. An empty list means a hook dropped it.

The agent's channel file is not changed for evals. Its authored `credentials` and `api` are
replaced only on the eval's own dev server (below).

## Semantics

- Events go through the channel's real route (`/eve/v1/slack`), signature check, duplicate
  check, hook selection, `turnPolicy`, and renderers. A delivery while a turn runs steers it by
  default, as in production.
- `mention()` follows the delivery, not the session: a mention into a busy thread ends with
  its own delivery's settlement.
- The workspace is per eval, with its own team ID and recorded calls. The channel keys sessions by
  channel and thread, so workspaces with a fixture thread at the same channel and `ts` share a
  session, including `--repeat` attempts.
- Run-level assertions (`t.calledTool`, `t.succeeded`) see the mention's session, because it is
  attached through the eval's session manager.

## Data flow

```
eve eval (one process)                         dev server (eve eval starts it)
┌────────────────────────────┐   signed POST    ┌───────────────────────────────┐
│ slackWorkspace ── events ──┼─────────────────▶│ /eve/v1/slack (slackChannel)  │
│   ▲                        │ ◀── deliveries ──│   hooks → from().send()       │
│   │ fixture + recorded     │   (dev header)   │                               │
│ fake Slack Web API ◀───────┼──── Web API ─────│ api.apiBaseUrl override       │
│ (127.0.0.1, random port)   │                  │                               │
└────────────────────────────┘                  └───────────────────────────────┘
```

- **Opt-in.** A suite turns the workspace on with `slackWorkspace: true` in `evals.config.ts`.
  Suites without it keep their authored Slack credentials and stubs.
- **Fake Slack Web API.** For such a suite, `eve eval` starts it on `127.0.0.1` before the dev server and passes
  its URL and a random signing secret in `EVE_EVAL_SLACK_API_URL` and
  `EVE_EVAL_SLACK_SIGNING_SECRET`. It serves `conversations.replies`/`history`/`info`,
  `users.info`, `auth.test`, and file downloads from the fixture, applies `chat.postMessage`,
  `chat.update`, and `chat.delete` to it, and acknowledges `assistant.threads.setStatus`. It
  refuses any other method with `eve_eval_unsupported_method`, and a refused call fails the
  eval, so an eval can't pass while the channel depends on a call the fake ignored. Each workspace
  gets its own team ID; the channel's bot token is `xoxb-eval-<team>`, which routes every call
  to its workspace.
- **Signing.** The eval signs each envelope with the run's secret. The channel verifies it
  through its normal `verifySlackRequest` path.
- **Session discovery.** A Slack POST returns before the hooks run. On a development host, a
  request carrying `x-eve-dev-await-deliveries: 1` makes channel dispatch wait for the
  handler's `waitUntil` work (bounded by the existing 30 s limit) and answer with
  `x-eve-dev-deliveries: [{ sessionId, deliveryId }]`, recorded from `from(address).send()` and
  `.respond()`. This is channel-agnostic: any channel's events can report their deliveries.

## Security boundary

- The channel override applies only when `EVE_DEV=1` (set by the dev host), `EVE_EVALUATION=1`
  (set by `eve eval`), and both eval Slack variables are set. `eve dev`, `eve start`, and
  deployed agents keep their authored credentials.
- The delivery header is honored only when the Nitro host config is `development`. Production
  ignores it and keeps answering Slack immediately.
- The fake API binds to loopback, and its signing secret is random per run.
- `slackWorkspace()` throws on a remote target. Evals that use it skip there, so the world
  suites (`--url`) do not need a reachable fake Slack.

## Open questions

- **Per-workspace channel IDs.** Slack channel IDs are unique across workspaces. Giving each
  eval workspace its own channel IDs would keep fixture threads apart, but the eval then sees
  IDs it did not author.

- **Eval `send` defaults to `turnPolicy: "queue"`** while channel deliveries default to steer.
  Slack evals sidestep this. Whether `t.send`/`session.start` should follow the HTTP channel's
  default is a separate decision.
- **Remote targets.** A deployed agent cannot reach the eval's loopback server. Supporting
  `--url` needs a reachable fake API and a deploy-time override, which this design avoids.
- **Interactions.** Block actions, slash commands, `message_deleted`, and DMs need builders;
  the shapes exist in the conformance driver.
- **Env vs. config.** The override is read from env when `slackChannel()` is called. An
  explicit runtime hook (for example, a channel-level eval transport registered by the host)
  would avoid reading env in a public factory.
- **Other channels.** The same split (fake platform API in the eval process, delivery header on
  the host) would work for every channel with an `api` override.

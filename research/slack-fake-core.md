---
issue: TBD
status: proposed
last_updated: "2026-12-01"
---

# One Slack fake

> **AI status:** Written entirely by AI; human review pending.

## Problem

Evals reach an agent through the eve HTTP channel, so a Slack channel's own logic never runs in an
eval: which messages its hooks accept, how it builds thread context, how it formats replies. An
agent whose `onAppMention` drops a person's mention, for example because the person posted it
through a Slack app and the event carries the app's `bot_id`, can't be tested today.

eve has two Slack fakes, and agents that test by hand against a hosted Slack simulator build a
third of their own:

| Fake                                      | Used for                                           | Unknown Web API method    |
| ----------------------------------------- | -------------------------------------------------- | ------------------------- |
| Eval workspace, `eve/evals/slack` (#6997) | Evals that send events through the agent's channel | Answered with `ok: true`  |
| Conformance driver, eve internal          | eve's own Slack channel tests                      | Not modeled               |
| Hosted simulator, outside eve             | Testing an agent by hand, with a UI                | Up to each implementation |

Each reproduces a different part of Slack. Answering an unknown method with success lets an eval
pass while the channel depends on a call the fake ignored.

## Authoring API

Eval authors keep the API from #6997. What changes is the fake behind it:

```ts title="evals/app-posted-mention.eval.ts"
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import { slackWorkspace } from "eve/evals/slack";

export default defineEval({
  async test(t) {
    const slack = await slackWorkspace(t, { users: { U_ALICE: "alice" } });
    const mention = await slack.sendMention({
      user: "U_ALICE",
      channel: "C_DOCS",
      text: "summarize this channel",
      app: { name: "release-kit" },
    });
    t.check(mention.deliveries.length, equals(0));
  },
});
```

A hosted simulator builds on the same core through a storage interface:

```ts
import { slackFake, type SlackFakeStore } from "eve/testing/slack";

const fake = slackFake({ store: databaseStore }); // the eval workspace uses an in-memory store
const response = await fake.handle(request); // a Slack Web API request from the agent
```

## Semantics

- The core answers the Slack Web API methods it implements with the shapes Slack documents:
  messages, threads, edits, ephemeral messages, files, reactions, users, conversations, views, and
  assistant status.
- A method the core does not implement returns `{ ok: false, error: "unsupported_method" }` with
  a reason. It never returns a fabricated success.
- The core builds the events the agent's channel receives: mentions, direct messages, channel
  messages, edits, block actions with `response_url`, and messages a person posts through an app.
- The store holds workspace state. The core does not know whether it is in memory or in a database.

## Boundaries

```
eve/testing/slack (core)          hosted simulator             eve/evals/slack
  Web API methods                   database store               in-memory store
  event builders          ◀──────   UI                 ──────▶   slackWorkspace()
  Slack message shapes              access control               delivery capture
```

- The core owns Slack's behavior: Web API methods, unsupported-method refusals, event builders,
  and message and file shapes.
- A simulator owns its store, its UI, and who can reach it.
- The conformance driver moves onto the core, so eve keeps one Slack fake.
- `eve/evals/slack` keeps its authoring API, its opt-in through `evals.config.ts`, and its
  delivery capture.

## Rollout

1. In #6997, the eval workspace refuses Web API methods it does not implement.
2. eve adds the core behind the store interface and rebuilds the eval workspace and the
   conformance driver on it.
3. Hosted simulators move onto the core.

## Open questions

- **Public surface.** A simulator outside eve needs the core to be public. `eve/testing/slack` is a
  placeholder; the store interface is the part that needs review.
- **Separate workspaces.** The channel keys a session by channel and thread, so two eval
  workspaces with a thread at the same channel and `ts` share a session. Per-workspace channel IDs
  would fix it, but evals would then see IDs they did not author.

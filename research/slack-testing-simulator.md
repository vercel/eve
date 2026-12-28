---
issue: "#7203"
status: active
last_updated: 2026-12-28
---

# Experimental Slack channel simulator (`eve/experimental/channels/slack/testing`)

## Problem

Agents that serve `slackChannel()` need to test Slack hooks (`onAppMention`, `onMessage`, `onDirectMessage`, `onAnswers`, `onInteraction`, `onView`, `onShortcut`, `onSlashCommand`, `onStop`), privacy classification (`channel_type` + `conversations.info`), Block Kit cards, ephemeral HITL interactions, code channels, and file uploads without a live Slack workspace. Today each consumer maintains its own Slack Web API fake and webhook signer, which drifts whenever `eve/channels/slack` evolves.

## Authoring API

`eve/experimental/channels/slack/testing` exports `createSlackSimulator(options?)`, `startSlackSimulatorServer(simulator, options?)`, and `signSlackWebhookBody(...)`.

```
  In-process tests / conformance               Cross-process CLI / evals
  ──────────────────────────────               ─────────────────────────
  slackChannel({ ...sim.channelOptions() })    slackChannel({ api: { apiBaseUrl, fileBaseUrl }, credentials })
        │  ▲                                         │  ▲
        ▼  │ sim.messageRequest / actionRequest      ▼  │ POST /_control/deliver, /seed, /actions, /wait
  createSlackSimulator() ◄──────────────────── startSlackSimulatorServer(sim, { control: true })
```

## Boundaries & invariants

- **Slack protocol fidelity**: `app_mention` omits `channel_type` (exercising `conversations.info` privacy lookups); `message` maps `public`/`private`/`im`/`mpim` to `channel`/`group`/`im`/`mpim`; form decoding parses only known structured fields (`blocks`, `attachments`, `files`, `view`, `metadata`); `chat.update`/`chat.delete` reject ephemeral and non-bot messages; `chat.getPermalink` rejects missing/deleted messages; `response_url` callbacks require JSON, use capability-bound tokens (5 uses / 30 min), and default `response_type` to `ephemeral`; `findActions()` traverses `card.actions`, `elements`, `accessory`, and `child_blocks`.
- **Single router & transport parity**: Both in-process `fetch` and the loopback HTTP server route `/api/*`, `/files/*`, `/uploads/*`, and `/actions/*` through one shared request handler with identical `Bearer <botToken>` and capability checks, deriving returned URLs from each request's origin.
- **Test isolation**: Each simulator mints unique default `teamId`/`appId` values so `eve`'s code-channel lookup cache cannot leak between tests. `reset()` preserves monotonic call indices, timestamps, and IDs so `slackChannel()` mention deduplication never collides across resets. `now` drives minted `ts`, `event_time`, and `receivedAt`, while webhook HMAC timestamps default to the real wall clock (note that `attachSlackFiles` delivery checks compare against the real wall clock).
- **Non-goals**: Database-backed multi-tenant web simulators are out of scope. First-class `t.session({ channel })` eval integration (#7203) builds on this experimental foundation in a follow-up.

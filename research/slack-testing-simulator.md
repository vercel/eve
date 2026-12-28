---
issue: "#7203"
status: active
last_updated: 2026-12-28
---

# Experimental Slack channel simulator (`eve/experimental/channels/slack/testing`)

## Problem

Agents that serve `slackChannel()` need to test Slack hooks (`onAppMention`, `onMessage`, `onDirectMessage`, `onAnswers`, `onInteraction`, `onView`, `onShortcut`, `onSlashCommand`, `onStop`), privacy classification (`channel_type` + `conversations.info`), Block Kit cards, ephemeral HITL interactions, code channels, and file uploads without a live Slack workspace. Today each consumer maintains its own Slack Web API fake and webhook signer, which drifts whenever `eve/channels/slack` evolves.

## Authoring API

Two experimental subpaths separate runtime-safe channel wiring from test/CLI simulation:

- `eve/experimental/channels/slack/local` exports `createLocalSlackChannelOptions(input)` — a zero-dependency helper safe to import inside `agent/channels/slack.ts`. It returns `undefined` on hosted Vercel deployments (`VERCEL_ENV` of `production`/`preview` or `VERCEL_REGION` set) and throws a `TypeError` locally on invalid loopback URLs or missing credentials so misconfiguration never silently falls back to live Slack.
- `eve/experimental/channels/slack/testing` exports `createSlackSimulator(options?)`, `startSlackSimulatorServer(simulator, options?)`, and `signSlackWebhookBody(...)`.

```
  In-process tests / conformance               Cross-process CLI / evals
  ──────────────────────────────               ─────────────────────────
  slackChannel({ ...sim.channelOptions() })    agent/channels/slack.ts (createLocalSlackChannelOptions)
        │  ▲                                         │  ▲
        ▼  │ sim.messageRequest / actionRequest      ▼  │ POST /_control/deliver, /seed, /actions, /wait
  createSlackSimulator() ◄──────────────────── startSlackSimulatorServer(sim, { control: true })
```

## Boundaries & invariants

- **Slack protocol fidelity**: `app_mention` omits `channel_type` (exercising `conversations.info` privacy lookups); `message` maps `public`/`private`/`im`/`mpim` to `channel`/`group`/`im`/`mpim`; form decoding parses only known structured fields (`blocks`, `attachments`, `files`, `view`, `metadata`); `chat.update`/`chat.delete` reject ephemeral messages; `chat.getPermalink` rejects missing/deleted messages; `response_url` callbacks use capability-bound tokens (5 uses / 30 min) and default `response_type` to `ephemeral`; `findActions()` traverses `card.actions`, `elements`, `accessory`, and `child_blocks`.
- **Single-origin & transport parity**: Both in-process `fetch` and the HTTP server enforce `Bearer <botToken>` auth on `/api/*` (HTTP 200 `{ ok: false, error: "invalid_auth" }`) and `/files/*` (HTTP 401), pre-read capability checks on `/uploads/*` and `/actions/*`, and request-origin URL generation with no shared mutable origin.
- **Test isolation**: Each simulator mints unique default `teamId`/`appId` values so `eve`'s code-channel lookup cache cannot leak between tests. `now` affects minted `ts` values while webhook signatures use the real clock unless overridden.
- **Non-goals**: Multi-tenant database-backed web simulators (such as `ink`'s Droop UI) are out of scope; they can reuse the wire/signing helpers and Block Kit action extractor without moving DB state into `eve`. Full first-class `t.session({ channel })` eval integration (#7203) builds on this foundation in a follow-up.

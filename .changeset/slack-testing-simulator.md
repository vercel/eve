---
"eve": minor
---

Add `eve/experimental/channels/slack/testing` (`createSlackSimulator`, `startSlackSimulatorServer`, `signSlackWebhookBody`) and `eve/experimental/channels/slack/local` (`createLocalSlackChannelOptions`) for in-process and loopback HTTP Slack channel testing, evals, and local CLI verification, and route Slack `response_url` callbacks through the channel's configured `api.fetch` transport.

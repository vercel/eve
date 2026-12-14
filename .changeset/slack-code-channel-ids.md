---
"eve": minor
---

Return the Slack channel id from `openCodeChannel()` and from `ctx.to(slack, target).send()`, so a tool that opens a code channel can store the new channel's id.

`openCodeChannel()` now resolves `{ status: "opened", channelId, sessionId }`. A send to a Slack channel resolves to a `SlackDelivery`, which adds `channelId` to the `Delivery`: the target's channel for a thread, or the new code channel for a `codeChannel` target. `ctx.to()` types its result from the channel, so other channels still return a plain `Delivery`.

---
"eve": minor
---

`githubChannel` handles more webhooks and no longer runs a redelivered one twice.

- Add an opt-in `onStatus` hook for GitHub `status` webhook events, so agents can wake on commit statuses such as Vercel deployments (#6935). GitHub sends no pull request list with a commit status, so when `onStatus` is set the channel looks up the commit's open pull requests with `GET /repos/{owner}/{repo}/commits/{sha}/pulls` and anchors a dispatched turn to the first one. Without `onStatus`, `status` deliveries go to `onEvent` when it is set and otherwise make no API call. Thanks to @mishdotdev for the original implementation.
- Add an opt-in `onEvent(ctx, event)` hook, like `slackChannel`, for every signed webhook no other hook claims, such as `merge_group` (#2961) and edited comments (#4967). `ctx` exposes `github.request` and `send`, `respond`, `cancel`, `compact`, `clear`, `end`, and `resolveSession` that each take a target issue or pull request. Created comments still go to `onComment`.
- Start every typed hook turn with an idempotency key derived from `x-github-delivery`, and run `onEvent` once per delivery id, so GitHub redeliveries and timeouts queue no duplicate turn.

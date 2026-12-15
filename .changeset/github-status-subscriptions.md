---
"eve": minor
---

Subscribe to GitHub commit statuses for a single pull request by setting `owner`, `repo`, and `number` on a `status` subscription.

eve shares one bounded commit lookup across subscribers and skips it when no one watches a PR in that repository. Only open PRs with a matching head receive the status. Grant the App `Pull requests: Read-only` and enable `pull_request` webhooks to retire subscriptions on merge.

Return `{ retire: true }` from `onEvent` to end a channel subscription without sending a message.

Thanks @mishdotdev for highlighting the gap in commit status support in #6935.

---
"eve": minor
---

Subscribe to GitHub commit statuses for a single pull request by setting `owner`, `repo`, and `number` on a `status` subscription.

eve checks only the subscribed pull requests, matching while one is open and its current head is the reported commit, and needs the App's `Pull requests: Read-only` permission to do so. The workflow host retries rate-limited reads. A lookup that detects a merge ends that PR's status subscription.

Custom channel events can define `matchScope` to match subscriptions on part of their input. Return `{ retire: true }` from `onEvent` to end a subscription without sending a message.

Thanks @mishdotdev for highlighting the gap in commit status support in #6935.

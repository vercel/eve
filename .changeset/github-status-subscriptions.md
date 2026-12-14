---
"eve": minor
---

Subscribe to GitHub commit statuses for a single pull request by setting `owner`, `repo`, and `number` on a `status` subscription.

eve checks only the subscribed pull requests, matching while one is open and its current head is the reported commit, and needs the App's `Pull requests: Read-only` permission to do so. Custom channel events can define `matchScope` to match subscriptions on part of their input.

Thanks @mishdotdev for highlighting the gap in commit status support in #6935.

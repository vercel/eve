---
"eve": minor
---

Subscribe to GitHub commit statuses for a single pull request by setting `owner`, `repo`, and `number` on a `status` subscription. eve matches only open pull requests whose current head is the reported commit, and needs the App's `Pull requests: Read-only` permission to do so; without it, repository-scoped status subscriptions keep receiving every status.

Thanks @mishdotdev for highlighting the gap in commit status support in #6935.

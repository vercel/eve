---
"eve": minor
---

Skip Workflow hook lookups for subscription events that no session is waiting for, and resume a matched hook with a single lookup.

Call `setSubscriptionKeyIndex()` from `eve/experimental/workflow` with a shared store of the live subscription keys, such as a Redis set, so each container can drop an event for an unsubscribed key without a Workflow lookup. `listSubscriptionKeyTokens()` yields the token of every live subscription key, to seed an index that is empty. An index that is not ready, or that throws, falls back to the lookup. `emit` also accepts an array of inputs, and the index is asked about all of their keys in one call. The GitHub channel now ignores webhook event types it does not declare before parsing the body, and `experimental.subscriptions.requireRepo` skips the account-wide `{ owner }` scope when `onSubscribe` refuses subscriptions without a `repo`.

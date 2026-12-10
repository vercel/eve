---
"eve": minor
---

Add an optional declarative `filter` to `eve__subscribe` that drops events whose data does not match before they reach the session.

A filter is `{ all?, any? }` of `eq`, `neq`, `in`, `notIn`, and `exists` conditions on a dotted path into the event's data. Subscriptions without a filter keep their existing ids.

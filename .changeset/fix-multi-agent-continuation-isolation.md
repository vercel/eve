---
"eve": patch
---

Isolate channel continuation sessions and event subscriptions per agent in workspace and prefixed multi-agent deployments so agents sharing a Workflow store do not collide on the same conversation or event binding.

Standalone single-agent deployments (including single-agent `withEve({})`) are unchanged. For workspace and prefixed multi-agent deployments upgrading onto this release, the reported runtime agent ID becomes `route:<prefix>` or `workspace:<name>`, and existing unscoped continuations and subscriptions from before the upgrade will not match the newly scoped keys.

Thanks @mrud (#6032) and @utsav-somnia (#7432).

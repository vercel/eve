---
"eve": patch
---

Isolate channel continuation sessions and event subscriptions per agent in workspace and custom-prefix deployments so agents sharing a Workflow store do not collide on the same conversation or event binding.

Default-route standalone single-agent deployments (`/` or `/eve`, including single-agent `withEve({})`) are unchanged. For workspace members and any deployment configured with a custom `publicRoutePrefix` (such as `/agent`) upgrading onto this release, the runtime agent ID becomes `route:<prefix>` or `workspace:<name>`; because session access fails closed on agent identity to prevent cross-agent legacy session access, existing unstamped sessions, continuations, and event subscriptions from before the upgrade will not be reachable under the newly scoped identity.

Thanks @mrud (#6032) and @utsav-somnia (#7432).

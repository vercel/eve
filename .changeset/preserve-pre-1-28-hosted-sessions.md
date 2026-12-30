---
"eve": patch
---

Keep active pre-1.28 sessions, channel continuations, and event subscriptions reachable when upgrading workspace and custom-prefix deployments onto `eve` 1.28+ instead of terminating in-flight chats.

New sessions and subscriptions continue to use per-agent scoped identities and hooks, while hosted builds fall back to matching pre-1.28 unstamped sessions and unscoped hooks verified against each session's recorded runtime agent identity so multi-agent deployments remain isolated. This compatibility shim can be removed once all pre-1.28 Workflow sessions and subscriptions have ended or expired.

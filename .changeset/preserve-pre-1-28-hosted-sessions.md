---
"eve": patch
---

Keep active pre-1.28 sessions, invocation runs, and channel continuations reachable when upgrading workspace and custom-prefix deployments onto `eve` 1.28+ instead of terminating in-flight chats.

New sessions continue to use per-agent scoped identities and hooks, while hosted builds fall back to matching pre-1.28 unstamped sessions and unscoped continuation hooks verified against each session's recorded runtime agent identity so multi-agent deployments remain isolated. Experimental pre-1.28 channel event subscriptions remain scoped per agent. This compatibility shim can be removed once all pre-1.28 Workflow sessions have ended or expired.

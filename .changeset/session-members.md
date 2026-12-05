---
"eve": minor
---

Limit every eve channel session route to the session's members, and add `eveChannel({ sessionAccess })` to admit other callers.

A session's members are the principals that created it and the principals a member trusted forwarder forwarded into it. Stream, descendant stream, subagent stream, send, answer, prepare, cancel, compact, clear, end, reset, and stub routes now answer any other caller the way they answer a session that doesn't exist. Callers `localDev()` admits and the deployment's own `vercelOidc()` `runtime` principal still use every session.

Migration: sending a message no longer lets a caller use a session it did not create. If people answer approvals or take turns in sessions someone else started, or tooling such as `eve eval --url` (which authenticates with a development `service` token) watches sessions that other channels or schedules start, return `true` for those callers from `sessionAccess`. Sessions created before this release stay open to every authenticated caller.

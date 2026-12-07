---
"eve": minor
---

Limit every eve channel session route to the session's members, and add `eveChannel({ sessionAccess })` to admit other callers.

A session's members are the principals recorded when it was created (the route-auth caller, the principal `onMessage` chose, and any forwarded principal from a trusted forwarder). Stream, descendant stream, subagent stream, send, answer, prepare, cancel, compact, clear, end, reset, and stub routes now answer any other caller the way they answer a session that doesn't exist. Callers `localDev()` admits and the deployment's own `vercelOidc()` `runtime` principal still use every session.

Migration: sending a message no longer lets a caller use a session it did not create. If people answer approvals or share sessions across teammates, or tooling such as `eve eval --url` (which authenticates with a development `service` token) watches sessions that other channels or schedules start, return `true` for those callers from `sessionAccess`. Sessions created before this release stay open to every authenticated caller until they age out.

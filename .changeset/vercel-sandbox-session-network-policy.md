---
"eve": minor
---

Add an optional `{ persist?: boolean }` option to `VercelSandboxSession.setNetworkPolicy()` so short-lived credential leases can update only the running VM without issuing a persistent sandbox metadata update.

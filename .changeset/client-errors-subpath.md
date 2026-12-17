---
"eve": minor
---

Add an `eve/client/errors` subpath export with the client error classes (`ClientError`, `ClientSessionStrandedError`, `SessionNotActiveError`, `TurnFailedError`, `SessionFailedError`, `AgentInfoResponseError`, `HealthResponseError`, and `EveError`) without pulling in the client runtime or vendored Zod.

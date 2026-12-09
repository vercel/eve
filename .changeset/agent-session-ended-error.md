---
"eve": minor
---

Export `AgentSessionEndedError` from `eve/tools`, which `AgentSession.send` throws once the agent's session has ended, so a workflow tool can tell an ended session from a failed delivery with `AgentSessionEndedError.is(error)`.

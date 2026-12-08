---
"eve": patch
---

Close a provider-executed tool call that never got a result even when no local tool call shares its assistant response, so a session whose gateway `web_search` call lost its result recovers on the next message instead of failing every later turn with `tool_use ids were found without tool_result blocks`.

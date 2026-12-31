---
"eve": patch
---

Mark delegated subagent messages with `eve.origin: "delegated"` so `web_fetch` `seenUrls` treats model-authored delegation prompts as untrusted text across local and remote subagents, and skip structured tool result URLs on records carrying a non-empty `error` field.

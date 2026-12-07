---
"@vercel/agent-runs": patch
"eve": patch
---

Redact the AI SDK's `ai.prompt.messages`, `ai.request.text`, and `ai.decision.*` span attributes from destinations that declined inputs or outputs, instead of exporting them.

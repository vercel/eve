---
"eve": minor
---

Add an optional `session` field (`id` and `auth`) to `SpanExportContext` so trace destination export policies can filter spans using the active session's auth state.

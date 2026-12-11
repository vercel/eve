---
"eve": patch
---

Inline `ctx.getToken()` and `ctx.requireAuth()` calls now cache tokens per `options.connection.url`, so a token issued for one resource server is never reused for another.

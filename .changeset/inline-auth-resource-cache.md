---
"eve": patch
---

Inline `ctx.getToken()` and `ctx.requireAuth()` calls no longer reuse a token or sign-in across providers or across `options.connection.url` values, so a token issued for one resource server is never sent to another.

---
"eve": patch
---

Inline `ctx.getToken()` and `ctx.requireAuth()` calls no longer reuse a token issued for one resource server for another: tokens are cached per `options.connection.url` and per Vercel Connect provider.

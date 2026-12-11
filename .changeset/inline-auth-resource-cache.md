---
"eve": patch
---

Inline `ctx.getToken()` and `ctx.requireAuth()` calls no longer reuse one Vercel Connect provider's token or sign-in for a different provider that shares its connector.

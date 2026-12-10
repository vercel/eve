---
"eve": patch
---

The private `@eve/core` runner no longer imports Node built-ins, so it bundles for browsers, Web Workers, and Cloudflare Workers without Node polyfills.

On Node, Bun, Deno, Vercel Edge, and Cloudflare Workers (`nodejs_compat`), context isolation uses native `AsyncLocalStorage` (or TC39 `AsyncContext` when present). In browsers without native `AsyncContext`, overlapping async context scopes are not isolated; concurrent browser usage requires `AsyncContext` support. SQLite storage moved to `@eve/core/sqlite`.

---
"eve": patch
---

Reduce hosted server bundle size by ~2.2 MB per Vercel function by constructing built-in provider web search tool definitions without importing full `@ai-sdk/openai`, `@ai-sdk/anthropic`, and `@ai-sdk/google` SDKs, deduplicating `@vercel/oidc` and `jose` across vendored packages, pruning local Vercel CLI OIDC token refresh on Vercel builds, and narrowing internal `undici` imports to the APIs actually used by eve and Workflow worlds.

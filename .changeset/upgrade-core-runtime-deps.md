---
"eve": minor
"@eve/self-improvement": patch
"@eve/video": patch
---

Upgrade vendored runtime dependencies (`@vercel/sandbox` 5.4.1, `@vercel/connect` 3.0.8, `@vercel/oidc` 6.0.8, `@vercel/queue` 0.12.1, `@modelcontextprotocol/server` 2.6.0, `chat` 4.49.0, and `ai` 7.1.20) to shrink duplicate runtime bundles, adopt native MCP Skills extensions and resource registration (including SEP-2640 `metadata`/`compatibility` validation and the `skill://{+path}` resource template), support named Vercel Drive snapshot mounts (`VercelSandboxMount`), add `CardText` `color` support, and align `@eve/self-improvement` and `@eve/video` with the updated SDKs.

---
"eve": patch
---

Remove `undici` from `eve`'s production dependencies by using Node's built-in `node:http` and `node:https` transports for SSRF-guarded outbound requests and native `fetch` in the vendored `@vercel/blob` client, shrinking the install footprint by ~2.2 MB.

---
"eve": patch
"@eve/self-improvement": patch
"@eve/video": patch
---

Update `@vercel/blob` to `3.0.1` so vendored and bundled Blob SDK builds drop `undici` and other removed runtime dependencies.

Also removes the obsolete `undici` replacement rule and `scripts/shims/fetch.mjs` from `eve`'s vendor policy, along with the removed transitive license notices from `@eve/self-improvement`.

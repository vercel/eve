---
"eve": patch
---

Fix `web_fetch` and session callbacks under Bun by routing public-destination requests through `node:http` and `node:https` with socket-level DNS validation instead of Bun's `fetch` and `undici` shim.

Thanks @justAnArthur for reporting this in #6232.

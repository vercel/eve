---
"eve": patch
---

Resolve OpenAPI `baseUrl` and MCP `url` from the loaded connection module when the server starts instead of using the value baked into the compiled manifest at build time, so `process.env`-driven endpoints take effect at runtime.

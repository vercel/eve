---
"eve": patch
---

Harden OpenAPI and MCP connections against YAML alias-DAG DoS, SSRF redirects and reserved hosts, unsafe header injection, unbounded callback bodies, cleartext remote MCP URLs, and concurrent token/catalog refresh races; identify eve in MCP client initialization and forward MCP `notifications/progress` updates as `call.progress` events.

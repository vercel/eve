---
"eve": patch
---

MCP tool calls now report the connection name and sanitized endpoint when the server response can't be parsed, instead of surfacing an opaque "Failed to parse server response" transport error.

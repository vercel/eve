---
"eve": patch
---

Cache discovered MCP tool schemas in memory and in durable session state so `eve__search` avoids re-listing unchanged servers and MCP tool calls skip `tools/list` when the tool schema is already known.

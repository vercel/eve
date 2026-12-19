---
"eve": patch
---

MCP `tools/list` pagination now follows an empty-string `nextCursor` instead of stopping early and dropping tools on later pages.

Only an omitted or `null` `nextCursor` ends pagination, as the MCP specification requires.

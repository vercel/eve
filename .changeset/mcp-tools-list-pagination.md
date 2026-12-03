---
"eve": patch
---

Follow `nextCursor` across all `tools/list` pages during MCP connection discovery so tools after the first page remain discoverable and callable, while rejecting repeated cursors and unbounded pagination.

Thanks @matusekma for reporting this in #6514.

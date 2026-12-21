---
"eve": patch
---

Pretty-print JSON and single-line JSON text payloads saved by `offloadContent()`, tailor its inspection hint to the agent's available tools, and report `truncated: true` from `read_file` when any returned line exceeds the per-line length limit.

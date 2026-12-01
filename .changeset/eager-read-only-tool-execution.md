---
"eve": minor
---

Add eager inline tool execution for read-only, auto-approved tools and a `readOnly` option on `defineTool`.

Tools marked `readOnly: true` (as well as built-in read tools `read_file`, `glob`, `grep`, `web_fetch`, `eve__search`, `eve__skill`, and MCP connection tools declaring `readOnlyHint: true` without `destructiveHint: true`) now start executing as each tool call arrives in the model stream instead of waiting for the full response to finish streaming. Approval-gated, denied, and mutating tools continue to wait until stream completion.

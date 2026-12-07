---
"eve": patch
---

Speculatively pre-warm session sandboxes, connection clients, and OAuth tokens as soon as a tool call begins streaming (`tool-input-start` or the `"name"` delta of `eve__tool`).

Built-in sandbox tools (`bash`, `read_file`, `edit_file`, `write_file`, `glob`, `grep`), `@eve/git`'s `gh` tool, and MCP and OpenAPI connection tools overlap resource initialization with model argument streaming without executing any tool early or changing any public API.

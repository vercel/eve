---
"eve": minor
---

Add `toolMeta` and `resources` options to `mcpChannel` (`eve/channels/mcp`) so agents can attach per-tool MCP `_meta` (including `_meta.ui.resourceUri`, `_meta.ui.visibility`, and client hints on `agent_*` tools), serve custom `ui://` and other MCP resources with `_meta` (such as `_meta.ui.csp`) alongside `skills: true`, and advertise the `io.modelcontextprotocol/ui` extension capability on `initialize` and `server/discover`.

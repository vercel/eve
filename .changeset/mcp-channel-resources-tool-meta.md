---
"eve": minor
---

Extend `mcpChannel` (`eve/channels/mcp`) with `tools: { meta }`, `agent: { meta }`, and custom `resources` so agents can attach per-tool MCP `_meta` (including `_meta.ui.resourceUri`, `_meta.ui.visibility`, and client hints on `agent_*` tools), serve `ui://` and other custom resources with `_meta` (such as `_meta.ui.csp`) alongside `skills: true`, and advertise `capabilities.resources` and `io.modelcontextprotocol/ui` on `initialize` and `server/discover`.

---
issue: https://github.com/vercel/eve/issues/5767
status: implemented
last_updated: "2026-12-21"
---

# MCP metadata for authored tools

`defineTool` and `defineWorkflowTool` accept an optional `title` and `annotations`.
A title must be a non-blank string and doesn't change the path-derived tool name.
Annotations accept only the four MCP boolean hints: `readOnlyHint`,
`destructiveHint`, `idempotentHint`, and `openWorldHint`. Tool definers and the
compiler reject invalid metadata rather than silently dropping it.

`describe()` returns the authored fields for tools it already lists. With
`mcpChannel({ tools: true })`, `tools/list` forwards those fields, including
explicit `false` hints, and omits unset fields. Workflow tools still aren't
published because they can't be called outside a conversation. The hints don't
change model-facing tools, invocation behavior, or approval policy.

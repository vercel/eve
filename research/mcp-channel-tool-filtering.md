---
issue: https://github.com/vercel/eve/issues/6744
status: implemented
last_updated: "2026-12-21"
---

# MCP channel tool filtering

`mcpChannel({ tools: { include, filter } })` narrows the agent's invocable tools without requiring separate agents or routes. An omitted `include` starts with all eligible tools; an empty allowlist starts with none. The optional synchronous or asynchronous `filter` returns the names it allows from those candidates. Neither option changes built-in invocation tools, skills, or resources.

Each request authenticates the route caller and resolves any trusted forwarded principal before evaluating the filter. The filter sees the identity the tool would run as, not a forwarder's own identity or the named initiator. The resulting tool registration is the single source for listing and calling: excluded names are indistinguishable from unknown tools. Filter errors fail the request without disclosing details or falling back to an unfiltered list. The list retains its private MCP cache hint.

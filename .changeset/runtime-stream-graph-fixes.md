---
"eve": patch
---

Compiled agents now load from a single `.eve/compile/agent-entry.mjs`, which replaces `compiled-agent-manifest.json` and `module-map.mjs`, and `eve info --json` reports it as `artifacts.agentEntry`.

Remote agents in a runtime graph resolve their callback URLs live, and mounted apps reload changed Markdown.

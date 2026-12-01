---
"eve": patch
---

Collapse the eval pipeline and session runtime into a single state machine and recorder, replace the split self-modification subagents with one mode-branched driver, share one JSON-RPC/HTTP framing layer between the A2A and MCP channels, and make the vendored-module build fully manifest-driven, with no change to public exports, wire formats, or observable behavior.

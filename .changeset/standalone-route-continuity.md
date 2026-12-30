---
"eve": patch
---

Keep the original conversation addresses for unnamed standalone agents on custom public paths when upgrading from before eve 1.28.

Named mounts, workspaces and multi-agent services keep separate addresses.

If you already started chats under a route-specific identity on 1.28 or later, switching back to unscoped addresses does not migrate those chats. Do not share a Workflow store between unnamed standalone agents.

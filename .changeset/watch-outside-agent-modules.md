---
"eve": patch
---

`eve dev` now reloads when a local module the agent imports from outside `agent/` changes, such as code shared with a web app. After each load it watches the bundled source files outside the agent directory, skipping `node_modules`, and stops watching ones the agent no longer imports.

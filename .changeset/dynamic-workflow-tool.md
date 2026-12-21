---
"eve": minor
---

Support returning `workflow()` from `eve/tools/workflow` (`mode: "execute"` with or without `tools: true`, and `mode: "task"`) inside `defineDynamic()` so agents can gate runtime workflow programs per turn or surface and bundle the isolated QuickJS workflow sandbox in Nitro builds when dynamic tools are declared.

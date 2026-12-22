---
"eve": minor
---

Support returning `workflow()` from `eve/tools/workflow` (`mode: "execute"` with or without `tools: true`, and `mode: "task"`) inside `defineDynamic()` so agents can gate runtime workflow programs per turn or surface, deferring the isolated QuickJS workflow sandbox in Nitro builds through the lazy sandbox loader when dynamic tools are declared.

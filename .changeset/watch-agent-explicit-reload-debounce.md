---
"eve": patch
---

Explicit `watchAgent().reload()` calls now cancel any pending debounced watcher timer before reloading so manual reloads do not trigger a redundant overlapping compile.

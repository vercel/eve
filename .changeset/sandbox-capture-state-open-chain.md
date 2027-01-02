---
"eve": patch
---

Saving a step no longer fails when a sandbox opened ahead of a tool approval fails to open, and waits for a replacement of a gone sandbox before recording its state, so the approved call reuses it instead of starting another.

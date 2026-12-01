---
"eve": patch
---

Simplify the TUI setup flow and consolidate setup recipes internally.

Setup prompts now run through the shared prompter on the renderer's own streams, and the setup scaffolds, flows, boxes, and integrations share declarative step and recipe helpers. There is no public API change.

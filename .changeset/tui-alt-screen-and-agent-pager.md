---
"eve": patch
---

Upgrade `eve dev` TUI rendering and subagent ergonomics: diff live-region rows in place (skipping no-op paints) on the primary screen for native scrollback and text selection, add an inline subagent switcher (`Ctrl+X`, `↓` on empty prompt, or `/agents`) with a transient alt-screen subagent viewer and direct steering, speed up session reload by coalescing resume paints and skipping historical ended subagent streams, make `Ctrl+C` exit without cancelling remote subagents, and use an uncolored `│` gutter for user messages.

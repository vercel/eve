---
"eve": patch
---

Run a Slack renderer's `status` hook again each time eve refreshes the thread status, so a hook that waits before it opens an Agent Session is respected while a turn is suspended and can open the session during one long tool call.

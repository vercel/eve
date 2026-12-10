---
"eve": patch
---

Run intermediate Slack thread status updates in the background with latest-wins coalescing so rapid tool calls and reasoning updates no longer block stream processing or queue redundant `assistant.threads.setStatus` requests.

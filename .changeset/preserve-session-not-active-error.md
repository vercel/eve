---
"eve": patch
---

Preserve terminal `SessionNotActiveError` states across subsequent stream disconnects and recognize Chromium's `TypeError: network error` as a retryable stream disconnect so web-chat prompts stay disabled after a session ends outside eve.

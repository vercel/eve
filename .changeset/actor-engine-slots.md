---
"eve": patch
---

Store non-replay session inboxes and streams in sequence-addressed slots so key-value stores no longer need `list`, and stop a session that loses ownership without marking it failed.

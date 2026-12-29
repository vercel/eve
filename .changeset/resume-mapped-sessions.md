---
"eve": minor
---

Restore access to selected Workflow chats from eve 1.10–1.27 after a workspace or custom route upgrade by setting `EVE_LEGACY_SESSION_OWNERS` to a JSON map from session IDs to verified agent IDs.

New sessions stay isolated. Recreate channel event subscriptions separately. Remove the compatibility mapping once the selected sessions and retained history no longer need access.

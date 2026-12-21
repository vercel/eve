---
"eve": patch
---

Post approval and question cards on Telegram through `chatSdkChannel`. Buttons now carry a short key that eve resolves from the posted card, so they fit Telegram's 64-byte callback data now that approval ids are UUIDs.

---
"eve": patch
---

Post approval and question cards on Telegram through `chatSdkChannel` by encoding short card button keys that fit within Telegram's 64-byte callback data limit.

Button presses now resolve against the posted card in channel state instead of embedding full UUID interaction IDs in callback data. Thanks @Mahmoud-Qassem for reporting this in #8139.

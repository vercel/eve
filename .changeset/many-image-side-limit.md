---
"eve": patch
---

A request that carries more than 20 files now sends images wider or taller than 3000 pixels as a file path instead of their bytes, so a session with many images no longer fails every later turn on Anthropic's many-image size limit.

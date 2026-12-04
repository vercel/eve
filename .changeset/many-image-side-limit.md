---
"eve": patch
---

Images wider or taller than 3000 pixels now reach the model as a file path instead of their bytes, so a session with more than 20 images no longer fails every later turn on Anthropic's many-image size limit.

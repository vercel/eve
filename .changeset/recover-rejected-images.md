---
"eve": patch
---

When a model provider rejects an image it cannot accept, eve retries the step once with sandbox paths instead of image data and omits images without a sandbox path.

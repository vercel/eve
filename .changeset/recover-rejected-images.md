---
"eve": patch
---

Sessions no longer end permanently when a model provider rejects an image, such as Anthropic's 3000-pixel limit on requests with more than 20 images.

eve retries the step once with each image already in the conversation replaced by a text note that names it, and keeps those notes in history so later turns don't repeat the rejection. Images attached afterwards still reach the model, and compaction calls retry the same way.

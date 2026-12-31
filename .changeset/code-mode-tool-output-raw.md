---
"eve": patch
---

Code Mode programs get the tool's own result when a call such as `bash` is promoted to a background task (`status: "running"`) or settles after the program yields to a new message, instead of failing with `InvalidToolOutput` on the model-facing text.

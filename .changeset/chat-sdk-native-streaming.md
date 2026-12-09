---
"eve": patch
---

Stream `chatSdkChannel` replies through Chat SDK's `thread.post(stream)` when the adapter implements native streaming, so adapters such as `@chat-adapter/slack` use native streaming instead of posting a first-token message and editing it.

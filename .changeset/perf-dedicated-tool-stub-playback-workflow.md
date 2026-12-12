---
"eve": patch
---

Move durable tool-stub playback to a dedicated `toolStubPlaybackWorkflow` run and dispatch concurrent stub result publications in parallel, removing the 2,000 ms reentrant `resumeHook` poll stall and serial replay bottleneck during multi-step tool turns.

---
"eve": minor
---

Add `listLazy()` on `HarnessToolsContext`, async byte-reading `RenderAttachment` with opt-in `force` inline rendering (native Gemini video/audio defaults and text-note fallback for PDFs on OpenAI-compatible transports), `HarnessCallTimeout.totalMs`, and `toolInput`/`error` on `HarnessToolResultContext` in `eve/experimental/harness`.

Thanks @ryanntannn for reporting the OpenAI-compatible PDF issue in #6268.

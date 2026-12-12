---
"eve": minor
---

Add a custom `fetch` option to `ClientOptions`, `SessionStoreInit`, and `useEveAgent` across React, Solid, Svelte, and Vue so callers can route HTTP requests and streams through in-process or browser-embedded handlers without patching `globalThis.fetch`.

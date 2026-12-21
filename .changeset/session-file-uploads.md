---
"eve": minor
---

Add per-file session uploads (`POST /eve/v1/session/:sessionId/files`) and `uploadFile()` on `ClientSession`, `SessionStore`, and `useEveAgent` (React, Solid, Svelte, Vue) so HTTP and browser clients can upload raw files up to `uploadPolicy.maxBytes` without inline base64 limits or external blob storage.

---
"eve": minor
---

Authored modules can import files with the standard `with { type: "text" }` and `with { type: "bytes" }` import attributes, which embed the file as a UTF-8 string or a `Uint8Array` across compilation, `eve dev`, production builds, and extension distributions.

Existing `?raw` and data URL asset imports keep working unchanged. The TypeScript API reference shows the TypeScript 7.1 declarations that type these imports.

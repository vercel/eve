---
"eve": patch
---

Route local development server stdout to stderr during `eve eval` so sandbox progress and server logs do not corrupt `eve eval --json` output.

Thanks @coygeek for reporting this in #6124.

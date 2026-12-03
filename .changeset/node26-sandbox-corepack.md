---
"eve": patch
---

Restore Corepack in the default Node.js 26 sandbox image so `prepare` callbacks and registry-add can install dependencies with a repository's pinned pnpm version.

Thanks @leo-bask for reporting this in #6591.

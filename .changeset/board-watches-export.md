---
"@eve/board": minor
---

Export the watch engine as `@eve/board/watches` so a host that wakes many agents from one deployment can manage their board watches.

`createWatch`, `updateWatch` and `removeWatch` take `where` to register the wake-up at a destination other than this deployment, and `owner` to keep each agent's watches apart. The owner is stored in the watch's instruction record, and `listWatches`, `updateWatch`, `removeWatch` and `findWatchRecord` act only on records that name it. Watch IDs may now be up to 64 characters.

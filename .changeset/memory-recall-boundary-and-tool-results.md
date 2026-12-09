---
"eve": patch
---

Wrap recalled memory messages in `<recalled_memory slot="…">…</recalled_memory>` tags and return structured confirmation results from `fileMemory()`'s `save_memory` and `remove_memory` tools.

Recalled memory is placed directly before the turn's user message, so providers that merge consecutive user messages could blend recalled entries into the user's message when a provider emitted no closing marker; closing `</recalled_memory` sequences inside recalled text are escaped. `save_memory` now returns `{ status: "saved" | "already_saved", index, text }` and `remove_memory` returns `{ status: "removed", index, text }` or `{ status: "not_found", index }` instead of returning nothing.

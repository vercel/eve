---
"@eve/board": minor
---

Add optional `sync` support to `@eve/board` so platform sync providers (`@vercel/board/sync-*`) can share a board's single watcher registration alongside dynamic watches.

Mounts `POST <route>/webhooks/:key` and `POST <route>/watchers` (plus `/:board/...` variants), passes `registration: "manual"` to `@vercel/board`, delivers `@sync` matches via `deliverSync()`, drains inbox retries via `pullSyncInbox()`, and preserves configured `sync` entries across watch mutations.

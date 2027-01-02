---
"@eve/board": minor
---

Add a compact columnar `index` view (default) to `tasks` with per-page dynamic `labelColumns` (dense array or sparse `{ "<colIndex>": value }` map per row, whichever is shorter), optional `titleLabel` config to preview a host-selected title label once without duplicating it in `labels`, `owner`/`result`/`reason` columns, interned `channels`, `actors`, off-page `needs` (on-page prerequisites referenced by row index), and repeated `strings`, 35-character title previews (full titles and labels preserved in `view: "full"`), epoch-millisecond timestamps, resolved prerequisite states, and parsed `waitingOn` holds.

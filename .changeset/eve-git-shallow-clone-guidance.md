---
"eve": patch
---

Update `eve/extensions/git` instructions to default repository clones to shallow single-branch checkouts (`--depth=1 --single-branch`), use sparse checkouts via the `gh` tool for large monorepos, reuse existing checkouts via `git fetch --depth=1`, and prefer `gh api` / `gh search code` for small read-only lookups.

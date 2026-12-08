---
"eve": patch
---

Update `eve/extensions/git` instructions to default repository clones to shallow single-branch checkouts (`--depth=1 --single-branch`), fetch additional branches on demand with `git fetch origin <branch>`, refresh existing checkouts with `git fetch`, and prefer `gh api` / `gh search code` for small read-only lookups.

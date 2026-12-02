---
"@eve/self-improvement": patch
---

Allow GitHub App installation tokens (which omit `repo.permissions` on `GET /repos`) to pass `doctor`'s GitHub source access check, and resolve candidate/PR tree entries non-recursively by path instead of fetching truncated recursive root trees on large monorepos.

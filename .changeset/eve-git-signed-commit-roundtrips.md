---
"eve": patch
---

Reduce `gh-signed-commit` network round trips by resolving branch and base refs in a single GraphQL query and passing `--no-tags` (plus `--depth 2` on shallow clones) when syncing the local checkout.

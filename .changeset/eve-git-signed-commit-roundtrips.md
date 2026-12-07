---
"eve": patch
---

Reduce `gh-signed-commit` network round trips by resolving branch and base refs in a single GraphQL query and passing `--no-tags` when syncing the local checkout.

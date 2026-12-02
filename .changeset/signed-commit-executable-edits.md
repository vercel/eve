---
"eve": patch
---

`gh-signed-commit` now publishes edits to existing executable files when the file mode stays the same, so agents can change scripts in repositories that require signed commits.

Thanks @AndrewBarba for reporting this in #7137.

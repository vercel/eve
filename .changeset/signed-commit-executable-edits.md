---
"eve": patch
---

`gh-signed-commit` now publishes edits to existing executable files when the file mode stays the same, so agents can change scripts in repositories that require signed commits.

It also fails, and leaves the checkout unchanged, when the commit GitHub created does not match the staged tree.

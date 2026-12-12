---
"eve": minor
---

`gh-signed-commit` in `eve/extensions/git` now supports `-s` (`--signoff`) to write the DCO `Signed-off-by` trailer from the GitHub commit author, and rejects mismatched `Signed-off-by` trailers before updating or creating the target branch.

Signed-off commits, server merges (`--merge`), and resolved local merges stage on a temporary branch first so GitHub's recorded author name and email are verified before the target branch moves.

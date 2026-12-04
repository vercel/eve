---
"eve": minor
---

`gh-signed-commit` in `eve/extensions/git` can now merge branches with verified commits, through GitHub with `--merge <ref>` or by publishing a merge you resolved locally.

`--merge <ref>` merges on GitHub, even without a clone or in a shallow one. After `git merge` and conflict resolution, `gh-signed-commit` publishes a real two-parent merge for app and user tokens alike, and moves the branch only to the finished, verified resolution.

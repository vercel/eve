---
"eve": minor
---

Add `github.signedPush` to `eve/extensions/git` so native `git push` commands and `gh` extensions such as `gh stack` sign commits through GitHub's API with atomic ref updates.

When `github.signedPush` is `true`, `executeGitHubShell()` intercepts `git push` (including `--force-with-lease`, `--force`, `--atomic`, and pushes invoked by `gh` subprocesses) with trusted binaries installed by `installCodeTooling()`. Local commits and merges are replayed through GitHub's signing API onto a temporary branch, verified locally against the committed trees, and published atomically via GraphQL `updateRefs`, keeping local branch and remote-tracking refs in sync. Branch deletions, tag pushes, and non-GitHub remotes pass through to native `git push`.

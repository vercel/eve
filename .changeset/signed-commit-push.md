---
"eve": minor
---

Add `--push` and `--force-with-lease` to `gh-signed-commit` for verified signed rebases, amends, and multi-branch stack pushes.

`gh-signed-commit --repo owner/name --push --branch <b1> [--branch <b2> ...] [--force-with-lease[=<branch>[:<sha>]]]` replays local single-parent commits bottom-to-top onto a temporary branch via GitHub's `createCommitOnBranch` mutation so GitHub signs each commit, verifies the resulting trees, atomically updates all target refs with compare-and-swap via GraphQL `updateRefs`, removes the temporary branch, and syncs local and `origin/*` refs to the signed SHAs. Shared commits across a stack are signed once, force updates to the default branch are refused, and the existing file-mode guard runs on every commit before any write to GitHub.

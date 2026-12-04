---
"eve": minor
---

Add signed merge support to `gh-signed-commit` in `eve/extensions/git` for both conflict-free server-side merges (`--merge <ref>`) and locally resolved merge conflicts (`.git/MERGE_HEAD`).

`gh-signed-commit --merge <ref>` merges directly on GitHub via `POST /repos/{owner}/{repo}/merges` (including outside a local clone or in a shallow checkout) and syncs the local working tree safely. When publishing a locally resolved merge, `principalType: "app"` creates a single GitHub-verified two-parent merge commit through the Git Data API, and `principalType: "user"` automatically runs a verified server-side merge with minimal conflict preparation and resolution commits while preserving `Signed-off-by` and `Co-authored-by` trailers. `GH_SIGNED_COMMIT_VERSION` is bumped to `"6"`.

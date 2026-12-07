---
"eve": patch
---

Stop brokered `gh` and `git` commands in `eve/extensions/git` from exposing their credential placeholder through the sandbox's lease lock file or temporary path names.

Each command now generates separate random values for its placeholder token, lease lock owner, `GH_CONFIG_DIR`, and PR body file, and creates `GH_CONFIG_DIR` with `mkdir -m 0700` so an existing path is not reused. The placeholder is still present in the process environment, and the `api.github.com` lease rule has no path restriction, so anyone running as the sandbox user who reads the placeholder gets the token's full scope for the duration of the lease.

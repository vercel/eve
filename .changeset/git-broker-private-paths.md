---
"eve": patch
---

Stop brokered `gh` and `git` commands in `eve/extensions/git` from exposing their credential placeholder through the sandbox's lease lock or predictable temporary paths.

Each command now uses a random placeholder that appears in no file or argument, a new private `GH_CONFIG_DIR` that the command refuses to reuse, and pinned `core.fsmonitor`, `core.askPass`, `credential.helper`, `http.proxy`, and `http.sslVerify` git config. Other processes running as the sandbox user can still read the placeholder while a command runs, so run untrusted code in a separate sandbox.

The `github` config now rejects unknown keys, so a misspelled option fails at mount instead of being ignored. The unreleased `github.isolation` option fails with a message explaining that it can't isolate credentials on Vercel Sandbox.

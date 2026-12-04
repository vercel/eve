---
"eve": minor
---

Add an opt-in `github.isolation.user` option to `eve/extensions/git` that runs brokered `gh` and `git` commands as a dedicated sandbox user, and pin git config that repository config could otherwise override for those commands.

While an isolated command runs, the dedicated user owns the workspace so it can write there. Isolated `git` ignores system and global config and attributes, and refuses repositories whose config sets keys outside a short allowlist, such as filter drivers, includes, or signing programs. It also refuses workspaces where other users can write to a directory in the workspace or above it.

Isolation needs a sandbox provider that runs privileged commands (Vercel Sandbox, through the new `privileged` run option), an image where the user exists, and an agent user without root access. Other providers reject privileged commands.

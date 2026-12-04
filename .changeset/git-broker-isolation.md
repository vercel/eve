---
"eve": minor
---

Add an opt-in `github.isolation.user` option to `eve/extensions/git` that runs brokered `gh` and `git` commands as a dedicated sandbox user, and pin git config that repository config could otherwise override for those commands.

Isolation needs a sandbox provider that runs privileged commands (Vercel Sandbox, through the new `privileged` run option), an image where the user exists, and an agent user without root access. Other providers reject privileged commands.

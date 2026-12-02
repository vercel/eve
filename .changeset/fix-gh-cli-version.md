---
"eve": patch
---

`installCodeTooling()` and the `eve-git` sandbox image now require GitHub CLI 2.82.1 or newer and install `gh` from GitHub's official apt repository instead of Ubuntu's outdated 2.46.0 package.

Preparation now upgrades or rejects outdated `/usr/bin/gh` binaries so `gh pr edit` no longer fails on the deprecated Projects classic `projectCards` field. Thanks @hannojg for reporting this in #5856.

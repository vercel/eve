---
"eve": patch
---

`installCodeTooling()` and the `eve-git` sandbox image now install a pinned GitHub CLI release tarball (`2.106.0`) with SHA-256 verification instead of configuring an apt repository and running `apt-get`.

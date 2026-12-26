---
"eve": patch
---

`JustBashSandbox` (and `DefaultSandbox` when it selects just-bash) now advertises and exports `$EVE_SKILLS_DIR` so shell commands, `read_file`, `glob`, and `grep` resolve skill files to the same path.

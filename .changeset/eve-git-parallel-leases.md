---
"eve": patch
---

Allow concurrent same-session `eve/extensions/git` (`git__gh`) GitHub API commands with matching credential scope to share one sandbox credential lease and run in parallel instead of serializing behind one another.

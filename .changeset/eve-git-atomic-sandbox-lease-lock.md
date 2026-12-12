---
"eve": patch
---

Use POSIX `set -C` (`O_CREAT|O_EXCL`) instead of `mkdir` for `eve/extensions/git`'s sandbox credential lease lock so concurrent subagents sharing an Ubuntu 26.04 (`uutils/coreutils`) sandbox cannot both acquire the lock and clobber each other's GitHub network policy.

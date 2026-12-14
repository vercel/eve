---
"eve": patch
---

Recover from GitHub rule validation timeouts on staged merges in `eve/extensions/git` without asking for a signing key.

If GitHub times out validating incoming history, `gh-signed-commit` can try once with the incoming commit as the first parent. It still checks both parents and the resolved tree before updating the branch without force. If validation times out again, the resolution stays staged.

If the final update times out after a reverse merge and the original branch still points to its old commit, the helper saves the verified result on a new `eve-recovery/` branch. It reports that branch without marking the original update successful.

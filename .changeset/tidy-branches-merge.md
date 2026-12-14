---
"eve": patch
---

Recover from GitHub rule validation timeouts on staged merges in `eve/extensions/git` without asking for a signing key.

If GitHub times out validating incoming history, `gh-signed-commit` can try once with the incoming commit as the first parent. It still checks both parents and the resolved tree before updating the branch without force. If validation times out again, the resolution stays staged.

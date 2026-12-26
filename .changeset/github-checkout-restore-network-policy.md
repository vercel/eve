---
"eve": patch
---

GitHub channel repository checkouts now scope their temporary broker policy to `github.com` and `codeload.github.com` without a wildcard egress rule and always restore the sandbox's prior `networkPolicy` afterwards in a `try`/`finally` boundary.

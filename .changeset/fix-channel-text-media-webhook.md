---
"eve": minor
---

Make channel text splitting and sandbox line truncation grapheme-safe and code-fence-aware, enforce Chat SDK attachment size limits before downloading, forward `fetchFile` and `uploadPolicy` through `chatSdkChannel` and `messageContentOf`, and bound Twilio webhook body reads to 1 MiB.

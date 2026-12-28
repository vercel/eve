---
"eve": patch
---

Fix the experimental World actor host deriving the wrong per-run encryption key when an encrypted session created on an older deployment is opened on a newer one. The host now passes the run's creating `deploymentId` to `world.getEncryptionKeyForRun`, as the Workflow host already does.

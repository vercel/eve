---
"eve": patch
---

Update the bundled Workflow runtime and worlds to the Workflow 5.9.0 release.

Workflow 5.9.0 retains the workflow VM across steps taking custom-serialized arguments, reduces replay memory for frozen state, reuses Vercel World stream WebSockets across consecutive steps, improves retry handling on transient World errors and spec 9+ in-band writes, and fixes hook force-claim replay divergence and non-serializable error failures. With `@workflow/world-postgres` 5.5.3, run `bootstrap` before deploying the upgrade if upgrading a database created before 5.0 so migration 0034 runs.

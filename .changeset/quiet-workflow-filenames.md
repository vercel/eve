---
"eve": patch
---

Keep Workflow step IDs consistent between the workflow driver and Nitro when eve runs from compiled package files without a versioned module specifier.

Unversioned local runs now use package-relative workflow IDs rather than `rootDir`-relative IDs, so runs persisted under old unversioned IDs will not match after upgrading.

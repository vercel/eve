---
"eve": patch
---

Compile and load several apps that share a package root in one process.

Authored module bundles are now written under names unique to each app's module list, so one app no longer evaluates another's cached module. A schedule collection definition that several apps import from an installed package records one source identity per app, so the second app no longer fails with "Schedule collection source identity does not match its compiled module." Exporting the same collection from two modules of one app still fails.

---
"eve": patch
---

Resume a session that a deployment serves for another agent on the files and schedule collections of the deployment that resumes it.

The compiled-artifacts override's `materialize` may now return the source to load, and a recorded source with a materialization reference arms its schedules under the deployment's own collections when the deployment has a build of its own. Before, a session recorded under an earlier deployment could not hand off to a newer one, or kept arming its timers on a queue nothing reads.

---
"eve": patch
---

Read `agent/sandbox/` (including its `Dockerfile`) when `eve dev` and `eve eval` prepare an inline sandbox, instead of `<cwd>/sandbox`, so `DockerSandbox.dockerfile()` builds the authored image in development as it does after `eve build`.

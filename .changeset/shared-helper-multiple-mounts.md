---
"eve": patch
---

Fix `eve build` failing with "refers to multiple extension mounts" when an extension is mounted on more than one agent and app code imports a package helper that uses no mount state, such as `installCodeTooling` from the code extension.

A shared package helper that reads mount config, defines mount state or re-exports the extension handle still fails the build with an error naming the mounts.

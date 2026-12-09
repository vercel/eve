---
"eve": patch
---

Fix `eve build` failing with "refers to multiple extension mounts" when an extension is mounted on more than one agent and app code imports a package helper that does not use the extension's mount handle or mounted context, such as `installCodeTooling` from the code extension.

Such a helper loads once, unbound to any mount, so the build still fails with an error naming the mounts when a shared helper imports the extension handle (for example to read its config) or uses `eve/context` state, because the compiler cannot tell which mount it belongs to.

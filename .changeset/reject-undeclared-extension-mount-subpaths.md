---
"eve": patch
---

Reject extension mounts that import undeclared package subpaths with a `discover/extension-mount-subpath-unsupported` diagnostic instead of silently mounting the package root.

Thanks @carlosraphael for reporting this in #6984.

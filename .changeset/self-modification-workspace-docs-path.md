---
"eve": patch
---

Resolve the installed `eve` documentation path from the enclosing package tree in local `self__modify` instructions and trace analysis, so workspace-member agents without a local `node_modules` directory can read `eve` docs.

Thanks @pedroalecto for reporting this in #6208.

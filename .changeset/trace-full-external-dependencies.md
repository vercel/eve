---
"eve": patch
---

Copy the complete package of each `build.externalDependencies` entry into hosted output, so files no module imports (such as `.wasm` assets) are available to `eve start` and deployments as they are in `eve dev`.

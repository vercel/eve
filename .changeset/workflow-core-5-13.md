---
"eve": minor
---

Update eve's bundled Workflow SDK to `@workflow/core` 5.13.1, add experimental QuickJS VM opt-in via `WORKFLOW_VM=quickjs` or `experimental.workflow.vm: "quickjs"`, and export `lock` and its error classes from `eve/experimental/workflow`.

Enabling QuickJS bundles the verified `quickjs-wasi` engine assets and prebuilt baseline heap with the workflow route while leaving default Node builds free of QuickJS JS and WASM assets, preserves deeply frozen session state by reference across QuickJS steps, and lets `WORKFLOW_VM=node` roll back a QuickJS build at runtime (opting in with `WORKFLOW_VM=quickjs` requires setting it at both build time and runtime for deployed builds). Also updates `@workflow/errors` to 5.3.2, `@workflow/world` to 5.5.2, `@workflow/world-local` to 5.7.2, `@workflow/world-postgres` to 5.8.1 (within the existing `>=5.5.0 <5.9.0` peer range), and `@workflow/world-vercel` to 5.13.1.

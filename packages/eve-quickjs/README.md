# @eve/quickjs

Companion package supplying the verified QuickJS-WASI runtime binary assets (`quickjs.wasm`, `encoding.so`, `headers.so`, `url.so`, and `structured-clone.so`) for `eve`'s experimental QuickJS workflow VM (`experimental.workflow.vm: "quickjs"` or `WORKFLOW_VM=quickjs`).

```bash
pnpm add @eve/quickjs
```

Once installed alongside `eve`, production and local workflow builds automatically resolve `@eve/quickjs`, verify every binary's SHA-256 digest against `@workflow/core`, and generate prebuilt QuickJS baseline snapshots when enabled.

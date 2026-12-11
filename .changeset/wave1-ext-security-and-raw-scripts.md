---
"@eve/self-improvement": patch
"@eve/agent-browser": patch
"eve": patch
---

Fix non-persistent sandbox network policy leases and pre-read byte limits in `@eve/self-improvement`, abort timed-out sandbox commands in `@eve/agent-browser`, and embed built-in computer-use and git sandbox scripts as raw asset imports.

In `@eve/self-improvement`, `checkout` now passes `{ persist: false }` on both network policy updates so temporary GitHub credentials are never persisted as the sandbox default, `captureFiles` rejects files exceeding `maxBytes` during the pre-read probe before buffering bytes, revert publication failures log `errorSummary(error)`, `Report.status` is narrowed to an explicit union, and shared cycle decision logic lives in `extension/lib/cycle/decide.ts`. In `@eve/agent-browser`, `withDeadline` now composes `AbortSignal.timeout` with `ctx.abortSignal` via `AbortSignal.any` and passes that signal into `sandbox.run` so timed-out browser commands abort instead of leaking processes. In `eve`, `build-rolldown.mjs` and extension distribution builds support `?raw` asset imports for the extracted computer-use driver and signed-commit scripts, and `COMPUTER_USE_REVALIDATION_KEY` hashes the embedded driver source bytes.

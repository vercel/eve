---
"eve": patch
---

Fix CLI init/deploy/shutdown/Bun handling, code-mode error preservation, `eve__tool` required `input`, `ask_question` option IDs, event key validation, OTel `modelInput` snapshotting, and eval session cleanup.

- Require definitive agent root markers (`agent.*`, `instructions.*`, `system.*`) at project root in `eve init` so Next.js projects with `hooks/` initialize cleanly.
- Treat `EACCES`/`EPERM` spawn failures as `cli-missing` during Vercel CLI auth checks.
- Reject Bun only for `eve dev` in `bin/eve.js`, allowing `eve build` and `eve start` under Bun.
- Wire `onForceStop` / `forceClose` on a second `SIGTERM`/`SIGINT` so `eve start` does not orphan its server child.
- Await in-flight `__bridge` promises in code-mode `wrapProgram` `catch` blocks so thrown errors are not masked by `RUN_DETACHED_BRIDGE_REQUEST`.
- Require `input` on `eve__tool` and update runtime hints and tests accordingly.
- Support optional stable `id` per option on `ask_question`.
- Reject unknown event keys in hooks, channels, and Slack renderers while preserving removed-key migration diagnostics.
- Lazily project `URL`, `Uint8Array`, and `ArrayBuffer` values in `modelInput` snapshots for OTel `runtimeContext` resolvers.
- Track eval-created vs attached sessions and end eval-created sessions on case finish or failure.

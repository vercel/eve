---
"eve": patch
---

Fix packed self-modification bundle deduplication, atomic `eve add` rollback across transitive registry dependencies, and `@opentelemetry/api` `^1.0.0` version deduplication.

Preserved package-private `#` imports under `src/self-modification/` during `dist/src` compilation so packed apps mounting `eve/extensions/self-modification/{local,remote}` keep `eve` internals external instead of bundling a second copy and retain portable-bundle `#` validation. Planned and conflict-checked the full transitive dependency graph before snapshotting in `eve add` so failed installs roll back dependency and env files cleanly. Lowered `eve`'s `@opentelemetry/api` dependency range from `^1.9.0` to `^1.0.0` so apps pinned below `1.9` share one OpenTelemetry singleton.

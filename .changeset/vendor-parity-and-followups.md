---
"eve": patch
---

Fix packed self-modification bundle deduplication, atomic `eve add` rollback across transitive registry dependencies, and direct dependency floors (`@opentelemetry/api` `^1.3.0`, `zod` `^4.6.7`).

Preserved package-private `#` imports under `dist/src/self-modification/` so packed apps mounting `eve/extensions/self-modification/{local,remote}` keep `eve` internals external without colliding with Nuxt's `#shared/*` alias and retain portable-bundle `#` validation. Planned and conflict-checked the full transitive dependency graph inside `eve add`'s install transaction so failed installs emit structured headless failure events and roll back dependency and `.env*` files safely with preserved permissions. Lowered `@opentelemetry/api` from `^1.9.0` to `^1.3.0` for singleton deduplication and raised `zod` from `^4.6.6` to `^4.6.7` for clean npm provenance.

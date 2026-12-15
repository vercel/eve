---
"eve": patch
---

Update eve's bundled Workflow SDK to `@workflow/core` 5.11.0, so `eve start` accepts `@workflow/world-postgres` 5.7.0 and other Worlds that declare spec version 11 instead of failing at startup.

New runs on the local world, Vercel Workflow, and `@workflow/world-postgres` 5.7.0 now start at spec version 11. eve declares `@workflow/world-postgres` as an optional peer dependency (`>=5.5.0 <5.8.0`), so package managers warn about a release this eve version doesn't support. Run `bootstrap` when you upgrade to `@workflow/world-postgres` 5.7.0 to apply its new migration.

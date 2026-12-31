# Production build host invariants

eve's production host is built directly with Rolldown from one typed `HostSpec`, one ordered plugin
list, and one route table. Review and `pnpm guard:invariants` enforce these rules:

1. **The build host is production-only.** Local `eve dev`, `eve eval`, and `eve acp` run in-process
   and must never import `#internal/build/*` (Rule 99).
2. **One ordered, filtered plugin list per build.**
   - Every eve build plugin uses hook `filter`s, except where it truly needs every id.
   - Authored-source builds share one plugin factory (`host-plugins.ts`).
   - External non-builtin packages are traced on demand via vendored `nf3` only when emitted chunks
     actually import them.
3. **Every eve-owned virtual id uses `#eve/`.** No ad hoc prefixes. Route and task virtual module
   ids end in `.mjs`, because Rolldown infers module type from the id's extension and an id can
   embed an authored route path (#5742).
4. **Tests protect behavior.** Production code has no seams that exist only for tests.

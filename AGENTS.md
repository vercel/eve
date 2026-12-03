# AGENTS.md

Always style the framework name as `eve`, lowercase, in copy, docs, prompts, comments, and headings.

## Commands & local iteration

- Before finishing a code change, run `pnpm fmt && pnpm check` (`pnpm check` runs `oxlint`, `typecheck`, and `guard:invariants`), plus `pnpm docs:check` when touching `docs/`.
- Always pass the tier config for single-file Vitest runs in `packages/eve` (bare `vitest` resolves `#*` against stale `dist/`):
  `pnpm --filter eve exec vitest run --config vitest.<unit|integration|scenario>.config.ts <path> [-t "<name>"]`
- If `#compiled/*` changed, run `pnpm build:compiled` first.
- Scope local test runs to touched files; leave full integration, scenario, and conformance tiers to CI.

## Testing tiers

Pick the tightest tier that expresses the assertion:

- **Unit** (`src/**/*.test.ts`): pure logic, no filesystem writes, subprocesses, or network.
- **Integration** (`src/**/*.integration.test.ts`): multi-module in memory. Mark first line `// @linux-only: <reason>` only when OS behavior is identical across platforms.
- **Scenario** (`src/**/*.scenario.test.ts`, `test/scenarios/`): real subprocess, HTTP port, or bundler. Build/packaging files must be listed in `packages/eve/vitest.scenario-shared.ts`.
- **E2E** (`e2e/fixtures/*/evals/`): CI-only `eve eval` suites; keep prompts benign and process-oriented, and never set `VERCEL_TEAM_ID` at build.

## Architecture & API discipline

- Keep `execution/` and `harness/` lean; extend via hooks and internal ports rather than widening core loops.
- Wrap third-party dependencies in eve-owned surfaces; prefer vendoring from `devDependencies` over runtime dependencies.
- Stable public APIs follow semver (prefer additive changes, deprecate before removing in a major); experimental and internal APIs carry no semver promise.
- Derive names from file paths; name definitions for the protocol they target (e.g. `defineMcpClientConnection`).
- All runtime behavior lives in `packages/eve`, never in emitted/generated code.
- `guard-invariants-baseline.json` counts and allowlists may only shrink, never grow.
- Security baseline: authorize every access server-side keyed to the resource ID; never render untrusted input as raw HTML; keep client errors generic and logs free of secrets/PII; bound untrusted loops/reads/sizes; validate outbound URLs against SSRF.

## Git, changesets, & docs

- Sign commits with `git commit -s` (verified signature + DCO trailer).
- Changes touching `packages/eve` or bundled private extensions (`packages/eve-{code,computer-use,custom-skills,git}`) require a `.changeset/*.md` targeting `"eve"` (`patch` for fixes/no new API, `minor` for additive public API, `major` only for breaking stable API) opening with one release-note sentence.
- PR descriptions: short Summary leading with why + flat Changes bullets (public API first); never include Validation, Test plan, or Checklist sections; never create an issue solely for a PR.
- Docs (`docs/`): Title Case page `title`/`meta.json`, sentence case headings, framework-agnostic `.md`. Bugfixes/internal changes may not net-add docs/JSDoc lines (`pnpm guard:docs-budget`).

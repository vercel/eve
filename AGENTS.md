# AGENTS.md

Guidance for coding agents (and humans) working in this repository. For setup,
PR workflow, and release details, see [CONTRIBUTING.md](./CONTRIBUTING.md).

## About eve

eve is a filesystem-first framework for durable backend AI agents authored as a
directory on disk. See [README.md](./README.md) and [`docs/`](./docs).
Always style the framework name as `eve` (lowercase) in copy, docs, prompts,
comments, and headings.

## Repository layout

- `packages/eve` — core framework and `eve` CLI
- `packages/eve-catalog` — internal, unpublished integration catalog
- `packages/eve-code` — `@eve/code`, internal source for `eve/extensions/code`
- `apps/fixtures`, `apps/frameworks`, `apps/templates`, `apps/docs` — fixtures, framework integrations, templates, docs site
- `docs` — published documentation; `examples` — workspace example agents
- `e2e/` — fixture-owned `eve eval` suites; `research` — issue-backed plans

## Git workflow

- Commits must be cryptographically signed with a GitHub-verified key and carry
  the DCO `Signed-off-by` trailer (`git commit -s`; amend with
  `git commit --amend -s --no-edit` if missing).
- Draft or update PR descriptions with the
  [`gh-pr-description`](./.agents/skills/gh-pr-description/SKILL.md) skill:
  short reviewer-oriented Summary + flat Changes list (public API first),
  linking any existing issue/discussion. Never add a Validation, Test plan, or
  Checklist section, and never create an issue solely for a PR.
- Use [`pr-simplify`](./.agents/skills/pr-simplify/SKILL.md) when asked to
  simplify a PR or branch with fresh eyes.
- Use [`pr-shepherd`](./.agents/skills/pr-shepherd/SKILL.md) only when
  explicitly asked to shepherd, land, merge, or get a PR green—never start it
  automatically after implementation or opening a PR.

## Commands

```sh
pnpm install            # install workspace dependencies
pnpm build              # build all packages
pnpm dev                # watch build + weather fixture on an available local port

pnpm fmt                # oxfmt
pnpm lint               # oxlint (auto-fixes)
pnpm typecheck          # TypeScript across the workspace
pnpm guard:invariants   # mechanical code-invariant checks (CI)
pnpm guard:eve-core     # @eve/core closure, bundle budget, and banned type-edge ratchet (CI)
pnpm guard:docs-budget  # fixes/internal changes cannot grow docs (pre-commit & CI)
pnpm docs:check         # docs frontmatter, nav, and 20 KB per-page cap

pnpm test:unit          # unit tests (<3s)
pnpm test               # unit + integration
pnpm test:integration   # integration tests (slow; leave full runs to CI)
pnpm test:scenario      # eve dev/start + shell/fs scenarios (Turbo builds prereqs)
pnpm test:build         # framework, production, and packaging builds
pnpm test:public-types  # type checks of published declarations
pnpm test:webchat       # web chat template in headless Chromium
pnpm test:e2e           # fixture-owned eve eval suites (CI only)
pnpm test:tui           # TUI smoke scripts (not e2e)
pnpm perf:observe       # V8 CPU/heap profiler across 4 production workloads (--base origin/main)
```

Run `pnpm fmt`, `pnpm lint`, and `pnpm typecheck` frequently, plus unit tests
for behavioral changes. Do not run whole integration, scenario, or
multi-channel suites (such as channel conformance) locally unless explicitly
needed—scope local runs with a file path and `-t` filter and leave full suites
to CI. Non-behavioral edits (copy, typos, small reorganizations) need no local
integration or scenario runs.

## Agent-ready product principles

1. **Docs first.** Keep every `docs/` Markdown page at or below **20,000 bytes**
   (~5,000 tokens; enforced by `scripts/check-doc-size.mjs`) so agents can read
   a page in one tool call without truncation; split larger topics.
2. **Smooth auth.** Eliminate hidden prerequisites, unset keys, and interactive
   OAuth assumptions that stall autonomous runs.
3. **Actionable errors.** Make error messages precise enough for an agent to
   self-correct.
4. **Non-interactive CLIs.** Avoid TTY checks and interactive prompts with no
   flag/non-interactive path.
5. **Discoverable surfaces.** Expose `llms.txt`, typed SDKs, MCP servers, and
   machine-readable specs.
6. **Better for agents, better for humans.** Clear docs, sharp errors, and sane
   defaults serve both.

## Coding principles

1. **Public APIs are sensitive.** Public API changes usually require a
   `research/` plan, e2e coverage for golden paths and failure modes, and clear
   docs.
2. **Lean, pure core.** `packages/eve/src/kernel/` holds pure, synchronous
   decision functions (`decideNext`, `decideAfterModel`, `sessionWait`,
   `parksBeforeTurn`, `work-phase`, `session-state`) called by the
   straight-line `driveKernel` in `execution/core/kernel-host.ts`. Never add I/O,
   vendor/provider logic, `#context` reads, or `async` code to `src/kernel/`—
   return a decision and perform its I/O in `src/execution/`. Enforced at zero
   baseline by `pnpm guard:invariants` (Rules 50–51, 60–63, 70–71).
3. **KISS.** Choose the simplest, most legible design.
4. **Code is liability.** Reuse shared abstractions and contain accidental
   complexity.
5. **Wrap third-party dependencies.** Never expose third-party APIs as eve
   public APIs. Keep `eve` runtime `dependencies` to `nitro`, `rolldown`, `zod`,
   and `@opentelemetry/api`; pass `rolldown` to Nitro via `deps.paths` so Nitro
   never resolves/installs packages on demand. List internal vendored packages
   in `devDependencies` and govern them through `packages/eve/vendor.policy.mjs`
   (built into `dist/vendor/` with generated `THIRD_PARTY_NOTICES.txt` and SBOM).
   Never grow optional `peerDependencies` on `eve`—ship heavy opt-in runtimes
   and channels as companion `@eve/*` packages that peer on `eve`.
6. **Semantic versioning on stable APIs.** Break stable public APIs only in a
   major release; prefer additive changes or ship a replacement beside a
   `@deprecated` API. See the
   [stability policy](./docs/reference/typescript-api.md#stability-policy)
   (experimental and internal APIs carry no compatibility promise).
7. **Derive names from file paths.** Identifiers come from disk paths
   (`agent/connections/linear.ts` → `"linear"`), not redundant `name` fields.
8. **Name definitions by protocol.** Use `defineMcpClientConnection`, not
   `defineConnection`.
9. **Runtime lives in `eve`.** Never rely on emitted/generated code for runtime
   behavior.
10. **Comments document public API only.** In `packages/`, allow only JSDoc on
    published exports (and referenced types), tool directives (`@ts-expect-error`,
    `// @linux-only:`), and third-party license notices (`/*! ... */`,
    `@license`, `SPDX-License-Identifier`). Every published export needs JSDoc;
    never add inline comments during fixes/refactors—encode invariants as types,
    named asserts, or `guard:invariants` rules (Rules 67–68, zero baseline).
11. **Data-driven Nitro host.** Follow
    [`packages/eve/src/internal/nitro/AGENTS.md`](./packages/eve/src/internal/nitro/AGENTS.md)
    when touching `internal/nitro/`.

12. **Sealed `@eve/core`.** `pnpm guard:eve-core` bundles
    `embed/core-entry.ts` with Rolldown to enforce core's closure (`compiled=[]`,
    zero `node:*`), banned type-import ceiling (`0`), and coarse dependency-leak
    alarms for `bare-core` (`<= 50 KB` min) and `@eve/core` (`<= 750 KB` min —
    never code-golf for bytes). `HostPorts` are narrow core-owned
    interfaces—never `typeof <non-core impl>`, new ambient globals, or
    `StepRuntime`/`SessionStore` callbacks that let hosts drive core transitions.
13. **One fact, one home.** `CallReceipt` owns call settlement,
    `kernel/wait.ts` (`sessionWait()`) is the sole wait authority, and
    `kernel/decide.ts` (`decideNext()`) drives a straight-line host loop—no
    shadow ledgers, duplicate wait predicates, or phase-machine ping-pong.
14. **Intent before effect.** Durable hosts persist intent before irreversible
    local side effects, publish each commit as an atomic prefix, and scope
    reply/waiter ownership to the active fence (generation) and `deliveryId`.
15. **Policy as harness, safety below `extends: false`.** Operational defaults
    are named `defaultEveHarness` layers users can override or disable;
    config-declared safety (`limits.sessionUsage`, approval responder
    authorization, OAuth sign-in) and authored instructions/tools sit below
    `extends: false`. `defineHarness({ on })` is observer-only: handler errors
    are logged and never fail a turn.
16. **Quarantine backcompat.** Keep legacy checkpoint and wire compatibility in
    `packages/eve/src/backcompat/`, one folder per legacy format, with its
    sunset condition in the changeset that adds it. Never import backcompat
    from `@eve/core`, `kernel/`, `harness/`, `definitions/`, or `embed/`.

`pnpm guard:invariants` and `pnpm guard:eve-core` run in CI; fix violations
rather than raising baselines (`guard:invariants` and `bannedTypeEdges` ceilings
may only shrink; `bare-core` `50 KB` and `@eve/core` `750 KB` are coarse leak alarms).

## Research plans

Plans in `research/` require `issue`, `status`, and `last_updated` frontmatter.
Focus on the proposed authoring API, externally observable semantics,
boundaries, data flow, and invariants (use a compact diagram when helpful);
skip speculative implementation detail and task inventories.

## Testing

Use [`test-audit`](./.agents/skills/test-audit/SKILL.md) when writing,
reviewing, or pruning tests. Pick the tightest tier:

- **Unit** (`src/**/*.test.ts`): pure colocated logic; no fs writes,
  subprocesses, or real network.
- **Integration** (`src/**/*.integration.test.ts`): multi-module in memory.
- **Scenario** (`src/**/*.scenario.test.ts`, `test/scenarios/`): real
  subprocesses, HTTP, or bundling across `vitest.scenario.config.ts` (running
  eve), `vitest.build.config.ts` (`framework-fixtures`, `framework-builds`,
  `production-build`, `packaging`), and `vitest.public-types.config.ts`. New
  scenario files run eve unless listed in `packages/eve/vitest.scenario-shared.ts`.
- **E2E** (`e2e/fixtures/*/evals/`): CI-only fixture evals (`e2e-local` runs
  `real-model` evals; world suites run `EVE_E2E_MODEL=mock`). Write
  model-facing eval prompts as benign, process-oriented narratives (e.g., Alice
  and Bob), and never set `VERCEL_TEAM_ID` at build. TUI smoke tests live in
  `packages/eve/test/tui-client` (`pnpm test:tui`). Read
  [`e2e/README.md`](./e2e/README.md) before adding or editing evals.

**Windows CI:** Every integration file runs on Windows unless line 1 is
`// @linux-only: <reason>`. Mark a file only if none of its tests touch
OS-sensitive surfaces (paths/links, watchers, processes/signals, module loading,
bundling, CLI, dev host, or on-disk Workflow World).

**Single-file / filtered runs must pass the tier config** (only
`vitest.<tier>.config.ts` aliases `#*` imports to `./src`; bare `vitest run`
hits stale `./dist`):

```sh
pnpm --filter eve exec vitest run --config vitest.unit.config.ts <path> [-t "<name>"]
# or vitest.integration.config.ts | vitest.scenario.config.ts | vitest.build.config.ts --project <name> | vitest.public-types.config.ts
```

Run `pnpm sync:extensions` first if you changed built-in extension sources. Never commit
fixture trees under `packages/eve/test/fixtures/`—define scenario apps inline
as `ScenarioAppDescriptor` objects.

**Test truth over ceremony.** Prefer real `createCoreSession` +
`createScriptedModel` + `memory()` sessions over synthetic host simulators, and
rely on the global unit `registerStreamContractChecker` for stream contracts.
Never assert inside observer or event callbacks whose errors the runtime
catches and logs—collect violations and assert outside. Never add test-only
hooks or flags to production signatures.

## Templates

Keep `packageManager` aligned with root `package.json` and the `eve` dependency
pinned to the same published version across every template (including nested
packages), regenerating `pnpm-lock.yaml` in the same PR. See
[`apps/templates/README.md`](./apps/templates/README.md).

## Documentation

- Update `docs/**` alongside public behavior changes and run `pnpm docs:check`.
- **Docs budget (`pnpm guard:docs-budget`):** When changing `packages/` without
  a `minor`/`major` changeset, lines added to `docs/` Markdown and JSDoc cannot
  exceed lines deleted—do not document fixes (use the changeset); put larger
  docs fixes in a docs-only PR.
- Route moves: update authored links and add permanent redirects from old HTML
  and Markdown URLs.
- Sidebar order lives in `docs/meta.json`. Use Title Case for `title`
  frontmatter and `meta.json` sections, sentence case for in-page headings, and
  framework-agnostic Markdown unless `.mdx`.

## Changesets & contributor credit

- Add `pnpm changeset` only when a PR changes user-visible behavior,
  performance, or the public API of a published package (`patch` for
  user-facing fixes/perf, `minor` for additive public API, `major` only for
  breaking stable API; never `major` for experimental/internal). Do not add a
  changeset for pure refactors or type/file moves with no user-visible effect,
  for unpublished or inaccessible internal surfaces (such as in-memory or
  embedded runtime code not exported in `package.json`), or for docs-only,
  test-only, internal-tooling, and fixture PRs.
- Start the changeset body with one release-note sentence written for an
  external reader with no repo or milestone context—never use internal jargon,
  wave/phase labels, or unexported symbol names. Keep bugfix changeset
  summaries high-level and user-facing: describe the user-visible outcome
  concisely rather than listing internal helpers, file names, or
  implementation details. When a PR includes multiple independent user-facing
  changes, add one short `.changeset/*.md` file per independent change so each
  gets its own top-level bullet in `CHANGELOG.md`. PRs with changesets
  must prefix the PR title (and squash-merge subject) with `feat:`, `perf:`,
  `fix:`, `docs(feature):`, `docs(bugfix):`, or an internal type (`chore:`,
  `refactor:`, `test:`, `ci:`, `build:`, `internal:`). Validate with
  `pnpm guard:invariants`. See
  [Changeset summaries](./CONTRIBUTING.md#changeset-summaries).
- When building on an **external** (non-maintainer / non-Vercel) contributor's
  issue, prompt, plan, or closed PR, thank them by `@handle` in the changeset
  (or PR description if no changeset), link their issue/PR, and add
  `Co-authored-by` when following their code or plan. Never add `Thanks @handle`
  credits for core `eve` developers or teammates. See
  [Crediting contributors](./CONTRIBUTING.md#crediting-contributors).

## Security

Use established codebase patterns for these baseline invariants:

- **Server-side resource auth (IDOR):** Verify the caller's session against the
  specific requested resource ID—never trust client-supplied IDs, roles, or
  `isAdmin` flags.
- **No untrusted HTML (XSS):** Use framework escaping or an explicit sanitizer;
  never use `dangerouslySetInnerHTML`, `innerHTML`, or HTML template literals
  with untrusted input.
- **Safe errors & logs:** Keep client errors generic; send stack traces, SQL,
  internal hosts, tokens, and user data to server logs only, and never log
  secrets, credentials, or PII in cleartext.
- **Bound untrusted work:** Cap request-driven loops, pagination, recursion,
  and body/file reads (page size, timeout, max depth, max bytes).
- **SSRF protection:** Validate outbound destinations before fetching—block
  user-supplied fetch/webhook/import destinations from reaching internal
  resources, using existing project helpers.

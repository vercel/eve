---
issue: https://github.com/vercel/eve/issues/7292
status: proposed
last_updated: "2026-12-20"
---

# First-principles vendoring architecture for eve

## The short version

Vendoring is a real product advantage for `eve`: `eve@1.21.0` + `ai` + `zod` installs **22 packages (72.0 MB / 6,358 files) in ~2.8 s**, whereas moving `eve`'s core runtime dependencies (`@workflow/*`, `@opentelemetry/otlp-transformer`, `@vercel/*`) into normal npm `dependencies` explodes a default install to **119+ packages (~112 MB / ~12,000+ files / ~5.5 s)**, and adding optional `peerDependencies` triggers npm <11.20's uninstalled-peer packument storm (~450 MB of metadata for `@vercel/connect` alone, fixed in #6453).

**We are keeping vendoring—and replacing everything about how `eve` does it.**

Today's vendoring pipeline (`packages/eve/scripts/vendor-compiled/`, 87 files / 3,926 LOC) has grown into a shadow `node_modules` tree (`#compiled/*` + `.generated/compiled/`) with 55 hand-written per-package scripts, 19 standalone bundle silos that duplicate `undici`/`zod`/`@vercel/oidc`/`jose`/`semver`, 495 generated `.d.ts` files where 96% are thrown away at pack time, 13 build-time monkey patches, broken singletons (`zod`, `@opentelemetry/api`), stripped license headers, and multi-megabyte CLI/niche bloat (`@shadcn/registry` 3.79 MB, `@photon-ai/chat-adapter-imessage` 2.22 MB, two QuickJS WASM runtimes ~2.4 MB).

This plan replaces that entire pipeline with a clean, declarative, two-pass Rolldown architecture:

1. **Ordinary bare npm imports in `src/`.** Delete `#compiled/*`, `.generated/compiled/`, all 87 `scripts/vendor-compiled*` files, Vitest `#compiled/*` aliases, and `.generated/compiled` CI caches. `tsc`, `vitest`, `tsc --watch`, and `--conditions=eve-source` resolve directly from `packages/eve/node_modules`.
2. **One declarative policy file (`packages/eve/vendor.policy.mjs`, ~100 LOC) + two-pass Rolldown build.**
   - **Pass 1 (`src/` → `dist/src/`, `preserveModules: true`)** preserves `eve`'s filesystem contract (workflow discovery, legacy workflow IDs, Nitro path resolution, built-in extensions, 1:1 `.d.ts` alignment), collects the **exact imported value bindings** per vendored specifier, and rewrites edges to directory-relative facades (`../../vendor/<id>.js`).
   - **Pass 2 (collected narrow facades → `dist/vendor/` + `dist/vendor/_chunks/`)** runs **one unified code-splitting, tree-shaking Rolldown build** across all vendored dependencies (with narrow named facades that shrink `@chat-adapter/slack` from 510 KB → 21.8 KB and `@chat-adapter/twilio` from 27.4 KB → 8.1 KB automatically), externalizing contract packages (`zod`, `@opentelemetry/api`, `ai`), emitting an automated CycloneDX SBOM and `THIRD_PARTY_NOTICES.txt`, and failing CI on duplicate versions or unlisted bare imports.
3. **Zero vendored `.d.ts` files.** Delete `createDeclarationCopier` and all 21 hand-written `.d.ts` stubs. Keep `prune-declarations.mjs` (which prunes ~1,580 internal `eve` `.d.ts` files and checks `nodenext` + `bundler`) and add a hard gate forbidding any surviving public `.d.ts` from importing a vendored package.
4. **Four direct runtime `dependencies` (`nitro`, `rolldown`, `zod`, `@opentelemetry/api`).** Moving zero-dependency `zod` and `@opentelemetry/api` to `dependencies` adds only **+1 net package (~95 KB)** to `eve init`, deduplicates cleanly across npm, pnpm, and bun, survives peerless `npx`/`bunx`/`yarn dlx` installs, deletes 278 LOC of OTel `node_modules`-walking hacks, deletes `eve-zod-no-eval`, and fixes live `instanceof z.ZodType` bugs.
5. **Zero-Zod browser client (#7292 & #5365), in-tree replacements, and companion `@eve/*` packages.** Remove Zod from the 7 browser-reachable files (runtime and types), replace `@shadcn/registry`, `@vercel/sdk`, and static AI provider tool descriptors in-tree, delete 3 dead modules and 4 `typeOnly` shims, and move opt-in multi-MB runtimes (`@eve/quickjs`, `@eve/channel-photon`) into companion packages that peer on `eve`—never reverse optional peers on `eve`.

```text
  src/**/*.ts  (normal bare npm imports: "zod", "@workflow/core", "commander", ...)
       │
       ├──► tsc / vitest / tsc --watch / --conditions=eve-source
       │      └─ Resolves natively from packages/eve/node_modules
       │         (ZERO .generated/compiled, ZERO pre-build, ZERO vitest #compiled aliases)
       │
       └──► pnpm build (one declarative packages/eve/vendor.policy.mjs, ~100 LOC)
              │
              ├─ Pass 1: Rolldown (src/ -> dist/src/, preserveModules: true)
              │    • External (never bundled): nitro, rolldown, zod, @opentelemetry/api,
              │      ai, existing framework/optional peers, node:*, eve/*, #*
              │    • Vendored devDeps: collects exact imported value bindings per
              │      specifier; rewrites edges to directory-relative `../../vendor/<id>.js`
              │    • Unlisted bare imports (vitest, typescript, etc.) -> HARD BUILD ERROR
              │
              ├─ Pass 2: Rolldown (collected narrow facades -> dist/vendor/ + _chunks/)
              │    • ONE unified code-splitting + tree-shaking node graph
              │      (tiny neutral graph strictly for Workflow VM entries if required)
              │    • Externalizes contract packages (`zod`, `ai`, `@opentelemetry/api`)
              │      inside vendored code too -> defeats upstream ~4.6.7 / exact pins
              │    • Emits dist/vendor/sbom.cdx.json + dist/THIRD_PARTY_NOTICES.txt
              │    • BuildEnd gates: duplicate-version ratchet, SPDX license allowlist,
              │      no package.json / node_modules segments, inlined-Zod/undici scan
              │
              └─ Pass 3: tsc -p tsconfig.build.json -> prune-declarations.mjs .package
                   • Prunes unreachable internal .d.ts + validates nodenext & bundler
                   • Hard gate: 0 surviving .d.ts may import a vendored package
```

## Measured baseline

All baseline figures distinguish between published npm artifacts and the local workspace checkout:

| Surface                                 | Measurement                                                         | Notes                                                                                                                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published npm `eve@1.21.0` tarball      | **7.34 MB** (`7,340,048 B`) compressed; `24.76 MB` unpacked         | `dist/` = `22.48 MB`; `dist/src/compiled/` = **`14.62 MB` (65.0%)**; **0** zombie directories.                                                                                                                              |
| Local `.generated/compiled/`            | **763 files, 20.22 MiB** (`21.20 MB`)                               | Includes **6 stale scoped directories** (`1.83 MiB` generated; `1.25 MB` surviving into local `.package/dist/`) left by `pruneStaleCompiledEntries()` checking only top-level segments (`@ai-sdk`, `@vercel`, `@workflow`). |
| Vendor pipeline code                    | **87 files, 3,926 LOC**                                             | 66 `.mjs` files (3,234 LOC) + 21 hand-maintained `.d.ts` files (692 LOC) across 55 `MODULES` (31 shared, 19 standalone silos, 5 `typeOnly`).                                                                                |
| Declaration pruning today               | **495 → 20** compiled `.d.ts`; **2,282 → 702** non-compiled `.d.ts` | `prune-declarations.mjs` deletes 96% of vendored `.d.ts` and 1,580 unreachable internal `eve` `.d.ts` files (1.56 MB).                                                                                                      |
| Default `eve` install (npm, warm cache) | **22 packages / 72.0 MB / 6,358 files / 2.8 s**                     | `eve@1.21.0` + `ai` + `zod`. Unvendoring core runtime deps regresses this to **119+ packages / ~112 MB / ~12,000+ files / ~5.5 s**.                                                                                         |
| Browser client Zod overhead (#7292)     | **368 KB raw / 89 KB compressed**                                   | Measured on `eve@1.9.0` + Next.js 16.5 (Turbopack): pre-bundled `#compiled/zod` loaded alongside the app's tree-shaken `zod` (17 KB raw / 7 KB compressed).                                                                 |
| `apps/fixtures/weather-agent/.output`   | _Stale on disk (Nov 17, 2026)_                                      | Predates #6710 (lazy OIDC), #7175 (OTel sharing), and #8068 (undici removal). Must be rebuilt cleanly in Spike 0 before locking numeric Nitro budgets.                                                                      |

### Specific pathologies fixed by this redesign

1. **Standalone silos & cross-chunk duplication:** Only 3 modules (`zod`, `@opentelemetry/api`, `@workflow/errors`) declare `sharedSpecifiers` and 19 modules build standalone, duplicating `undici` (3×), `zod` (5–6× including opaque pre-bundled Zod inside `@vercel/cli-config@0.6.1`), `@vercel/oidc` (4 versions across transitive deps), `semver` (3×), `jose` (3×), `ws`, `mime-db`, `ajv`, `ms`, and `devalue`.
2. **Whole-root over-bundling:** Bundling `export *` roots pulls dead sub-trees into every install—measured via in-memory Rolldown dry runs, narrowing to `eve`'s actual imported bindings cuts `@chat-adapter/slack` from **510,201 B → 21,810 B** (23× smaller) and `@chat-adapter/twilio` from **27,350 B → 8,145 B** (3.4× smaller).
3. **Oversized CLI & niche payloads in core `eve`:** `@shadcn/registry` (3.79 MB: Babel, PostCSS, recast, undici, private Zod), `@photon-ai/chat-adapter-imessage` (2.22 MB published / 3.06 MB narrowed), and two separate QuickJS WASM engines (`run` 982 KB with `quickjs-wasi@3.6.0` + `@workflow/core/quickjs-assets/` 1.05 MB with `quickjs-wasi@3.10.0` + 223 KB runtime, added in #8080).
4. **Dead entries & zombie leaks:** `env-runner` (0 prod imports; already a dep of `nitro`), `immer` (1 unit test only), `zod-validation-error` (0 repo references), and `pruneStaleCompiledEntries()` leaking removed scoped directories across local/cached builds.
5. **Broken contract singletons & live bugs:**
   - `@opentelemetry/api` required 184 LOC of `node_modules` directory walking in `entries/@opentelemetry/api.mjs` + ~94 LOC of duplicated resolution in `hosted-graph-plugin.ts`.
   - Vendoring `zod` causes `schedules/tools/collection.ts:152` (`payload instanceof z.ZodType`) to fail against user Zod schemas, triggers browser double-Zod (#7292), and forced the `eve-zod-no-eval` CSP string-replace patch (#5365).
6. **Build-time patch drift & stripped licenses:** 13 Rolldown plugins across 11 files patch compiled upstream `dist/` files only in production builds (diverging from `vitest`/`eve-source`), while `comments: false` strips license notices from 50+ bundled transitive packages without generating a unified `THIRD_PARTY_NOTICES.txt` or SBOM.

## Target architecture

### 1. Why `preserveModules: true` stays for `eve`'s own `src/`

Five hard codebase contracts depend on `dist/src/**` mirroring `src/**`:

1. **`WorkflowBundleBuilder`** (`src/internal/workflow-build/builder.ts:79-86`) scans `dist/src/hosts/workflow/` and `dist/src/backcompat/` on disk via `readdir`, and `workflow-file-identity.ts:35-110` maps ~50 file paths to legacy durable workflow/step IDs.
2. **`framework-driver-cache.ts`** hashes specific directories and files under `dist/src/`.
3. **Nitro host codegen** (`resolvePackageSourceFilePath` across 30+ call sites in `compiled-artifacts.ts`, `route-handlers.ts`, `runtime-plugin.ts`, `create-host-nitro.ts`, `default-world-modules.dist.ts`) emits imports targeting concrete `dist/src/**/*.js` paths.
4. **Built-in extensions** (`package.json#eve.builtInExtensions`) are discovered as filesystem trees under `dist/src/`.
5. **1:1 `.d.ts` alignment & template test imports** (`prune-declarations.mjs:53`) rely on `dist/src/**/*.js` matching `tsc`'s `dist/src/**/*.d.ts` paths.

Because Rolldown cannot run `preserveModules: true` on `src/` while simultaneously code-splitting `node_modules` into compact chunks, the build separates **preserving `eve` modules (Pass 1)** from **bundling vendored dependencies (Pass 2)**.

### 2. Declarative policy + two-pass Rolldown build

All 87 files under `packages/eve/scripts/vendor-compiled*` are replaced by one declarative policy file (`packages/eve/vendor.policy.mjs`, ~100 LOC) and two cohesive Rolldown passes inside `packages/eve/scripts/build-rolldown.mjs`:

```js
// Illustrative shape of packages/eve/vendor.policy.mjs
export default {
  // Never bundled; resolved from consumer node_modules in both Pass 1 and Pass 2
  dependencies: ["nitro", "rolldown", "zod", "@opentelemetry/api"],
  // Never bundled; optional-peer count may only shrink (guards against #6453)
  peers: [
    "ai",
    "react",
    "vue",
    "svelte",
    "solid-js",
    "next",
    "vite",
    "@nuxt/kit",
    "@nuxt/schema",
    "chat",
    "just-bash",
    "braintrust",
    "dd-trace",
    "@linqapp/sdk",
    "@workflow/world-postgres",
  ],
  // Explicit allowlist of devDependencies permitted to enter Pass 2 (prevents accidental
  // bundling of vitest, playwright-core, typescript, etc.)
  vendored: [/* 38–39 core packages listed in the disposition table below */],
  // Specifiers that require `export *` instead of AST-narrowed named re-exports
  wildcardFacades: [],
  // Resolution-level replacements scoped by importer (each entry requires an upstream issue)
  replace: [
    { importer: "@vercel/blob", specifier: "undici", with: "shims/fetch.mjs", issue: "..." },
    {
      importer: "@workflow/core",
      specifier: ["@workflow/world-local", "@workflow/world-vercel"],
      with: "throw",
      issue: "...",
    },
    {
      importer: "*",
      specifier: ["bufferutil", "utf-8-validate", "fsevents"],
      with: "throw",
      issue: "optional native CJS fallbacks",
    },
  ],
  // Unexported deep internal entrypoints (version-checked at build time)
  alias: {
    "@workflow/core/private": "@workflow/core/dist/private.js",
  },
  // Non-JS runtime assets copied alongside their owning vendor facade
  assets: [{ from: "just-secrets", files: ["windows.ps1"] }],
  // Shrinking allowlist for genuinely incompatible upstream major splits (each requires owner + sunset)
  allowDuplicateVersions: [/* e.g. @vercel/oidc 3/4/5/6 and undici 6/7/8 until aligned upstream */],
  // SPDX allowlist enforced across every bundled transitive package
  licenses: ["MIT", "Apache-2.0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "CC0-1.0"],
};
```

#### Pass 1: `src/` → `dist/src/` (`preserveModules: true`)

- Every bare specifier is classified against `vendor.policy.mjs`:
  - `node:*`, `eve`, `eve/*`, `#*`, `dependencies`, and `peers` → external as-is.
  - Specifiers whose package name is in `vendored` → Pass 1 parses the importer's actual value imports (named bindings, default, or namespace) and records them into a `Map<specifier, ImportedBindings>`, then returns an **explicit directory-relative external path** (`relative(dirname(emittedFilePath), join(DIST_VENDOR_DIR, `${facadeId}.js`))`). _(Explicit `relative()` is required because Rolldown's `external: "relative"` with absolute targets emits incorrect `../../dist/vendor/...` segments under `preserveModulesRoot`.)_
  - Any other bare specifier (`vitest`, `typescript`, `playwright-core`, etc.) → **hard build error**.
- Replaces the 3 ad-hoc resolve plugins (`createVendoredZodPlugin`, `createVendoredConnectPlugin`, `createVendoredTelemetryPlugin`) and the 4 `resolvePackageCompiledFilePath(...)` helpers (Workflow world/core internal paths become thin source wrappers inside `src/hosts/workflow/` discovered naturally by Pass 1).

#### Pass 2: Collected narrow facades → `dist/vendor/` + `dist/vendor/_chunks/`

- For each recorded `(specifier, bindings)` from Pass 1, generates a virtual entry module re-exporting **only the actually imported value bindings** (e.g., `export { createSlackWebhook } from "@chat-adapter/slack/webhook";`), falling back to `export *` only for namespace/dynamic imports or `wildcardFacades`.
- Runs **one unified `platform: "node"`, `codeSplitting: true`, `treeshake: true` Rolldown build** into `dist/vendor/` with package-named shared chunks (`_chunks/[pkg]-[hash].js`). Uses a separate `platform: "neutral"` build strictly for Workflow VM-reachable entries (`@workflow/errors`) so VM chunks stay verifiably free of `node:*` builtins.
- **Externalizes all contract packages (`zod`, `@opentelemetry/api`, `ai`) and `peers` inside vendored code too.** Upstream pins such as `@workflow/core`'s `"zod": "~4.6.7"` and `@ai-sdk/otel`'s `"ai": "7.1.4"` are rewritten to bare external imports of the consumer's single copy.
- Uses `comments: { legal: true }` and a `buildEnd` hook inspecting `this.getModuleIds()` to:
  1. Emit `dist/THIRD_PARTY_NOTICES.txt` (referenced by `NOTICE`) and `dist/vendor/sbom.cdx.json` (CycloneDX SBOM of every exact bundled `name@version`).
  2. Enforce the SPDX license allowlist (fail on missing or unapproved licenses).
  3. Enforce single-version resolution (fail if any package appears at `>1` version outside `allowDuplicateVersions`).
  4. Run a content-signature scan catching opaque pre-bundled copies (e.g., `@vercel/cli-config`'s embedded Zod) so they stay budgeted and visible.
  5. Verify zero `package.json` files and zero `node_modules` path segments exist anywhere under `dist/vendor/`.

#### Pass 3: TypeScript declarations (`tsc` + `prune-declarations.mjs`)

- `tsc -p tsconfig.build.json` emits declarations against real `packages/eve/node_modules` types (no pre-build, no `.generated/compiled`).
- `prune-declarations.mjs` is **retained**: it prunes ~1,580 unreachable internal `eve` `.d.ts` files and validates every exported declaration under both `nodenext` and `bundler` with `--skipLibCheck false`.
- **New zero-leak `.d.ts` gate:** After pruning, scan every surviving `.d.ts` in `.package/dist/` and **fail the build** if any bare module specifier is outside `dependencies ∪ peerDependencies ∪ node:*`.
- Replace the small set of currently leaked third-party types in public exports with `eve`-owned structural interfaces (honoring Coding Principle #5):
  - `jose` (`JWTPayload` in `src/channels/teams/verify.ts`) → `eve`-owned `TeamsJwtPayload`.
  - `@eve/catalog` (`ConnectionProtocol` in `src/setup/scaffold/connections/catalog.ts`) → `eve`-owned union with compile-time `satisfies` check.
  - `@chat-adapter/slack` & `@chat-adapter/twilio` (`api.ts` response types) → `eve`-owned structural types.
  - `@linqapp/chat-sdk-adapter` (`LinqAdapter` return type) → `eve`-owned structural interface.
  - `@standard-schema/spec` → copy the MIT structural interfaces (`StandardSchemaV1`, `StandardJSONSchemaV1`) into `src/shared/standard-schema.ts` (explicitly supported by the Standard Schema specification, zero runtime code).
  - `@photon-ai/chat-adapter-imessage` (`PhotonIMessageAdapter`) → resolved by extracting `@eve/channel-photon` (or holding one explicit, sunset-dated 1.x exception in the `.d.ts` gate until 2.0 removal of the deprecated subpath).

### 3. Build coordinator, CLI bootstrap, and resolution hook

- **Unified build coordinator:** Consolidate `build.mjs`, `build-js.mjs`, `build-runtime.mjs`, and dev watch; decouple `sync-extensions.mjs` and its lock file from vendor prerequisites (`sync-extensions.mjs` no longer imports `_shared.mjs`).
- **`bin/eve.js`:** Replace `loadVendoredSemver()` (86 LOC that previously triggered `vendor-compiled.mjs` just to check `engines.node`) with a 10-line numeric Node-major check for `>=24` (with unit tests). Preserve `bin/eve.js`'s `dev-entry.js` fast path and Bun check. In a monorepo source checkout, `tsc` emits bare imports that resolve natively from `packages/eve/node_modules`; published installs run Pass 1 + Pass 2 output.
- **`package-imports-hook.ts`:** **Keep** as a measured startup optimization (#6424) for `#*.js` and relative `.js` imports inside `eve`; delete only the `#compiled/` branch and widen its fast-path root from `dist/src/` to `dist/` so relative `../vendor/` imports hit the fast path too.
- **Vitest & dev:** Remove all `#compiled` aliases from `vitest.unit.config.ts`, `vitest.integration.config.ts`, `vitest.browser.config.ts`, `vitest.scenario-shared.ts`, and `testing/workflow-vitest-plugin.ts`. Keep packed-tarball parity tests (`test/scenarios/`) covering Pass 1/Pass 2 output.

### 4. Contract singletons (`zod`, `@opentelemetry/api`, `ai`)

Amend AGENTS.md Coding Principle #5 and `nitro-bundle-report-budget.mjs` to allow **4 direct runtime `dependencies`**:

| Package              | Manifest placement                                  | Range & behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nitro`              | `dependencies`                                      | Existing (`deps: { install: false, paths: { rolldown } }`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `rolldown`           | `dependencies`                                      | Existing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `zod`                | **`dependencies`**                                  | `"^4.6.6"` (matches the security floor in `pnpm-workspace.yaml:93`, after replacing `z.validate(...)` in `services/dev-client/request-headers.ts:80` and `shared/input.ts:58` with `.safeParse().success`). Zero transitive deps; already installed by `eve init` (**+0 net packages** in `eve init`); verified 1-copy dedupe across npm, pnpm 12.29, and bun; survives peerless `npx`/`bunx`/`yarn dlx`; externalized inside all `dist/vendor/` chunks; fixes `schedules/tools/collection.ts:152` `instanceof z.ZodType`.                         |
| `@opentelemetry/api` | **`dependencies`** (remove from `peerDependencies`) | `"^1.3.0"` (zero transitive deps, ~95 KB tarball; **+1 net package** in `eve init`, zero extra packument fetch since it was already an optional peer). Verified 1-copy Node singleton across npm, pnpm, and bun; externalized inside all `dist/vendor/` chunks (`@vercel/otel`, `@ai-sdk/otel`, `@opentelemetry/otlp-transformer`, `@vercel/agent-runs`); **deletes all 278 LOC of `node_modules`-walking hacks** (`entries/@opentelemetry/api.mjs` + `hosted-graph-plugin.ts:92-165`) while preserving pre-created tracer behavior (#6934/#7175). |
| `ai`                 | Required `peerDependency` (unchanged)               | Externalized across **all** Pass 2 vendor chunks (not just `@ai-sdk/otel`), neutralizing `@ai-sdk/otel`'s exact `ai` pin.                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 5. Zero-Zod, strict-CSP browser client boundary (#7292 & #5365)

Only **7** runtime modules in `eve`'s entire browser client graph import Zod (the 14 files under `src/protocol/session-events/families/*.ts` + `schemas.ts` are server/dev-only and unreachable from browser entrypoints):

1. `src/client/agent-info-schema.ts` (451 LOC — parity-tested structural validator preserving `openEnum`, `.catch(undefined)`, and error shapes)
2. `src/client/health-schema.ts` (12 LOC)
3. `src/client/extension-mount.ts` (4 LOC)
4. `src/protocol/delivery.ts` (16 LOC)
5. `src/protocol/prewarm-session.ts` (10 LOC)
6. `src/shared/input.ts` (62 LOC — strict branded `parseAnswer`/`parseAnswers`/`isAnswer`)
7. `src/protocol/session-events/common.ts` (135 LOC — detached automatically once `shared/input.ts` drops `conforming()`)

All 7 switch to plain TypeScript structural validators and **plain TypeScript wire interfaces** (no `import type` from `zod` on browser entrypoints, verified against server schemas via `satisfies` / type tests) so frontend-only consumers of `eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, and `eve/solid` have **zero Zod at both runtime and typecheck time** and **zero `new Function` under strict CSP**.

- Rewrite `src/client/csp.test.ts` to import actual packed browser entrypoints under a proxied `globalThis.Function`.
- Investigate the separate unminified Rolldown loop for `vue`, `svelte`, and `solid` (`build-rolldown.mjs:311-343`, ~520 KB) in Spike 0 and fold them into Pass 1 if no framework bundler test requires inlining.

### 6. Companion `@eve/*` packages for opt-in multi-MB runtimes

To shrink the core `eve` tarball without adding optional `peerDependencies` (protecting `npx eve` from #6453):

- **Companion rule:** Each companion package lives in `packages/`, declares its own dependencies (or bundles its own vendor payload using the same `vendor.policy.mjs` helper), peers on `eve` (and any needed contract dep with wide caret ranges), and is **never referenced in `eve/package.json`**. Users import the companion directly in their app (wired automatically by `eve add`).
- **`@eve/quickjs` (1.x minor — experimental VM has no stability promise):**
  - Moves `@workflow/core`'s QuickJS WASM assets (`quickjs-wasi@3.10.0`: `quickjs.wasm`, 4 `.so` files, runtime/baseline = ~1.33 MB) into a version-locked companion package pinned to `@workflow/core`'s exact SHA-256 `quickjsAssetDigests` via a changesets `fixed` group, plugging into the existing `WorkflowArtifacts.quickjsAssetsDir` seam while preserving `WORKFLOW_VM` and prebuild env overrides.
  - Consolidates or pairs with `run` (982 KB, QuickJS 3.6) once `host-spec.ts:136-140` workflow-program tools support companion resolution (keeping `run` in core if needed for 1.x non-breaking compatibility until 2.0).
- **`@eve/channel-photon` (1.x additive + deprecation → 2.0 core removal):**
  - Publishes `@eve/channel-photon` (carrying `@photon-ai/chat-adapter-imessage`, 2.22 MB published / 3.06 MB narrowed) with direct synchronous adapter construction.
  - Marks `eve/channels/photon` `@deprecated` in 1.x (preserving SemVer compatibility per Coding Principle #6) and removes the legacy bundled adapter from core `eve` in 2.0.

### 7. Complete disposition of all 55 currently vendored modules

| Current `#compiled/*` module       | Source package                     | Target disposition                          | Notes                                                                                                                                                                                                                                             |
| ---------------------------------- | ---------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env-runner`                       | `env-runner`                       | **Delete**                                  | 0 prod imports; already a dep of `nitro`.                                                                                                                                                                                                         |
| `immer`                            | `immer`                            | **Delete from vendor**                      | 0 prod imports; stays in `devDependencies` for 1 test (or replace with `Object.freeze`).                                                                                                                                                          |
| `zod-validation-error`             | `zod-validation-error`             | **Delete**                                  | 0 references anywhere in the repo.                                                                                                                                                                                                                |
| `eventsource-parser/stream`        | `eventsource-parser`               | **Delete**                                  | `typeOnly` shim; resolved natively by `tsc`.                                                                                                                                                                                                      |
| `json-schema`                      | `@types/json-schema`               | **Delete**                                  | `typeOnly` shim; resolved natively by `tsc`.                                                                                                                                                                                                      |
| `@ai-sdk/provider-utils`           | `@ai-sdk/provider-utils`           | **Delete**                                  | `typeOnly` shim; resolved natively by `tsc`.                                                                                                                                                                                                      |
| `@workflow/serde`                  | `@workflow/serde`                  | **Delete**                                  | `typeOnly` shim; resolved natively by `tsc`.                                                                                                                                                                                                      |
| `@vercel/sdk`                      | `@vercel/sdk`                      | **Replace in-tree**                         | 45.4 MB raw for 2 JSON helpers in `vercel-trusted-sources.ts` → ~30 LOC + round-trip tests.                                                                                                                                                       |
| `shadcn-registry`                  | `@shadcn/registry`                 | **Replace in-tree**                         | 3.79 MB (Babel/PostCSS/private Zod) → native `fetch` + `jsonc-parser` client for `eve registry search\|view` & eve items (preserving `registry.ts:525-623` install/rollback semantics); delegate third-party web-UI AST installs to `shadcn` CLI. |
| `@ai-sdk/google`                   | `@ai-sdk/google`                   | **Replace in-tree**                         | Used only for `google.tools.googleSearch({})`; `builtin-provider-tools.ts` emits static descriptors for OpenAI, Anthropic, and Google validated by a devDep parity test (also drops ~711 KB from Nitro server outputs).                           |
| `@standard-schema/spec`            | `@standard-schema/spec`            | **Inline types in-tree**                    | Copy MIT structural interface into `src/shared/standard-schema.ts` (zero runtime code).                                                                                                                                                           |
| `zod`                              | `zod`                              | **Core `dependencies`** (`^4.6.6`)          | Zero transitives; external in Pass 1 & Pass 2; 1 copy across npm/pnpm/bun; zero-Zod browser client.                                                                                                                                               |
| `@opentelemetry/api`               | `@opentelemetry/api`               | **Core `dependencies`** (`^1.3.0`)          | Zero transitives (~95 KB); external in Pass 1 & Pass 2; deletes 278 LOC of OTel hacks.                                                                                                                                                            |
| `chat`                             | `chat`                             | **Existing optional `peerDependency`**      | Externalized in Pass 2; already documented peer for `eve/channels/chat-sdk`.                                                                                                                                                                      |
| `@photon-ai/chat-adapter-imessage` | `@photon-ai/chat-adapter-imessage` | **Companion `@eve/channel-photon`**         | 2.22 MB published; publish companion + deprecate `eve/channels/photon` in 1.x; remove from core in 2.0.                                                                                                                                           |
| `run`                              | `run`                              | **Companion `@eve/quickjs`** (2.0 / opt-in) | 982 KB embedded QuickJS 3.6; keep in Pass 2 core during 1.x if required for non-breaking workflow-program tools (`host-spec.ts:136-140`), migrate alongside `@workflow/core` QuickJS assets.                                                      |
| `@workflow/core`                   | `@workflow/core`                   | **Pass 2 `dist/vendor/`**                   | Behind `#hosts/workflow/runtime/index.js` facade (VM redirects to `workflow-core-shim.ts`); `@workflow/core/private` policy alias; QuickJS WASM assets extracted to `@eve/quickjs`.                                                               |
| `@workflow/errors`                 | `@workflow/errors`                 | **Pass 2 `dist/vendor/`** (neutral VM)      | Shared across node + neutral Workflow VM graph (verified `node:*`-free).                                                                                                                                                                          |
| `@workflow/world`                  | `@workflow/world`                  | **Pass 2 `dist/vendor/`**                   | Narrow named facade (`HookSchema`, `startHookId`).                                                                                                                                                                                                |
| `@workflow/world-local`            | `@workflow/world-local`            | **Pass 2 `dist/vendor/`**                   | Narrow facade behind `src/hosts/workflow/vendor-world-local.ts`.                                                                                                                                                                                  |
| `@workflow/world-vercel`           | `@workflow/world-vercel`           | **Pass 2 `dist/vendor/`**                   | Narrow facade behind `src/hosts/workflow/vendor-world-vercel.ts`.                                                                                                                                                                                 |
| `@vercel/oidc`                     | `@vercel/oidc`                     | **Pass 2 `dist/vendor/`**                   | Narrow named facade; lazy CLI token refresh via pnpm patch.                                                                                                                                                                                       |
| `@vercel/otel`                     | `@vercel/otel`                     | **Pass 2 `dist/vendor/`**                   | Externalizes `@opentelemetry/api` to `eve`'s direct dependency.                                                                                                                                                                                   |
| `@vercel/agent-runs`               | `@vercel/agent-runs`               | **Pass 2 `dist/vendor/`**                   | Externalizes `@opentelemetry/api` and `ai`.                                                                                                                                                                                                       |
| `@vercel/blob`                     | `@vercel/blob`                     | **Pass 2 `dist/vendor/`**                   | Policy replaces `undici` with `globalThis.fetch` shim.                                                                                                                                                                                            |
| `@vercel/connect`                  | `@vercel/connect`                  | **Pass 2 `dist/vendor/`**                   | Narrow facade; avoids #6453 optional-peer storm.                                                                                                                                                                                                  |
| `@vercel/queue`                    | `@vercel/queue`                    | **Pass 2 `dist/vendor/`**                   | Narrow facade; shared chunks with `@workflow/world-vercel`.                                                                                                                                                                                       |
| `@vercel/schedules`                | `@vercel/schedules`                | **Pass 2 `dist/vendor/`**                   | Narrow facade.                                                                                                                                                                                                                                    |
| `@vercel/sandbox`                  | `@vercel/sandbox`                  | **Pass 2 `dist/vendor/`**                   | Core default on Vercel (`sandbox/providers/default.ts:245`, `self-modification/deployed-sandbox.ts`); externalizes `zod`.                                                                                                                         |
| `@vercel/detect-agent`             | `@vercel/detect-agent`             | **Pass 2 `dist/vendor/`**                   | Narrow named facade (`determineAgent`).                                                                                                                                                                                                           |
| `@ai-sdk/mcp`                      | `@ai-sdk/mcp`                      | **Pass 2 `dist/vendor/`**                   | Behavioral fixes via `pnpm.patchedDependencies`.                                                                                                                                                                                                  |
| `@ai-sdk/otel`                     | `@ai-sdk/otel`                     | **Pass 2 `dist/vendor/`**                   | Externalizes `ai` and `@opentelemetry/api`.                                                                                                                                                                                                       |
| `@ai-sdk/provider`                 | `@ai-sdk/provider`                 | **Pass 2 `dist/vendor/`**                   | Narrow facade.                                                                                                                                                                                                                                    |
| `@ai-sdk/openai`                   | `@ai-sdk/openai`                   | **Pass 2 `dist/vendor/`**                   | Used by public `eve/models/openai`; externalizes `zod`.                                                                                                                                                                                           |
| `@ai-sdk/anthropic`                | `@ai-sdk/anthropic`                | **Pass 2 `dist/vendor/`**                   | Used by public `eve/models/anthropic`; externalizes `zod`.                                                                                                                                                                                        |
| `@opentelemetry/otlp-transformer`  | `@opentelemetry/otlp-transformer`  | **Pass 2 `dist/vendor/`**                   | Keeps 18.6 MB `@opentelemetry/semantic-conventions` out of `node_modules` (~25 KB bundled); externalizes `@opentelemetry/api`.                                                                                                                    |
| `@modelcontextprotocol/server`     | `@modelcontextprotocol/server`     | **Pass 2 `dist/vendor/`**                   | Uses public `@modelcontextprotocol/server/validators/ajv` (`AjvJsonSchemaValidator` with `allErrors: false`)—no regex patch.                                                                                                                      |
| `@agentclientprotocol/sdk`         | `@agentclientprotocol/sdk`         | **Pass 2 `dist/vendor/`**                   | Keeps `eve acp` working under global/peerless installs.                                                                                                                                                                                           |
| `@chat-adapter/slack`              | `@chat-adapter/slack`              | **Pass 2 `dist/vendor/`**                   | Narrow named facades (**21.8 KB** vs 510 KB root); eve-owned public API types.                                                                                                                                                                    |
| `@chat-adapter/twilio`             | `@chat-adapter/twilio`             | **Pass 2 `dist/vendor/`**                   | Narrow named facades (**8.1 KB** vs 27.4 KB root); eve-owned public API types.                                                                                                                                                                    |
| `@chat-adapter/state-memory`       | `@chat-adapter/state-memory`       | **Pass 2 `dist/vendor/`**                   | 3.2 KB; shared chunks.                                                                                                                                                                                                                            |
| `@linqapp/chat-sdk-adapter`        | `@linqapp/chat-sdk-adapter`        | **Pass 2 `dist/vendor/`**                   | 30 KB narrowed; eve-owned public API types.                                                                                                                                                                                                       |
| `@eve/catalog`                     | `@eve/catalog`                     | **Pass 2 `dist/vendor/`**                   | Private workspace package; eve-owned `ConnectionProtocol` type.                                                                                                                                                                                   |
| `@cfworker/json-schema`            | `@cfworker/json-schema`            | **Pass 2 `dist/vendor/`**                   | 22 KB, zero deps.                                                                                                                                                                                                                                 |
| `jose`                             | `jose`                             | **Pass 2 `dist/vendor/`**                   | 58 KB; shared chunks; eve-owned `TeamsJwtPayload` type.                                                                                                                                                                                           |
| `js-yaml`                          | `js-yaml`                          | **Pass 2 `dist/vendor/`**                   | Narrow named facade (`CORE_SCHEMA`, `loadAll`, `mergeTag`).                                                                                                                                                                                       |
| `croner`                           | `croner`                           | **Pass 2 `dist/vendor/`**                   | 30 KB; shared chunks.                                                                                                                                                                                                                             |
| `commander`                        | `commander`                        | **Pass 2 `dist/vendor/`**                   | 38 KB; shared chunks.                                                                                                                                                                                                                             |
| `@clack/core`                      | `@clack/core`                      | **Pass 2 `dist/vendor/`**                   | 29 KB; shared chunks.                                                                                                                                                                                                                             |
| `chokidar`                         | `chokidar`                         | **Pass 2 `dist/vendor/`**                   | 56 KB; shared chunks.                                                                                                                                                                                                                             |
| `jsonc-parser`                     | `jsonc-parser`                     | **Pass 2 `dist/vendor/`**                   | 19 KB; shared chunks.                                                                                                                                                                                                                             |
| `just-secrets`                     | `just-secrets`                     | **Pass 2 `dist/vendor/`**                   | 8 KB + `windows.ps1` via `vendor.policy.mjs#assets`.                                                                                                                                                                                              |
| `marked`                           | `marked`                           | **Pass 2 `dist/vendor/`**                   | 48 KB; shared chunks.                                                                                                                                                                                                                             |
| `picocolors`                       | `picocolors`                       | **Pass 2 `dist/vendor/`**                   | 2 KB; shared chunks.                                                                                                                                                                                                                              |
| `semver`                           | `semver`                           | **Pass 2 `dist/vendor/`**                   | 26 KB; shared chunks (`bin/eve.js` uses numeric `>=24` check).                                                                                                                                                                                    |

_(Total: 7 deleted + 4 replaced/inlined + 2 promoted to `dependencies` + 1 existing optional peer + 2 companion extractions + 39 Pass 2 narrowed facades = **55 modules**.)_

### 8. Complete disposition of all 13 build-time vendor plugins & `.d.ts` patches

| Current plugin / patch                                                | Count | Target disposition                                                                                                                                                                                                |
| --------------------------------------------------------------------- | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eve-zod-no-eval` (`zod.mjs`)                                         |     1 | **Deleted.** Zero-Zod browser client removes Zod from browser CSP surface.                                                                                                                                        |
| `eve:preserve-opentelemetry-api-singleton` (`@opentelemetry/api.mjs`) |     1 | **Deleted.** `@opentelemetry/api` is a direct dependency.                                                                                                                                                         |
| `eve-json5-shim` (`shadcn-registry.mjs`)                              |     1 | **Deleted.** `@shadcn/registry` replaced in-tree.                                                                                                                                                                 |
| `eve-mcp-fail-fast-validation` (`@modelcontextprotocol/server.mjs`)   |     1 | **Deleted.** Configure `AjvJsonSchemaValidator(new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: false }))` via `@modelcontextprotocol/server/validators/ajv` in `channels/mcp/`. |
| `Request["duplex"]` `.d.ts` rewrite (`@workflow/core.mjs:324`)        |     1 | **Deleted.** No vendored `.d.ts` files emitted.                                                                                                                                                                   |
| `eve-optional-native-stub` (`@chat-adapter/slack`, `@vercel/sandbox`) |     2 | **`vendor.policy.mjs#replace`** (single declarative rule for `bufferutil`, `utf-8-validate`, `fsevents`).                                                                                                         |
| `eve:vercel-blob-undici-shim` (`@vercel/blob.mjs`)                    |     1 | **`vendor.policy.mjs#replace`** (`undici` → `shims/fetch.mjs`, scoped to `@vercel/blob`, with upstream issue).                                                                                                    |
| `eve:stub-core-world-factories` (`@workflow/core.mjs`)                |     1 | **`vendor.policy.mjs#replace`** (scoped to `@workflow/core`, with upstream issue).                                                                                                                                |
| `eve:patch-core-quickjs-assets-loader` (`@workflow/core.mjs`)         |     1 | **Moves to `@eve/quickjs` companion seam** (`WorkflowArtifacts.quickjsAssetsDir`).                                                                                                                                |
| `eve-ai-sdk-mcp-*` (`@ai-sdk/mcp.mjs`)                                |     3 | **`pnpm.patchedDependencies`** (`patches/@ai-sdk__mcp@<ver>.patch`, with upstream issue URL + sunset metadata; applies identically in `vitest`, dev, and Pass 2).                                                 |
| `eve-lazy-vercel-oidc-index` (`@vercel/oidc.mjs`)                     |     1 | **`pnpm.patchedDependencies`** (`patches/@vercel__oidc@<ver>.patch`, with upstream issue + sunset).                                                                                                               |
| `eve-workflow-world-local-version` (`@workflow/world-local.mjs`)      |     1 | **`pnpm.patchedDependencies`** (`patches/@workflow__world-local@<ver>.patch`, with upstream issue + sunset).                                                                                                      |

_(All `pnpm.patchedDependencies` are restricted exclusively to vendored packages—never external `dependencies` or `peers`, since pnpm patches are not shipped to consumers for external packages. If Spike 0 hits any blocker with `patchedDependencies` under `virtualStoreType: global`, those 3 packages use version-and-sha256-pinned transforms in `vendor.policy.mjs` with the same metadata and parity-test contract.)_

## Backcompat, security, and CI invariants

### Bidirectional `BUNDLE_FORMAT_VERSION = 1` backcompat (`docs/guides/portable-bundles.md:66`)

Per AGENTS.md Coding Principle #16 (_Quarantine backcompat_):

- Replace the `./internal/compiled/*` wildcard export with an explicit frozen v1 map pointing to thin re-export shims under `packages/eve/src/backcompat/bundle-v1/` covering every historical v1 specifier emitted by built-in extensions and portable bundles (`zod/index.js`, `zod/v4/core.js`, `zod/v3.js`, `@opentelemetry/api/index.js`, `@standard-schema/spec/index.js`, plus any other audited v1 specifiers).
- Portable bundles compiled at format v1 continue emitting compatible specifiers (`zod`, `@opentelemetry/api`, or frozen v1 shims) and are verified by **bidirectional old→new and new→old** portable bundle tests.
- **Sunset condition:** Delete `src/backcompat/bundle-v1/` and `./internal/compiled/*` when `BUNDLE_FORMAT_VERSION` increments to `2`.

### Mechanical invariants & guardrails

1. **No shadow vendor tree (`scripts/guard-invariants.mjs` & `guard-syntax-rules.mjs`):**
   - Replace Rule 30 with hard bans on `#compiled/*` imports, `scripts/vendor-compiled/`, `.generated/compiled/`, any `package.json` under `dist/vendor/`, and any `node_modules` path segment under `dist/`.
   - Remove `.generated/compiled` from `.github/workflows/*.yml` caches and Rule 93.
   - Enforce upstream issue URL + sunset metadata on every `patches/*.patch` file and every `vendor.policy.mjs#replace` entry, and reject patches targeting non-vendored packages.
2. **Import & declaration boundaries (`build.mjs` & `prune-declarations.mjs`):**
   - Generalize `check-bin-runtime-dependencies.mjs` across all `dist/**/*.js`: every bare import must belong to `dependencies`, `peerDependencies`, or `node:*`.
   - Zero vendored `.d.ts` leakage gate in `prune-declarations.mjs` + `packed-public-types.scenario.test.ts` verified without workspace `packageExtensions` repairs.
3. **Deduplication, licenses & SBOM (`build-rolldown.mjs` Pass 2):**
   - Fail Pass 2 on any duplicate package version outside `allowDuplicateVersions` (with shrinking ratchet) and run a content-signature scan for upstream pre-bundled `zod`/`undici`.
   - Generate `dist/THIRD_PARTY_NOTICES.txt` + `dist/vendor/sbom.cdx.json` from `getModuleIds()` and enforce the SPDX allowlist.
4. **Browser, VM, CLI & Nitro runtime checks:**
   - Assert `eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid` closures import neither `zod`, `dist/vendor/`, nor `node:*`, and pass `csp.test.ts` on packed entries.
   - Assert Workflow VM chunks import zero `node:*` builtins.
   - Add a **peerless CLI smoke test**: install packed `eve.tgz` with `--legacy-peer-deps` / peers disabled and run `eve --help` and `eve init --non-interactive`.
   - Assert **exactly 1 copy** of `zod` and `@opentelemetry/api` in fresh `weather-agent` Nitro `.output/`.
5. **Honest CI budgets (`nitro-bundle-report-budget.mjs` + `AGENTS.md` Principle 5):**
   - Update `AGENTS.md` Principle 5 and `nitro-bundle-report-budget.mjs` to allow exactly `["nitro", "rolldown", "zod", "@opentelemetry/api"]` as runtime `dependencies` and forbid adding optional `peerDependencies`.
   - Track and budget: published `eve.tgz` bytes (target **≤ 4.2 MB**, down from 7.34 MB), unpacked `dist/vendor/` bytes (target **≤ 6.0 MB**, down from 14.62 MB), `eve init` package count (target **≤ 23**) and cold `benchmark-init.mjs` latency, Nitro `.output/` unique function bytes, browser client gzipped bytes, and `benchmark-startup.mjs` CLI latency.

## Pre-implementation spikes & execution sequence

Before modifying production build code, run **Spike 0** to remove remaining unknowns:

1. Capture fresh baseline numbers from `weather-agent` (post-#8068), `package-publish-report.mjs`, `init-install-report.mjs`, `benchmark-init.mjs`, and `benchmark-startup.mjs`.
2. Verify `pnpm.patchedDependencies` under `virtualStoreType: global` (and choose the fallback version+hash transform only if pnpm rejects it).
3. Verify `@modelcontextprotocol/server/validators/ajv` (`AjvJsonSchemaValidator` with `allErrors: false`) passes all MCP validation tests in `packages/eve/src/channels/mcp/`.
4. Verify why `vue`/`svelte`/`solid` use a separate unminified Rolldown build (#6621) before folding them into Pass 1.
5. Verify `@workflow/core` + `WorkflowBundleBuilder` behavior with bare imports and the `#hosts/workflow/runtime/index.js` shim facade.

### End-to-end delivery sequence

1. **Contracts & client boundary:** Promote `zod` (`^4.6.6`) and `@opentelemetry/api` (`^1.3.0`) to `dependencies`; replace `z.validate`; delete the 278 LOC of OTel `node_modules` walkers and `eve-zod-no-eval`; make the 7 browser-reachable files zero-Zod (runtime + plain TS wire types) and update `csp.test.ts`; fold `vue`/`svelte`/`solid` into Pass 1 if Spike 0 confirms safe.
2. **In-tree replacements & dead-code removal:** Delete `env-runner`, `immer`, `zod-validation-error`, and the 4 `typeOnly` shims; replace `@vercel/sdk`, `@shadcn/registry` (read/eve items + `shadcn` CLI fallback for web-UI AST transforms), `builtin-provider-tools.ts` (`@ai-sdk/google`), and `@standard-schema/spec`; configure MCP `AjvJsonSchemaValidator`; replace the ~5 leaked third-party public types with `eve`-owned interfaces.
3. **New two-pass vendor engine & bare-import cutover:** Introduce `vendor.policy.mjs`, Pass 1 narrow-facade collector (directory-relative paths), Pass 2 unified `dist/vendor/` build, SBOM/NOTICE generator, duplicate-version & zero-`.d.ts`-leak gates, `src/backcompat/bundle-v1/`, `bin/eve.js` numeric `>=24` check, `package-imports-hook.ts` update, and `sync-extensions.mjs` decoupling. Codemod `src/` from `#compiled/*` to bare npm imports; delete `scripts/vendor-compiled/`, `.generated/compiled`, Vitest `#compiled` aliases, and CI `.generated/compiled` caches; move remaining behavioral patches to `pnpm.patchedDependencies`; update `AGENTS.md` Principle 5 and CI budgets.
4. **Companion extractions:** Extract `@eve/quickjs` (experimental `workflow.vm: "quickjs"` assets) and publish `@eve/channel-photon` with 1.x deprecation on `eve/channels/photon` (core removal deferred to 2.0 to preserve SemVer stability).

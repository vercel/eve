---
issue: https://github.com/vercel/eve/issues/7292
status: implemented
last_updated: "2026-12-20"
---

# First-principles vendoring architecture for eve

## The short version

Vendoring is a real product advantage for `eve`: `eve@1.21.0` + `ai` + `zod` installs **22 packages (72.0 MB / 6,358 files) in ~2.8 s** (warm npm), whereas moving `eve`'s core runtime dependencies (`@workflow/*`, `@opentelemetry/otlp-transformer`, `@vercel/*`) into normal npm `dependencies` explodes that install to **119+ packages (~112 MB / ~12,000+ files / ~5.5 s)**, and adding optional `peerDependencies` triggers npm <11.20's uninstalled-peer packument storm (~450 MB of metadata for `@vercel/connect` alone, fixed in #6453).

**We are keeping vendoring—and replacing how `eve` builds, bounds, and governs it.**

Today's vendoring pipeline (`packages/eve/scripts/vendor-compiled/`, 87 files / 3,839 newline-terminated LOC) is a shadow `node_modules` tree (`#compiled/*` + `.generated/compiled/`) with 55 per-package scripts, 19 standalone silos duplicating shared code, 495 generated `.d.ts` files where 96% are discarded at pack time, 14 runtime plugin instances across 11 files, stripped license notices, broken `zod` and `@opentelemetry/api` sharing, and multi-megabyte CLI/optional payloads (`@shadcn/registry` 3.79 MB, `@photon-ai/chat-adapter-imessage` 2.22 MB, QuickJS WASM assets added post-1.21.0 in #8080).

This plan replaces that pipeline with a clean, declarative, two-pass Rolldown architecture:

1. **Ordinary bare npm imports in `src/`.** Delete `#compiled/*`, `.generated/compiled/`, all 87 `scripts/vendor-compiled*` files, Vitest `#compiled/*` aliases, and `.generated/compiled` CI caches. `tsc`, `vitest`, `tsc --watch`, and `--conditions=eve-source` resolve directly from `packages/eve/node_modules`. Built-in extension syncing moves to a standalone `sync:extensions` prerequisite in Turbo and CI.
2. **One declarative policy file (`packages/eve/vendor.policy.mjs`, ~100 LOC) + two-pass Rolldown build.**
   - **Pass 1 (`src/` → `dist/src/`, `preserveModules: true`)** preserves `eve`'s filesystem contract (workflow discovery, legacy workflow IDs, Nitro path resolution, built-in extensions, 1:1 `.d.ts` alignment), collects exact imported bindings per vendored specifier, and rewrites edges to POSIX directory-relative facades (`../../vendor/<id>.js`).
   - **Pass 2 (collected facades → `dist/vendor/` + `dist/vendor/_chunks/`)** runs **one unified code-splitting, tree-shaking `platform: "node"` build** plus one tiny **`platform: "neutral"` VM build** (`@workflow/errors`, externalized from the node build so both share one `WorkflowRuntimeError` class). Narrow named facades eliminate whole-root over-bundling; contract imports (`zod`, `@opentelemetry/api`, `ai`) are externalized inside vendored code (with ESM interop facades for CJS `require()` edges); `generateBundle` emits a CycloneDX SBOM and `THIRD_PARTY_NOTICES.txt` and enforces duplicate-version and SPDX allowlist gates.
3. **Zero vendored `.d.ts` files (with strict public-type verification).** Delete `createDeclarationCopier` and all 21 hand-written `.d.ts` stubs. Keep `prune-declarations.mjs` (which prunes ~1,580 unreachable internal `eve` `.d.ts` files and validates `nodenext` + `bundler` with `--skipLibCheck false`), and add a hard gate forbidding any surviving `.d.ts` from importing a vendored package.
4. **Four direct runtime `dependencies` (`nitro`, `rolldown`, `zod`, `@opentelemetry/api`).** Moving zero-transitive-dep `zod` (`^4.6.6`) and `@opentelemetry/api` (`^1.9.0`) to `dependencies` adds only **+1 net package (~116–131 KB tarball)** to `eve init`, survives peerless `npx`/`bunx`/`yarn dlx`/`--legacy-peer-deps` installs (#6452), deduplicates to 1 copy across npm, pnpm, and bun for compatible consumer ranges, deletes 278 LOC of OTel `node_modules` walkers, and deletes `eve-zod-no-eval`.
5. **Zero-Zod browser client (#7292 & #5365), in-tree replacements, and companion `@eve/*` packages.** Remove Zod from both the **7** browser runtime files and the **17** browser-reachable `.d.ts` files, replace `@shadcn/registry`, `@vercel/sdk`, and static AI provider tool descriptors in-tree, delete dead modules and `typeOnly` shims, keep 1.x stable APIs non-breaking (`chat` stays vendored at runtime for Slack; `run` and deprecated `eve/channels/photon` stay non-breaking in 1.x), and extract opt-in multi-MB runtimes (`@eve/quickjs`, `@eve/channel-photon`) into companion packages that peer on `eve`—never reverse optional peers on `eve`.

```text
  src/**/*.ts  (ordinary bare npm imports: "zod", "@workflow/core", "commander", ...)
       │
       ├──► tsc / vitest / tsc --watch / --conditions=eve-source
       │      └─ Resolves natively from packages/eve/node_modules
       │         (ZERO .generated/compiled, ZERO vendor pre-build, ZERO vitest #compiled aliases)
       │
       └──► pnpm build (one declarative packages/eve/vendor.policy.mjs, ~100 LOC)
              │
              ├─ Pass 1: Rolldown (src/ -> dist/src/, preserveModules: true)
              │    • External (never bundled): nitro, rolldown, zod, @opentelemetry/api,
              │      ai, existing framework/optional peers (except `chat` runtime),
              │      node:*, eve, eve/*, #*
              │    • Vendored devDeps: collects exact imported bindings per specifier;
              │      rewrites edges to POSIX directory-relative `../../vendor/<id>.js`
              │    • Unlisted bare imports (vitest, typescript, etc.) -> HARD BUILD ERROR
              │
              ├─ Pass 2a: Rolldown neutral VM build (@workflow/errors -> dist/vendor/)
              ├─ Pass 2b: Rolldown unified node build (collected facades -> dist/vendor/ + _chunks/)
              │    • Externalizes @workflow/errors -> Pass 2a output (1 WorkflowRuntimeError)
              │    • Externalizes contract packages (`zod`, `ai`, `@opentelemetry/api`)
              │      inside vendored code (CJS require() routed via virtual ESM facade)
              │    • generateBundle: emits dist/vendor/sbom.cdx.json + THIRD_PARTY_NOTICES.txt;
              │      enforces duplicate-version ratchet, SPDX expressions, zero package.json /
              │      node_modules segments, and post-stage asset/manifest verification
              │
              └─ Pass 3: tsc -p tsconfig.build.json -> prune-declarations.mjs .package
                   • Prunes unreachable internal .d.ts + validates nodenext & bundler
                   • General gate: 0 surviving .d.ts may import a vendored package
                   • Browser gate: 0 browser-entry .d.ts closures may reach `zod`
```

## Measured baseline

All baseline figures distinguish published npm artifacts from the local workspace checkout (using newline-terminated line counts, `wc -l`, and decimal MB unless marked MiB):

| Surface                                               | Measurement                                                                         | Notes                                                                                                                                                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Published npm `eve@1.21.0` tarball                    | **7.34 MB** (`7,340,048 B`) compressed; `24.76 MB` unpacked                         | `dist/` = `22.48 MB` (`22,480,491 B`); `dist/src/compiled/` = **`14.62 MB` (`14,615,251 B`, 65.0%)**; **0** zombie directories; **0** `quickjs-assets/` (added on `main` post-1.21.0 in #8080).                                |
| Local `.generated/compiled/`                          | **763 files, 21.20 MB** (`20.22 MiB`)                                               | Includes **6 stale scoped directories** (`1,872,147 B` = `1.79 MiB` generated; `1,248,926 B` surviving local pack) left by `pruneStaleCompiledEntries()` checking only top-level segments (`@ai-sdk`, `@vercel`, `@workflow`). |
| Vendor pipeline code                                  | **87 files, 3,839 LOC** (`wc -l`)                                                   | 66 `.mjs` files (3,168 LOC) + 21 hand-maintained `.d.ts` files (671 LOC) across 55 `MODULES` (31 shared, 19 standalone silos, 5 `typeOnly`).                                                                                   |
| Declaration pruning today                             | **495 → 20** compiled `.d.ts`; **2,282 → 702** non-compiled `.d.ts`                 | `prune-declarations.mjs` deletes 96% of vendored `.d.ts` and 1,580 unreachable internal `eve` `.d.ts` files (1.56 MB).                                                                                                         |
| Minimal runtime install (`eve@1.21.0` + `ai` + `zod`) | **22 packages / 72.0 MB / 6,358 files / 2.8 s** (warm npm)                          | Unvendoring core runtime deps regresses this to **119+ packages / ~112 MB / ~12,000+ files / ~5.5 s**.                                                                                                                         |
| Full `eve init` install (`init-install-report.mjs`)   | **~52 packages** (includes `@vercel/connect`, `typescript`, `@types/node`, devDeps) | Tracked separately from the 22-package minimal runtime install.                                                                                                                                                                |
| Browser client Zod overhead (#7292)                   | **368 KB raw / 89 KB compressed**                                                   | Measured on `eve@1.9.0` + Next.js 16.5 (Turbopack): pre-bundled `#compiled/zod` loaded alongside the app's tree-shaken `zod` (17 KB raw / 7 KB compressed).                                                                    |
| `apps/fixtures/weather-agent/.output`                 | _Stale on disk (Nov 17, 2026)_                                                      | Predates #6710 (lazy OIDC), #7175 (OTel sharing), and #8068 (undici removal). Must be rebuilt cleanly in Spike 0 before locking Nitro budgets.                                                                                 |

### Specific pathologies fixed by this redesign

1. **Standalone silos & version skew:** Only 3 modules (`zod`, `@opentelemetry/api`, `@workflow/errors`) declare `sharedSpecifiers` and 19 build standalone. Before tree-shaking, the vendored closure carries multiple copies of `@vercel/oidc` (5×), `jose` (3×), `undici` (3×), `@workflow/serde` (3×), `@vercel/cli-config` (4×; root entries in `0.3.1`–`0.6.1` embed pre-bundled Zod directly), `@vercel/cli-exec` (3×), `@vercel/queue` (2×: `0.11.1` vs `0.12.1`), `semver`, `ws`, `mime-db`, `ajv`, `ms`, and `devalue`.
2. **Whole-root over-bundling:** Bundling `export *` roots pulls unused sub-trees into every install. In comparative dry-run Rolldown tests (with `chat`, `ai`, `zod`, `@linqapp/sdk`, and optional natives external), narrowing to `eve`'s actual imported bindings shrank `@chat-adapter/slack` from **510,201 B → 21,810 B** and `@chat-adapter/twilio` from **27,350 B → 8,145 B**.
3. **Oversized CLI & niche payloads in core `eve`:** `@shadcn/registry` (3.79 MB: Babel, PostCSS, recast, undici, private Zod), `@photon-ai/chat-adapter-imessage` (2.22 MB published), and two separate QuickJS WASM runtimes (`run` 982 KB with `quickjs-wasi@3.6.0` + post-1.21.0 `@workflow/core/quickjs-assets/` 1.05 MB with `quickjs-wasi@3.10.0` + 223 KB runtime from #8080).
4. **Dead entries & zombie leaks:** `env-runner` (0 prod imports; already a dep of `nitro`), `immer` (1 unit test only), `zod-validation-error` (0 repo references), and `pruneStaleCompiledEntries()` leaking removed scoped directories across local builds.
5. **Singleton friction & browser bloat:** `@opentelemetry/api` required 184 LOC of `node_modules` directory walking in `entries/@opentelemetry/api.mjs` + ~94 LOC of duplicated resolution in `hosted-graph-plugin.ts`; vendoring `zod` causes browser double-Zod (#7292) and forced the `eve-zod-no-eval` CSP patch (#5365).
6. **Build-time patch ceremony & stripped licenses:** 14 runtime plugin instances (13 distinct plugin names) across 11 files plus 1 `.d.ts` rewrite live inside `scripts/vendor-compiled/`, while `comments: false` strips license headers from 50+ bundled transitive packages without generating a unified `THIRD_PARTY_NOTICES.txt` or SBOM.

## Target architecture

### 1. Why `preserveModules: true` stays for `eve`'s own `src/`

Five codebase contracts depend on `dist/src/**` mirroring `src/**`:

1. **`WorkflowBundleBuilder`** (`src/internal/workflow-build/builder.ts:79-86`) scans `dist/src/hosts/workflow/` and `dist/src/backcompat/` on disk via `readdir`, and `workflow-file-identity.ts:35-110` maps ~50 file paths to legacy durable workflow/step IDs.
2. **`framework-driver-cache.ts`** hashes specific directories and files under `dist/src/`.
3. **Nitro host codegen** (`resolvePackageSourceFilePath` across 30+ call sites in `compiled-artifacts.ts`, `route-handlers.ts`, `runtime-plugin.ts`, `create-host-nitro.ts`) emits imports targeting concrete `dist/src/**/*.js` paths.
4. **Built-in extensions** (`package.json#eve.builtInExtensions`) are discovered as filesystem trees under `dist/src/` and compiled through Pass 1 under the exact same policy rules (so bare `@vercel/connect`, `zod`, and `@opentelemetry/api` imports inside `packages/eve-code` and `packages/eve-git` work without special-case plugins).
5. **1:1 `.d.ts` alignment & template test imports** (`prune-declarations.mjs:53`) rely on `dist/src/**/*.js` matching `tsc`'s `dist/src/**/*.d.ts` paths.

Because Rolldown cannot run `preserveModules: true` on `src/` while simultaneously code-splitting `node_modules` into compact chunks, the build separates **preserving `eve` modules (Pass 1)** from **bundling vendored dependencies (Pass 2)**.

### 2. Declarative policy + two-pass Rolldown build

All 87 files under `packages/eve/scripts/vendor-compiled*` are replaced by one declarative policy file (`packages/eve/vendor.policy.mjs`, ~100 LOC) and two Rolldown passes inside `packages/eve/scripts/build-rolldown.mjs`:

```js
// Illustrative shape of packages/eve/vendor.policy.mjs
export default {
  // Never bundled; resolved from consumer node_modules in both Pass 1 and Pass 2
  dependencies: ["nitro", "rolldown", "zod", "@opentelemetry/api"],
  // Never bundled at runtime; optional-peer count may only shrink (guards against #6453).
  // Note: `chat` is a types-only optional peer in 1.x (vendored at runtime for Slack; see §7).
  // `@sveltejs/kit` is kept external-only if referenced, matching build-rolldown.mjs.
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
    "@sveltejs/kit",
    "just-bash",
    "braintrust",
    "dd-trace",
    "@linqapp/sdk",
    "@workflow/world-postgres",
  ],
  // Explicit allowlist of devDependencies permitted to enter Pass 2
  vendored: [/* 42 core packages listed in §7 (incl. `chat` runtime, Photon & `run` in 1.x) */],
  // Specifiers emitted as wildcard/union facades (dynamic imports, export *, user-transformed code)
  wildcardFacades: [
    "@workflow/errors",
    "@workflow/core/private",
    /* plus any auto-detected `export *` / namespace / dynamic-import targets */
  ],
  // Additional Pass 2 entrypoints reached dynamically or by Workflow-transformed user code
  extraEntries: [
    { id: "workflow-core-private", input: "@workflow/core/private" },
    { id: "workflow-world-local", input: "@workflow/world-local" },
    { id: "workflow-world-vercel", input: "@workflow/world-vercel" },
  ],
  // Resolution-level replacements scoped by importer (exact specifier match; each has an issue URL)
  replace: [
    {
      kind: "throw-on-import", // inside upstream try/catch
      importer: "*",
      specifiers: ["bufferutil", "utf-8-validate", "fsevents"],
      issue: "optional native CJS fallbacks",
    },
    {
      kind: "throw-on-call", // statically imported createWorld(); exact match so `/run-id` is untouched
      importer: "@workflow/core",
      specifiers: ["@workflow/world-local", "@workflow/world-vercel"],
      exports: ["createWorld"],
      issue: "...",
    },
    {
      kind: "module",
      importer: "@vercel/blob",
      specifiers: ["undici"],
      with: "shims/fetch.mjs",
      issue: "...",
    },
  ],
  // Packages whose runtime code must stay in their entry chunk (e.g. relative asset URLs)
  pinToEntry: ["just-secrets"],
  assets: [{ from: "just-secrets", files: ["windows.ps1"], coLocateWith: "just-secrets" }],
  // Shrinking allowlist for genuinely incompatible upstream major splits (owner + sunset required)
  allowDuplicateVersions: [
    /* audited day-1 baseline: @vercel/oidc, undici, jose, @workflow/serde, @vercel/cli-config, ... */
  ],
  // SPDX allowlist (parser supports compound expressions such as `AFL-2.1 OR BSD-3-Clause`)
  licenses: [
    "MIT",
    "Apache-2.0",
    "ISC",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "0BSD",
    "CC0-1.0",
    "BlueOak-1.0.0",
    "AFL-2.1",
  ],
  // First-party packages whose published manifest omits a license field (each verified & tracked)
  allowMissingLicense: ["@vercel/schedules"],
};
```

#### Pass 1: `src/` → `dist/src/` (`preserveModules: true`)

- Classifies every bare specifier against `vendor.policy.mjs`:
  - `node:*` / `isBuiltin()`, `eve`, `eve/*`, `#*`, `dependencies`, and `peers` → external as-is.
  - Specifiers whose package name is in `vendored` → Pass 1 inspects the importer's AST to record **exact imported value bindings** (named imports, default imports, `export { ... } from`, `export * from`, namespace imports, side-effect-only imports, and dynamic `import()`), then returns an **explicit POSIX directory-relative external path** (`relative(dirname(emittedFilePath), join(DIST_VENDOR_DIR, `${facadeId}.js`)).replaceAll("\\", "/")`). _(Explicit `relative()` is required because Rolldown's `external: "relative"` with absolute targets emits broken `../../dist/vendor/...` segments under `preserveModulesRoot`.)_
  - Any other bare specifier (`vitest`, `typescript`, `playwright-core`, etc.) → **hard build error**.
- Replaces `createVendoredZodPlugin`, `createVendoredConnectPlugin`, and `createVendoredTelemetryPlugin`, and eliminates `resolvePackageCompiledFilePath` (4 call sites).

#### Pass 2: Neutral VM build (2a) + unified node build (2b) → `dist/vendor/`

- **Facade generation:**
  - For specifiers with only static named/default imports, generates a narrow virtual entry re-exporting only the recorded bindings (e.g., `export { parseSlackWebhookBody } from "@chat-adapter/slack/webhook";`, explicitly preserving `default` exports, re-export aliases, and side-effect imports).
  - For specifiers hit by `export *`, namespace imports, dynamic `import()`, CJS `require`, or `wildcardFacades` (including `WORKFLOW_MODULE_ALIASES` targets imported by Workflow-transformed user code), generates an `export *` facade and emits `export { default } from "<spec>";` **only when the resolved module actually exports `default`** (preventing Rolldown `MISSING_EXPORT` failures on ESM-only packages like `@workflow/errors`, `@workflow/core`, `@workflow/world-local`, `@workflow/world-vercel`, and `@ai-sdk/mcp`), handling CJS interop separately.
- **Pass 2a (`platform: "neutral"` VM build):** Bundles `@workflow/errors` (and any other neutral VM-reachable vendor entry) once into `dist/vendor/`. Verifies emitted VM chunks contain zero `node:*` imports.
- **Pass 2b (`platform: "node"` unified build):** Bundles all remaining collected facades + `extraEntries` in **one** `codeSplitting: true, treeshake: true` Rolldown build into `dist/vendor/` with `chunkFileNames: "_chunks/[name]-[hash].js"` (or a package-naming callback).
  - **Externalizes `@workflow/errors` to Pass 2a's emitted output** so `WorkflowRuntimeError` has **one** shared constructor across both node and VM runtimes (`@workflow/core` checks `instanceof WorkflowRuntimeError` without a `Symbol.for` brand).
  - **Externalizes contract packages (`zod`, `@opentelemetry/api`, `ai`) and `peers` by package name including all subpaths** (`zod`, `zod/v3`, `zod/v4`, `zod/v4/core`, `zod/v4/locales/*`, `ai/*`, etc.) inside vendored code. CJS `require()` edges targeting contract packages are routed through a virtual ESM interop facade (`export * from "<spec>"`)—identical to today's `SHARED_FACADE_PREFIX`—so dual-format packages never load a second `.cjs` copy at runtime. _(Note: opaque upstream pre-bundles that already inlined Zod before publishing to npm—such as `@vercel/cli-config` `0.3.1`–`0.6.1` inside `token-util` chunks—cannot be intercepted by `resolveId`; they are tracked separately from external contract identity under a shrinking `allowEmbeddedCopies` byte/content-signature ratchet until upstream externalizes them.)_
  - **Co-located assets (`just-secrets`):** `pinToEntry: ["just-secrets"]` keeps `just-secrets/src/windows.js` inside its entry facade `dist/vendor/just-secrets.js` (never split into `_chunks/`) so `new URL("./windows.ps1", import.meta.url)` resolves cleanly on Windows, verified by a post-stage file-existence assertion.
  - **Version injection (`@workflow/world-local`):** Injects the resolved package version string in Pass 2 via a scoped `transform`/`define` (since `@workflow/world-local` already reads its own `package.json` natively in `vitest`/`eve-source`, this avoids churning a pnpm patch file on every version bump).
- **`generateBundle` + post-stage verification (over the union of Pass 2a + Pass 2b):**
  1. Uses rendered chunk module metadata (`chunk.moduleIds` / `chunk.modules`—NOT pre-tree-shake `buildEnd`) to emit `dist/THIRD_PARTY_NOTICES.txt` (referenced by `NOTICE`, alongside `comments: { legal: true }`) and `dist/vendor/sbom.cdx.json` (CycloneDX SBOM of every emitted `name@version`).
  2. Enforces the SPDX license expression allowlist + `allowMissingLicense`.
  3. Enforces the duplicate-version ratchet (`allowDuplicateVersions`, tracking exact versions with owner + sunset) and an output content-signature scan for any remaining opaque pre-bundled copies.
  4. Asserts zero `package.json` files, zero `node_modules` path segments, and an exact match between emitted files and the build manifest (atomic fresh `dist/` build prevents stale files by construction).

#### Pass 3: TypeScript declarations (`tsc` + `prune-declarations.mjs`)

- `tsc -p tsconfig.build.json` emits declarations against real `packages/eve/node_modules` types.
- **Required bare-import source type fixes** (verified via TypeScript compiler probe before codemodding `#compiled/*`):
  - Add `@types/semver` to `devDependencies`.
  - Define internal MCP helper types (`McpJsonObject`, `McpToolAnnotations`, `StandardSchemaIssue`) locally in `src/channels/mcp/` (or map to real `@modelcontextprotocol/server` exports).
  - Import `SpanProcessor` from `@opentelemetry/sdk-trace-base` (already in `devDependencies`) rather than `@vercel/otel`.
  - Use `Tokens.TableCell` from `marked` in `src/cli/dev/tui/terminal/markdown.ts`.
- `prune-declarations.mjs` is **retained**: it prunes ~1,580 unreachable internal `eve` `.d.ts` files and validates every public export under `nodenext` and `bundler` (`--skipLibCheck false`).
- **Two declaration gates:**
  1. **General zero-leak gate:** Every bare specifier in surviving `.package/dist/**/*.d.ts` must be in `dependencies`, `peerDependencies`, `eve` / `eve/*`, `#*`, `isBuiltin()`, or `/// <reference types="node">`.
  2. **Per-browser-entry zero-Zod gate:** Walk the `.d.ts` import closure of each browser entrypoint (`eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) and **fail** if any reachable `.d.ts` imports `zod` (since the general gate permits `zod` as a dependency).
- **Public third-party type cleanup (enforcing Coding Principle #5):**
  - Replace leaked types in `channels/teams/verify.ts` (`jose` `JWTPayload`), `setup/scaffold/connections/catalog.ts` (`@eve/catalog` `ConnectionProtocol`), `channels/slack/api.ts`, and `channels/twilio/api.ts` with `eve`-owned types verified by compile-time type-equality tests.
  - Inline `@standard-schema/spec`'s MIT structural interfaces (`StandardSchemaV1`, `StandardJSONSchemaV1`) into `src/shared/standard-schema.ts`.
  - **`LinqAdapter` & `PhotonIMessageAdapter` (1.x SemVer safety):** `LinqAdapter`'s upstream `.d.ts` is a concrete class with private members and `PhotonIMessageAdapter` aliases upstream `iMessageAdapter`. Run a Spike 0 assignability check: replace with `eve`-owned types _only_ if downstream assignability tests pass verbatim; otherwise retain a single scoped, sunset-dated type-only `.d.ts` artifact (not a bare uninstalled import, which fails `TS2307`) until 2.0 removes deprecated `eve/channels/photon`.
  - Test clean minimal consumers via `packed-public-types.scenario.test.ts` (including a clean run without workspace `packageExtensions` repairs).

### 3. Build coordinator, Turbo, CLI bootstrap, and resolution hooks

- **Replace `build:compiled` with `sync:extensions`:** Today `build:compiled` also owns built-in extension syncing (`sync-extensions.mjs`), and `packages/eve/turbo.json`, root `turbo.json` (`//#docs:check`, `//#guard:eve-core`, `//#guard:safety-mutations`, `@eve/core#typecheck`), `scripts/public-exports.mjs`, and CI depend on it. Decouple `sync-extensions.mjs` from `_shared.mjs` (give it its own lock helper), replace `build:compiled` with `sync:extensions` across Turbo configs and scripts, and remove `.generated/compiled` from `.github/workflows/*.yml` caches while keeping synced extension paths.
- **Consolidate build scripts:** Unify `build.mjs`, `build-js.mjs`, `build-runtime.mjs`, and dev watch around the single Pass 1 + Pass 2 + Pass 3 pipeline.
- **`bin/eve.js`:** Replace `loadVendoredSemver()` with a 10-line numeric Node-major check for `>=24` (with unit tests). Update `ensureBuiltCli()` (`bin/eve.js:285-300`) to invoke the **unified build coordinator** (`sync:extensions` + Pass 1 + Pass 2 via `build-runtime.mjs`) rather than `tsc`-only, so cold workspace checkouts always emit both `dist/src/` and `dist/vendor/` consistently (avoiding broken `dist/vendor/` lookups when `resolvePackageBuildRoot()` detects `dist/`). Preserve `dev-entry.js` fast path and Bun checks.
- **`package-imports-hook.ts` & `package-imports.ts`:** Keep the #6424 startup optimization, remove the `#compiled/` branch, and maintain **two separate roots**: `distSourceRoot` (`dist/src/`) for `#*.js` and `DIST_IMPORT_OVERRIDES`, and `distRoot` (`dist/`) strictly for the relative `./`/`../` `.js` fast-path guard so relative `../vendor/` imports stay fast without shifting `#*.js` resolution.
- **Other hardcoded `compiled/` touch points:** Update `src/hosts/workflow/default-world-modules.dist.ts:14-18` (routing `requireEveInternal` through thin 1-line wrapper modules `src/hosts/workflow/vendor-world-{local,vercel}.ts` under `dist/src/` rather than passing `vendor/...` into `#*.js`), `src/internal/workflow-build/builder-support.ts:249-272` (`createEvePackageImportsPlugin` redirecting both native source bare `@workflow/core` and packed relative `../vendor/` facade imports to `workflow-core-shim` before Node code enters the VM), `src/internal/application/package.ts:21-24`, `src/internal/nitro/host/compiled-artifacts.ts:220,242,258`, `src/internal/nitro/host/host-plugins.ts:248-261` (QuickJS stub matcher), `src/internal/bundler/vendored-dependency-log.ts:26-27`, `src/testing/core-browser-bundle.ts:8`, `src/testing/workflow-vitest-plugin.ts:12-22`, all `vitest.*.config.ts` `#compiled` aliases, `test/scenarios/compiled-vendor-assets.scenario.test.ts`, `test/bin-bootstrap.test.ts`, `src/internal/package-imports.test.ts`, and `scripts/guard-eve-core.mjs`.

### 4. Contract packages (`zod`, `@opentelemetry/api`, `ai`)

Amend AGENTS.md Coding Principle #5 and `nitro-bundle-report-budget.mjs` to allow **4 direct runtime `dependencies`**:

| Package              | Manifest                                            | Range & contract                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nitro`              | `dependencies`                                      | Existing (`deps: { install: false, paths: { rolldown } }`).                                                                                                                                                                                                                                                                                                                                                                     |
| `rolldown`           | `dependencies`                                      | Existing.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `zod`                | **`dependencies`**                                  | `"^4.6.6"` (matches the security floor in `pnpm-workspace.yaml:93`; verified to export `z.validate`, though the 3 call sites in `request-headers.ts:80`, `shared/input.ts:58`, and `mock-model-adapter.ts:660` can use `.safeParse().success` if a lower 4.x floor is later desired). Zero transitive deps; **+0 net packages** in `eve init`; externalized in Pass 1 and Pass 2 (via CJS interop facade for `require("zod")`). |
| `@opentelemetry/api` | **`dependencies`** (remove from `peerDependencies`) | **`"^1.9.0"`** (satisfies `@vercel/otel` `>=1.9.0 <2.0.0`, `@vercel/agent-runs` `^1.9.0`, and `@ai-sdk/otel` `1.9.1`). Zero transitive deps (116 KB tgz / 1.00 MB unpacked at 1.9.1; 131 KB tgz at 1.10.0); **+1 net package** in `eve init`; externalized in Pass 1 and Pass 2.                                                                                                                                                |
| `ai`                 | Required `peerDependency` (unchanged)               | Externalized across **all** Pass 2 vendor chunks, neutralizing `@ai-sdk/otel`'s exact `ai` pin.                                                                                                                                                                                                                                                                                                                                 |

**Honest singleton guarantees & canonical resolution:** Declaring `zod` and `@opentelemetry/api` as direct `dependencies` provides guaranteed fallback availability (including peerless `npx`/`bunx`/`yarn dlx`/`--legacy-peer-deps` per #6452) and single-copy deduplication across npm, pnpm 12.29, and bun when app ranges overlap—**not** automatic immunity to consumer version skew or dual CJS/ESM OTel instances. Therefore:

- Preserve canonical app-root resolution in `authored-package-boundary.ts` (`createGenerationPackageBoundaryPlugin` and `createRuntimeLoaderPackageBoundaryPlugin`) and Nitro final linking so authored prebundles and server bundles link to the single compatible app `zod` / `@opentelemetry/api` when installed.
- Delete `entries/@opentelemetry/api.mjs` and the `#compiled/@opentelemetry/api` redirect in `hosted-graph-plugin.ts:92-165` **only after** verifying that existing scenarios—app/eve version skew, separate dev-worker app roots, pre-created CJS/ESM tracers, and cross-module span parenting (`compiled-vendor-assets.scenario.test.ts:276-455`)—pass under direct-dependency resolution.

### 5. Zero-Zod, strict-CSP browser client boundary (#7292 & #5365)

Runtime and declaration reachability differ and must both be addressed cleanly:

- **7 runtime Zod files** reachable from browser entrypoints: `src/client/agent-info-schema.ts`, `src/client/health-schema.ts`, `src/client/extension-mount.ts`, `src/protocol/delivery.ts`, `src/protocol/prewarm-session.ts`, `src/shared/input.ts` (splitting `answerSchema` into a server-only `src/protocol/answer-schema.ts` and updating `channels/mcp/index.ts:52,548` and `testing/mocks/mock-channel-operations.ts:9,35` detaches file #7: `src/protocol/session-events/common.ts`).
- **17 `.d.ts` files** reachable from all 5 browser entrypoints (`eve/client`, `react`, `vue`, `svelte`, `solid`): the 13 `src/protocol/session-events/families/*.ts` modules (due to co-located `*Schemas` consts), `protocol/{cancel-turn,delivery,prewarm-session}`, and `shared/input`.
- **Fix:** Replace runtime Zod validation in the 7 runtime files with parity-tested plain TypeScript validators, split the 13 session-event family modules (and `eve/events` if affected) into Zod-free `*.types.ts` (plain TS wire interfaces) and server-only `*.schemas.ts`, and enforce the **per-browser-entry zero-Zod `.d.ts` gate** alongside a runtime zero-Zod / zero-`dist/vendor/` / zero-`node:*` browser closure check.
- Rewrite `src/client/csp.test.ts` to test real packed browser entrypoints under proxied `globalThis.Function` (never importing `#compiled/zod`).
- Explicitly note that `eve/experimental/agent/browser` (#7734) is experimental and may consume external `zod` under browser CSP; add a guard that no browser-condition entry ever reaches `dist/vendor/`.
- In Spike 0, verify why `vue`/`svelte`/`solid` use a separate unminified Rolldown build (`build-rolldown.mjs:311-343`, ~520 KB) and fold them into Pass 1 if safe.

### 6. Companion `@eve/*` packages (without optional peers on `eve`)

- **Rule:** Companion packages live under `packages/`, use the same `vendor.policy.mjs` build library, peer on `eve` (never the reverse, so `eve`'s optional-peer count never grows and #6453 never regresses), and are added to `scripts/assert-changeset-publish-packages.mjs`'s publish allowlist.
- **`@eve/quickjs` (1.x minor — `experimental.workflow.vm` has no stability promise):**
  - `@workflow/core`'s runtime JS remains in core `eve`; `@eve/quickjs` packages the 5 `quickjs-wasi` binary assets (`encoding.so`, `headers.so`, `quickjs.wasm`, `structured-clone.so`, `url.so`) plus an explicit verified asset-loader entrypoint.
  - Because `@workflow/core@5.13.1`'s `createPrebuiltQuickJSBaseline(workflowCode)` calls `prepareBaselineSnapshot(code, "build")` without a loader (falling back to `readQuickJSAssets()` against installed `quickjs-wasi`/`@workflow/core`, neither present in a packed `eve` + `@eve/quickjs` install), a pinned `@workflow/core` patch (or upstream API change) must accept and thread the verified `@eve/quickjs` loader through both `readQuickJSAssets` and `createPrebuiltQuickJSBaseline`—covering `experimental.workflow.vm === "quickjs"`, `WORKFLOW_VM=quickjs`, and `WORKFLOW_QUICKJS_PREBUILT_BASELINE=1` (including under the Node VM).
  - Application builds resolve `@eve/quickjs` from the app root, validate SHA-256 digests against `@workflow/core`'s `quickjsAssetDigests` before baseline generation, pass the verified asset directory through `WorkflowArtifacts.quickjsAssetsDir`, and replace the `/compiled/` regex in `host-plugins.ts:248-261` with an explicit seam check.
  - Build-time CI verifies `@eve/quickjs`'s bundled `quickjs-wasi` digests match `@workflow/core`'s `quickjsAssetDigests`, and a packed scenario test runs baseline generation and QuickJS VM execution with **only** `eve` and `@eve/quickjs` installed (no raw `quickjs-wasi` or `@workflow/core`).
- **`@eve/channel-photon` (1.x additive + `@deprecated` on `eve/channels/photon` → 2.0 core removal):**
  - Publishes `@eve/channel-photon` carrying `@photon-ai/chat-adapter-imessage` with direct synchronous adapter construction and `chat` shared cleanly with `eve` (or bundled consistently).
  - Keeps `eve/channels/photon` working in 1.x (preserving SemVer per Coding Principle #6) and marks it `@deprecated`, removing Photon from core `eve` in 2.0.
- **`run` (decided explicitly: stays in core `eve` for 1.x → moves to `@eve/quickjs` in 2.0):**
  - `run` backs stable `eve/tools/workflow` (`tools/provided/workflow.ts`) and any graph node with `workflowProgram` (`host-spec.ts:136-140`), so it stays cleanly vendored in Pass 2 during 1.x and moves into `@eve/quickjs` in 2.0 (ideally sharing one `quickjs-wasi` engine upstream).

### 7. Complete disposition of all 55 currently vendored modules

| Current `#compiled/*` module       | Source package                     | Target disposition                                            | Notes                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ---------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `env-runner`                       | `env-runner`                       | **Delete**                                                    | 0 prod imports; already a dep of `nitro`.                                                                                                                                                                                                                                                        |
| `immer`                            | `immer`                            | **Delete from vendor**                                        | 0 prod imports; stays in `devDependencies` for 1 test (or replace with `Object.freeze`).                                                                                                                                                                                                         |
| `zod-validation-error`             | `zod-validation-error`             | **Delete**                                                    | 0 repo references.                                                                                                                                                                                                                                                                               |
| `eventsource-parser/stream`        | `eventsource-parser`               | **Delete** (`typeOnly`)                                       | Resolved natively by `tsc`.                                                                                                                                                                                                                                                                      |
| `json-schema`                      | `@types/json-schema`               | **Delete** (`typeOnly`)                                       | Resolved natively by `tsc`.                                                                                                                                                                                                                                                                      |
| `@ai-sdk/provider-utils`           | `@ai-sdk/provider-utils`           | **Delete** (`typeOnly`)                                       | Resolved natively by `tsc`.                                                                                                                                                                                                                                                                      |
| `@workflow/serde`                  | `@workflow/serde`                  | **Delete** (`typeOnly`)                                       | Resolved natively by `tsc`.                                                                                                                                                                                                                                                                      |
| `@standard-schema/spec`            | `@standard-schema/spec`            | **Inline types in-tree** (`typeOnly`)                         | Copy MIT structural interfaces into `src/shared/standard-schema.ts` (zero runtime code).                                                                                                                                                                                                         |
| `@vercel/sdk`                      | `@vercel/sdk`                      | **Replace in-tree**                                           | 45.4 MiB raw for 2 JSON helpers in `vercel-trusted-sources.ts` → ~30 LOC + round-trip tests.                                                                                                                                                                                                     |
| `shadcn-registry`                  | `@shadcn/registry`                 | **Replace in-tree**                                           | 3.79 MB (Babel/PostCSS/private Zod) → native `fetch` + `jsonc-parser` client for `eve registry search\|view` & eve items (preserving `registry.ts:525-623` setup, install policy, web config, and rollback semantics); invoke `shadcn` CLI on demand only for third-party web-UI AST transforms. |
| `@ai-sdk/google`                   | `@ai-sdk/google`                   | **Replace in-tree**                                           | Used only for `google.tools.googleSearch({})`; `builtin-provider-tools.ts` emits static descriptors for OpenAI, Anthropic, and Google validated by a devDep parity test against the SDKs.                                                                                                        |
| `zod`                              | `zod`                              | **Core `dependencies`** (`^4.6.6`)                            | Zero transitives; external in Pass 1 & Pass 2 (CJS ESM facade); zero-Zod browser client.                                                                                                                                                                                                         |
| `@opentelemetry/api`               | `@opentelemetry/api`               | **Core `dependencies`** (`^1.9.0`)                            | Zero transitives (116–131 KB tgz); external in Pass 1 & Pass 2; deletes OTel walkers once scenario parity passes.                                                                                                                                                                                |
| `chat`                             | `chat`                             | **Pass 2 `dist/vendor/`** (+ types-only optional peer)        | **Must stay vendored at runtime in 1.x**: `eve/channels/slack` statically reaches `chat` while `eve-slack-agent-template` has no `chat` installed. Narrow facade + packed no-`chat` Slack test.                                                                                                  |
| `@photon-ai/chat-adapter-imessage` | `@photon-ai/chat-adapter-imessage` | **Pass 2 in 1.x (deprecated) → `@eve/channel-photon` in 2.0** | Publish companion `@eve/channel-photon` in 1.x; preserve non-breaking `eve/channels/photon` until 2.0 removal.                                                                                                                                                                                   |
| `run`                              | `run`                              | **Pass 2 in 1.x → `@eve/quickjs` in 2.0**                     | Backs stable `eve/tools/workflow` & `host-spec.ts:136-140`; stays non-breaking in 1.x.                                                                                                                                                                                                           |
| `@workflow/core`                   | `@workflow/core`                   | **Pass 2b `dist/vendor/`**                                    | Behind `#hosts/workflow/runtime/index.js` facade (VM redirects to `workflow-core-shim.ts`); `./private` added via pnpm patch + `extraEntries`; QuickJS binary assets extracted to `@eve/quickjs`.                                                                                                |
| `@workflow/errors`                 | `@workflow/errors`                 | **Pass 2a `dist/vendor/`** (neutral VM, shared)               | Built once as `platform: "neutral"` (`node:*`-free); externalized from Pass 2b so `WorkflowRuntimeError` is 1 class.                                                                                                                                                                             |
| `@workflow/world`                  | `@workflow/world`                  | **Pass 2b `dist/vendor/`**                                    | Narrow facade (`HookSchema`, `startHookId`).                                                                                                                                                                                                                                                     |
| `@workflow/world-local`            | `@workflow/world-local`            | **Pass 2b `dist/vendor/`**                                    | `extraEntries` + Pass 2 version token injection.                                                                                                                                                                                                                                                 |
| `@workflow/world-vercel`           | `@workflow/world-vercel`           | **Pass 2b `dist/vendor/`**                                    | `extraEntries`.                                                                                                                                                                                                                                                                                  |
| `@vercel/oidc`                     | `@vercel/oidc`                     | **Pass 2b `dist/vendor/`**                                    | Narrow facade; lazy CLI token refresh via pnpm patch.                                                                                                                                                                                                                                            |
| `@vercel/otel`                     | `@vercel/otel`                     | **Pass 2b `dist/vendor/`**                                    | Externalizes `@opentelemetry/api`.                                                                                                                                                                                                                                                               |
| `@vercel/agent-runs`               | `@vercel/agent-runs`               | **Pass 2b `dist/vendor/`**                                    | Externalizes `@opentelemetry/api` and `ai`.                                                                                                                                                                                                                                                      |
| `@vercel/blob`                     | `@vercel/blob`                     | **Pass 2b `dist/vendor/`**                                    | Policy replaces `undici` with `shims/fetch.mjs`.                                                                                                                                                                                                                                                 |
| `@vercel/connect`                  | `@vercel/connect`                  | **Pass 2b `dist/vendor/`**                                    | Narrow facade (plus union shim in `bundle-v1/`); avoids #6453 optional-peer storm.                                                                                                                                                                                                               |
| `@vercel/queue`                    | `@vercel/queue`                    | **Pass 2b `dist/vendor/`**                                    | Narrow facade (0.11.1 vs `world-vercel`'s 0.12.1 tracked in `allowDuplicateVersions` until aligned).                                                                                                                                                                                             |
| `@vercel/schedules`                | `@vercel/schedules`                | **Pass 2b `dist/vendor/`**                                    | Narrow facade (`allowMissingLicense` tracked).                                                                                                                                                                                                                                                   |
| `@vercel/sandbox`                  | `@vercel/sandbox`                  | **Pass 2b `dist/vendor/`**                                    | Core Vercel default (`sandbox/providers/default.ts:245`, `self-modification/deployed-sandbox.ts`); externalizes `zod`.                                                                                                                                                                           |
| `@vercel/detect-agent`             | `@vercel/detect-agent`             | **Pass 2b `dist/vendor/`**                                    | Narrow facade (`determineAgent`).                                                                                                                                                                                                                                                                |
| `@ai-sdk/mcp`                      | `@ai-sdk/mcp`                      | **Pass 2b `dist/vendor/`**                                    | 3 behavioral fixes via `pnpm-workspace.yaml` `patchedDependencies`.                                                                                                                                                                                                                              |
| `@ai-sdk/otel`                     | `@ai-sdk/otel`                     | **Pass 2b `dist/vendor/`**                                    | Externalizes `ai` and `@opentelemetry/api`.                                                                                                                                                                                                                                                      |
| `@ai-sdk/provider`                 | `@ai-sdk/provider`                 | **Pass 2b `dist/vendor/`**                                    | Narrow facade.                                                                                                                                                                                                                                                                                   |
| `@ai-sdk/openai`                   | `@ai-sdk/openai`                   | **Pass 2b `dist/vendor/`**                                    | Public `eve/models/openai`; externalizes `zod`.                                                                                                                                                                                                                                                  |
| `@ai-sdk/anthropic`                | `@ai-sdk/anthropic`                | **Pass 2b `dist/vendor/`**                                    | Public `eve/models/anthropic`; externalizes `zod`.                                                                                                                                                                                                                                               |
| `@opentelemetry/otlp-transformer`  | `@opentelemetry/otlp-transformer`  | **Pass 2b `dist/vendor/`**                                    | Keeps 18.6 MB transitive closure (incl. 12.0 MB `@opentelemetry/semantic-conventions`) out of `node_modules` (~25 KB bundled); externalizes `@opentelemetry/api`.                                                                                                                                |
| `@modelcontextprotocol/server`     | `@modelcontextprotocol/server`     | **Pass 2b `dist/vendor/`**                                    | Retains `allErrors: false` via `pnpm-workspace.yaml` `patchedDependencies` (preserves multi-dialect 2020-12/2019-09/07/06 + `addFormats` across both `McpServer` and `fromJsonSchema`).                                                                                                          |
| `@agentclientprotocol/sdk`         | `@agentclientprotocol/sdk`         | **Pass 2b `dist/vendor/`**                                    | Keeps `eve acp` working under global/peerless installs.                                                                                                                                                                                                                                          |
| `@chat-adapter/slack`              | `@chat-adapter/slack`              | **Pass 2b `dist/vendor/`**                                    | Narrow named facades (21.8 KB in dry-run vs 510 KB root); `eve`-owned API types.                                                                                                                                                                                                                 |
| `@chat-adapter/twilio`             | `@chat-adapter/twilio`             | **Pass 2b `dist/vendor/`**                                    | Narrow named facades (8.1 KB in dry-run vs 27.4 KB root); `eve`-owned API types.                                                                                                                                                                                                                 |
| `@chat-adapter/state-memory`       | `@chat-adapter/state-memory`       | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `@linqapp/chat-sdk-adapter`        | `@linqapp/chat-sdk-adapter`        | **Pass 2b `dist/vendor/`**                                    | 30 KB narrowed; verify `LinqAdapter` assignability in Spike 0.                                                                                                                                                                                                                                   |
| `@eve/catalog`                     | `@eve/catalog`                     | **Pass 2b `dist/vendor/`**                                    | Private workspace package; `eve`-owned `ConnectionProtocol` type.                                                                                                                                                                                                                                |
| `@cfworker/json-schema`            | `@cfworker/json-schema`            | **Pass 2b `dist/vendor/`**                                    | 22 KB, zero deps.                                                                                                                                                                                                                                                                                |
| `jose`                             | `jose`                             | **Pass 2b `dist/vendor/`**                                    | Shared chunks; `eve`-owned `TeamsJwtPayload` type.                                                                                                                                                                                                                                               |
| `js-yaml`                          | `js-yaml`                          | **Pass 2b `dist/vendor/`**                                    | Narrow facade (`CORE_SCHEMA`, `loadAll`, `mergeTag`).                                                                                                                                                                                                                                            |
| `croner`                           | `croner`                           | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `commander`                        | `commander`                        | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `@clack/core`                      | `@clack/core`                      | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `chokidar`                         | `chokidar`                         | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `jsonc-parser`                     | `jsonc-parser`                     | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `just-secrets`                     | `just-secrets`                     | **Pass 2b `dist/vendor/`**                                    | `pinToEntry` + co-located `windows.ps1` asset.                                                                                                                                                                                                                                                   |
| `marked`                           | `marked`                           | **Pass 2b `dist/vendor/`**                                    | Shared chunks (`Tokens.TableCell` in markdown renderer).                                                                                                                                                                                                                                         |
| `picocolors`                       | `picocolors`                       | **Pass 2b `dist/vendor/`**                                    | Shared chunks.                                                                                                                                                                                                                                                                                   |
| `semver`                           | `semver`                           | **Pass 2b `dist/vendor/`**                                    | Shared chunks (`bin/eve.js` uses numeric `>=24` check; `@types/semver` in devDeps).                                                                                                                                                                                                              |

_(Count check: 7 deleted + 4 replaced/inlined + 2 promoted to `dependencies` + 42 Pass 2 entries [including `chat`, plus Photon & `run` retained in 1.x and extracted in 2.0] = **55 modules**.)_

### 8. Complete disposition of all 15 existing vendor build patches (14 runtime plugins + 1 `.d.ts` rewrite)

| Current plugin / patch                                                | Instances | Target disposition                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | --------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eve-zod-no-eval` (`zod.mjs`)                                         |         1 | **Deleted.** Zero-Zod browser client removes Zod from browser CSP surface.                                                                                                                                                               |
| `eve:preserve-opentelemetry-api-singleton` (`@opentelemetry/api.mjs`) |         1 | **Deleted.** `@opentelemetry/api` is a direct dependency (after parity tests pass).                                                                                                                                                      |
| `eve-json5-shim` (`shadcn-registry.mjs`)                              |         1 | **Deleted.** `@shadcn/registry` replaced in-tree.                                                                                                                                                                                        |
| `Request["duplex"]` `.d.ts` rewrite (`@workflow/core.mjs:324`)        |         1 | **Deleted.** No vendored `.d.ts` files emitted.                                                                                                                                                                                          |
| `eve-optional-native-stub` (`@chat-adapter/slack`, `@vercel/sandbox`) |         2 | **`vendor.policy.mjs#replace`** (`kind: "throw-on-import"`).                                                                                                                                                                             |
| `eve:vercel-blob-undici-shim` (`@vercel/blob.mjs`)                    |         1 | **`vendor.policy.mjs#replace`** (`kind: "module"`, `undici` → `shims/fetch.mjs`).                                                                                                                                                        |
| `eve:stub-core-world-factories` (`@workflow/core.mjs`)                |         1 | **`vendor.policy.mjs#replace`** (`kind: "throw-on-call"`, exact match on `@workflow/world-local` and `@workflow/world-vercel`).                                                                                                          |
| `eve:patch-core-quickjs-assets-loader` (`@workflow/core.mjs`)         |         1 | **Moves to `@eve/quickjs` companion seam** (pinned `@workflow/core` patch threading the verified `@eve/quickjs` loader into both `readQuickJSAssets` and `createPrebuiltQuickJSBaseline`).                                               |
| `eve-workflow-world-local-version` (`@workflow/world-local.mjs`)      |         1 | **Pass 2 version injection** (reads `package.json` natively in dev/test; no patch churn on version bumps).                                                                                                                               |
| `eve-ai-sdk-mcp-*` (`@ai-sdk/mcp.mjs`)                                |         3 | **Top-level `patchedDependencies` in `pnpm-workspace.yaml`** (`patches/@ai-sdk__mcp@<ver>.patch`, upstream issue + sunset).                                                                                                              |
| `eve-lazy-vercel-oidc-index` (`@vercel/oidc.mjs`)                     |         1 | **Top-level `patchedDependencies` in `pnpm-workspace.yaml`** (`patches/@vercel__oidc@<ver>.patch`, upstream issue + sunset).                                                                                                             |
| `eve-mcp-fail-fast-validation` (`@modelcontextprotocol/server.mjs`)   |         1 | **Top-level `patchedDependencies` in `pnpm-workspace.yaml`** (`patches/@modelcontextprotocol__server@<ver>.patch`, preserves multi-dialect 2020-12/2019-09/07/06 + `addFormats` across both `McpServer` and `fromJsonSchema`).           |
| _(New)_ `@workflow/core` `./private` export                           |    _(+1)_ | **Top-level `patchedDependencies` in `pnpm-workspace.yaml`** (adds `"./private": "./dist/private.js"` to `exports` so `tsc`, `vitest`, `eve-source`, and Pass 2 resolve `@workflow/core/private` identically until upstream exports it). |

_(All `patchedDependencies` entries live at top-level in `pnpm-workspace.yaml`—not `package.json#pnpm`—and are restricted strictly to vendored packages. If Spike 0 hits a blocker with `patchedDependencies` under `virtualStoreType: global`, resolve the pnpm configuration before cutting over rather than introducing a Pass-2-only transform that diverges between source tests and shipped output.)_

## Backcompat, security, and CI invariants

### Bidirectional `BUNDLE_FORMAT_VERSION = 1` backcompat (`docs/guides/portable-bundles.md:66`)

Per AGENTS.md Coding Principle #16 (_Quarantine backcompat_):

- **Audit and freeze all historical v1 specifiers:** Scan published `eve@1.12.0`–`1.21.0` tarballs and built-in extension dists (which import `#compiled/@vercel/connect/index.js` in `code/extension/lib/connect-authentication.js` and `git/extension/lib/{connect-user-auth,github-shell}.js`, alongside `zod/*`, `@opentelemetry/api/index.js`, and `@standard-schema/spec/index.js`). Replace the `./internal/compiled/*` wildcard export with an explicit frozen map pointing to `packages/eve/src/backcompat/bundle-v1/` shims re-exporting the **union of historical bindings** (never narrow Pass 2 facades).
- **Freeze v1 emission for new→old compatibility:** Update `src/internal/authored-package-boundary.ts` so portable bundle compilation handles relative `../vendor/` facades explicitly (currently line 121 skips relative paths via `!isPackageImport`): inline `dist/vendor/*` modules, and **continue emitting frozen `eve/internal/compiled/*` specifiers** for framework-owned contract packages while `BUNDLE_FORMAT_VERSION === 1` (older `eve@1.21.0` hosts lack `zod`/`@opentelemetry/api` dependencies beside a relocated bundle). Switch to bare specifiers only at `BUNDLE_FORMAT_VERSION = 2`.
- **Verification & sunset:** Test **both** old-producer → new-runtime and new-producer → old-runtime using packed tarballs in disjoint installs. Delete `src/backcompat/bundle-v1/` and `./internal/compiled/*` when v1 support ends.

### Mechanical invariants & guardrails

1. **No shadow vendor tree (`scripts/guard-invariants.mjs` & `guard-syntax-rules.mjs`):**
   - Replace Rule 30 with hard bans on `#compiled/*` imports, `scripts/vendor-compiled/`, `.generated/compiled/`, any `package.json` under `dist/vendor/`, and any `node_modules` path segment under `dist/`.
   - Remove `.generated/compiled` from `.github/workflows/*.yml` caches and Rule 93 (updating cache keys to hash extension sources only); update `scripts/guard-eve-core.mjs` and AGENTS.md P12 wording.
   - Enforce upstream issue URL + sunset metadata on every `patches/*.patch` and `vendor.policy.mjs#replace` entry, and reject patches targeting non-vendored packages.
2. **Import & declaration boundaries (`build.mjs` & `prune-declarations.mjs`):**
   - AST-based bare-import gate across all `dist/**/*.js` (generalizing `check-bin-runtime-dependencies.mjs`, safe against template string literals): every bare import must be in `dependencies`, `peerDependencies`, `eve` / `eve/*`, `#*`, or `isBuiltin()`.
   - General zero-leak `.d.ts` gate + **per-browser-entry zero-Zod `.d.ts` closure gate** in `prune-declarations.mjs`, plus clean minimal-consumer `packed-public-types.scenario.test.ts` (without workspace `packageExtensions`).
3. **Output-level deduplication, licenses & SBOM (`generateBundle` + post-stage):**
   - Over the **union** of Pass 2a + Pass 2b rendered chunks, emit `dist/THIRD_PARTY_NOTICES.txt` + `dist/vendor/sbom.cdx.json`, enforce SPDX expression allowlist + `allowMissingLicense`, enforce exact output manifest + clean staging tree, and enforce the shrinking `allowDuplicateVersions` ratchet + output content scan.
4. **Browser, VM, CLI, Slack & Nitro runtime checks:**
   - Assert browser entry closures (`eve/client`, `react`, `vue`, `svelte`, `solid`) import zero `zod`, zero `dist/vendor/`, and zero `node:*`, and pass `csp.test.ts` on packed entries; assert browser-condition entries never reach `dist/vendor/`.
   - Assert Workflow VM chunks import zero `node:*` builtins.
   - Add a **peerless CLI smoke test**: install packed `eve.tgz` with `--legacy-peer-deps` / peers disabled and run `eve --help` and `eve init --non-interactive` (verifying `cli/run.ts` and `cli/dev-entry.ts` still avoid static `ai` imports).
   - Add a **no-`chat` packed Slack test** verifying `eve/channels/slack` imports and builds without `chat` installed.
   - Assert **1 canonical external contract copy** of `zod` and `@opentelemetry/api` in fresh `weather-agent` Nitro `.output/` on a **packed-tarball consumer** (not only inside the catalog-aligned monorepo), while budgeting opaque upstream embedded copies (e.g., `@vercel/cli-config`'s inlined Zod inside `token-util`) separately under the shrinking `allowEmbeddedCopies` content-signature ratchet.
5. **Honest CI budgets (`nitro-bundle-report-budget.mjs` + `AGENTS.md` Principle 5):**
   - Amend `AGENTS.md` Principle 5 and `nitro-bundle-report-budget.mjs` to allow `["nitro", "rolldown", "zod", "@opentelemetry/api"]` as runtime `dependencies` and forbid growing optional `peerDependencies`.
   - Separate and ratchet budgets from the Spike 0 baseline:
     - Minimal runtime install (`eve + ai + zod`): **≤ 23 packages** (22 → 23).
     - Full `eve init` (`init-install-report.mjs` + empty-cache `benchmark-init.mjs`): baseline + 1 package, no latency regression.
     - **1.x tarball & vendor budget** (Photon & `run` retained for SemVer): `dist/vendor/` **≤ 9.5 MB** (down from 14.62 MB published), `eve.tgz` **≤ 5.5 MB** (down from 7.34 MB).
     - **2.0 tarball & vendor budget** (after Photon & `run` move to companions): `dist/vendor/` **≤ 6.0 MB**, `eve.tgz` **≤ 4.2 MB**.
     - Nitro `.output/` unique function bytes, browser client gzipped bytes, and `benchmark-startup.mjs` CLI latency.

## Pre-implementation spikes & delivery sequence

Run **Spike 0** before modifying production code:

1. Capture fresh baseline reports on current `main` (`weather-agent` rebuild post-#8068, `package-publish-report.mjs`, `init-install-report.mjs`, `benchmark-init.mjs`, `benchmark-startup.mjs`).
2. Verify `pnpm-workspace.yaml` top-level `patchedDependencies` under `virtualStoreType: global` (for `@ai-sdk/mcp`, `@vercel/oidc`, `@modelcontextprotocol/server`, and `@workflow/core` `./private` export).
3. Run a clean-checkout native `tsc` probe on bare imports to catch any remaining stub-invented types beyond `semver`, MCP, `@vercel/otel` `SpanProcessor`, and `marked` `TableCell`, and verify downstream assignability for `LinqAdapter` and `PhotonIMessageAdapter`.
4. Verify why `vue`/`svelte`/`solid` use a separate unminified Rolldown build (#6621) before folding them into Pass 1.
5. Verify OTel scenarios (`compiled-vendor-assets.scenario.test.ts:276-455`) under direct `@opentelemetry/api: "^1.9.0"` resolution.

### End-to-end delivery sequence

Phases 1–3 below are **one atomic cutover on this PR** so there is never an intermediate build where legacy `vendor-compiled` declaration rewriters, legacy strict string-replace plugins, or legacy `createRuntimeDependencyPlugin` (which skips `zod/*` subpaths and CJS `require-call` edges) collide with the new mechanism:

1. **Browser zero-Zod & in-tree replacements (independent, non-conflicting prep commits on this PR):**
   - Make the 7 browser runtime files and 17 browser `.d.ts` files (splitting the 13 session-event family modules into `*.types.ts` / `*.schemas.ts` and moving `answerSchema` out of `shared/input.ts`) zero-Zod, and update `csp.test.ts`.
   - Replace `@vercel/sdk`, `@shadcn/registry` (read/eve items + `shadcn` CLI fallback for third-party web-UI AST transforms), and `builtin-provider-tools.ts` (`@ai-sdk/google`); inline `@standard-schema/spec`; replace leaked public third-party types (`jose`, `@eve/catalog`, Slack/Twilio APIs, and `LinqAdapter`/`PhotonIMessageAdapter` per Spike 0 assignability) with `eve`-owned interfaces and type-equality tests.
2. **Atomic vendor-engine, contract-dependency, patch, and bare-import cutover (landed together so every build stays green):**
   - Promote `zod` (`^4.6.6`) and `@opentelemetry/api` (`^1.9.0`) to `dependencies`, delete the 278 LOC of OTel walkers + `eve-zod-no-eval`, and simultaneously introduce `vendor.policy.mjs`, Pass 1 narrow-facade collector (POSIX directory-relative paths), Pass 2a neutral VM build (`@workflow/errors`) + Pass 2b unified node build (subpath-aware contract externalization + CJS ESM interop facades + conditional `default` re-exports + `generateBundle` SBOM/NOTICE/SPDX/duplicate/embedded-copy gates).
   - Add top-level `patchedDependencies` in `pnpm-workspace.yaml` (`@ai-sdk/mcp`, `@vercel/oidc`, `@modelcontextprotocol/server`, `@workflow/core` `./private` + QuickJS baseline loader) **in the exact same change** that deletes `scripts/vendor-compiled/` (preventing double-patching failures against legacy plugins) and removes `env-runner`, `immer`, `zod-validation-error`, and the 4 `typeOnly` shims.
   - Install `src/backcompat/bundle-v1/` (including `@vercel/connect` + historical union shims + frozen v1 portable emission in `authored-package-boundary.ts`), `prune-declarations.mjs` general + per-browser zero-Zod `.d.ts` gates, `bin/eve.js` numeric `>=24` check + unified coordinator cold bootstrap, `package-imports.ts` dual-root update, `sync:extensions` Turbo/CI split, and fold `vue`/`svelte`/`solid` into Pass 1 if Spike 0 confirms safe.
   - Codemod all `#compiled/*` imports in `src/` to bare npm specifiers (with `@types/semver`, MCP local types, `SpanProcessor` from `@opentelemetry/sdk-trace-base`, `Tokens.TableCell` from `marked`); update all hardcoded `compiled/` paths (`default-world-modules.dist.ts` via `src/hosts/workflow/vendor-world-*.ts` wrappers, `builder-support.ts` VM redirect, `vendored-dependency-log.ts`, `core-browser-bundle.ts`, `workflow-vitest-plugin.ts`, `host-plugins.ts`, `compiled-artifacts.ts`); delete `.generated/compiled`, Vitest `#compiled` aliases, and `.generated/compiled` CI caches; update `AGENTS.md` Principle 5, docs (`portable-bundles.md`), changeset, and CI budgets.
   - _(If an implementer ever splits Step 2 across standalone mergeable PRs instead of one PR, keep `zod.mjs`/`@opentelemetry/api.mjs` or extend `createRuntimeDependencyPlugin` for `zod/*` + CJS facades until Pass 2 lands, delete each legacy plugin in the exact PR that adds its pnpm patch, and install `bundle-v1/` before deleting `#compiled/*`.)_
3. **Companion extractions (deferred to follow-up PRs — no new npm packages published in this initial PR):**
   - This initial PR keeps QuickJS WASI binary assets cleanly managed by `vendor.policy.mjs#assets` under `dist/vendor/quickjs-assets/` (with SHA-256 verification and threaded baseline loader) and keeps `eve/channels/photon` unchanged (non-deprecated) in core `eve`.
   - Extracting `@eve/quickjs` and `@eve/channel-photon` as separately published npm companion packages (with core removal of Photon and `run` deferred to 2.0 per SemVer stability policy) is scoped to follow-up PRs once new-package publishing is scheduled.

## Implementation results (measured)

Measured on darwin arm64 (Node `v26.15.1`) comparing pre-change `main` (`4f853d2593`) against the implemented two-pass Rolldown vendor build (no new npm packages published):

| Metric                                        |                  Before (`4f853d2593`) |                                     After |                 Delta |
| --------------------------------------------- | -------------------------------------: | ----------------------------------------: | --------------------: |
| `eve` packed tarball                          |                8.45 MB (`8,451,663 B`) |                   6.31 MB (`6,312,437 B`) | **-2.14 MB (-25.3%)** |
| `eve` unpacked publish size                   |              27.79 MB (`27,788,581 B`) |                 20.50 MB (`20,497,882 B`) | **-7.29 MB (-26.2%)** |
| `eve` published file count                    |                                  3,640 |                                     3,517 |              **-123** |
| `dist/vendor/` footprint                      |    14.62 MB published / 21.20 MB local | 10.31 MB (138 files, 260 SBOM components) | **-4.31 MB (-29.5%)** |
| Optional peer edges                           |                                     18 |                                        17 |                **-1** |
| `weather-agent` unique function bytes         | 20.37 MB (`20,374,897 B`, 2 functions) |    18.65 MB (`18,649,683 B`, 2 functions) |  **-1.73 MB (-8.5%)** |
| `weather-agent` `__server.func` / `flow.func` |        `10,187,607 B` / `10,187,290 B` |             `9,325,000 B` / `9,324,683 B` |    **-862.6 kB each** |
| `eve dev` startup median (5 runs)             |                                 287 ms |                                    280 ms |     **-7 ms (-2.4%)** |
| `eve build` median (5 runs)                   |                                 849 ms |                                    834 ms |    **-15 ms (-1.8%)** |
| `eve start` startup median (5 runs)           |                                 343 ms |                                    323 ms |    **-20 ms (-5.8%)** |

Additional implemented outcomes:

- **Zero-Zod browser client:** All 6 browser entrypoints (`eve/client`, `eve/client/errors`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) have zero runtime and `.d.ts` references to Zod (enforced by both `check-bin-runtime-dependencies.mjs` and `prune-declarations.mjs`), and internal `#*.js` imports in `dist/src/` are rewritten to POSIX relative imports so `vue`/`svelte`/`solid` fold cleanly into Pass 1 without Nuxt `#shared` alias collisions or redundant per-framework bundles.
- **Zero vendored `.d.ts` & strict public types:** `pnpm test:public-types` passes 30/30 (`skipLibCheck: false`), including a clean consumer test with no `zod`, `@opentelemetry/api`, or `chat` installed.
- **Five governed pnpm patches:** `@ai-sdk/mcp@2.0.114`, `@modelcontextprotocol/server@2.4.0`, `@vercel/oidc@6.0.5`, `@workflow/core@5.13.1`, and `@workflow/world-local@5.7.2`, all registered in `pnpm-workspace.yaml` and `packages/eve/vendor.policy.mjs#patches` and enforced by `guard:invariants` Rule 30.
- **QuickJS WASI assets in `dist/vendor/quickjs-assets/`:** All 5 `quickjs-wasi@3.10.0` binaries are declared in `packages/eve/vendor.policy.mjs#assets`, recorded in `dist/vendor/sbom.cdx.json` and `dist/THIRD_PARTY_NOTICES.txt`, verified by SHA-256 against `@workflow/core`'s `quickjsAssetDigests`, and threaded through `createPrebuiltQuickJSBaseline` (verified with an isolated packed-`eve` scenario test with no `quickjs-wasi` or `@workflow/core` installed). Companion package extractions (`@eve/quickjs`, `@eve/channel-photon`) are deferred to follow-up PRs so this initial PR publishes no new npm packages.

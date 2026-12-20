---
issue: https://github.com/vercel/eve/issues/7292
status: proposed
last_updated: "2026-12-20"
---

# Big-bang retirement of vendored dependencies in eve

## The short version

`eve` currently vendors 55 third-party and internal packages into a shadow `node_modules` tree under `#compiled/*` (`packages/eve/scripts/vendor-compiled/`, 87 files / 3,926 LOC). That pipeline accounts for **16.51 MB (68.7%) of `eve`'s published `dist/`** (8.17 MB tarball) and actively defeats the goals it was created to serve:

- It **breaks deduplication** inside `eve` and inside users' deployed apps (5–6 copies of Zod and 1.2 MB of `undici` in a minimal weather-agent Nitro build; 368 KB raw / 89 KB compressed duplicate Zod in Next.js client bundles per #7292).
- It **breaks process-global singletons** (`@opentelemetry/api`) and **type identity** (`zod`), forcing ~278 LOC of manual `node_modules` directory-walking hacks across runtime and Nitro plugins.
- It **hides optional, CLI-only, and dead dependencies** inside 100% of `eve` installs (`shadcn-registry` at 3.79 MB, `@photon-ai/chat-adapter-imessage` at 2.22 MB, two QuickJS WASM runtimes totaling ~2.4 MB, 1.83 MB of unpruned zombie scoped directories, and 3 unused packages).
- It **turns the bundler into a shadow patch manager** with 11 fragile string-replace plugins against compiled upstream `dist/` files, and generates 495 `.d.ts` files only to delete 96% of them at pack time.
- It **blinds security tooling** (`npm audit`, Dependabot, user `pnpm overrides`) and strips license headers from 50+ bundled transitive packages.

This document specifies a **big-bang architectural replacement**: delete `scripts/vendor-compiled/`, `#compiled/*`, `eve/internal/compiled/*`, `package-imports-hook.ts`, and `prune-declarations.mjs` in one coordinated cutover, and replace blanket vendoring with explicit dependency boundaries (`peerDependencies`, optional `peerDependencies`, normal `dependencies`, thin in-tree replacements, and standard single-pass Rolldown bundling only for private workspace code and the standalone CLI binary).

```text
                        CURRENT (one monolith + shadow node_modules)
  ┌────────────────────────────────────────────────────────────────────────────┐
  │ eve (24 MB dist / 8.17 MB tgz)                                             │
  │  ├─ 5.9 MB eve JS                                                          │
  │  └─ 16.5 MB dist/src/compiled/* (55 modules, 11 patches, 6 zombies,        │
  │       3x undici, 4x @vercel/oidc, 5-6x zod, 2x QuickJS WASM, 3.8 MB babel) │
  └────────────────────────────────────────────────────────────────────────────┘
                                        │
                                  big-bang cutover
                                        ▼
                       PROPOSED (explicit execution boundaries)
  ┌──────────────────────────┐  ┌─────────────────────────────┐  ┌──────────────────────────┐
  │ Browser & client entries │  │ Core runtime & workflow     │  │ CLI & build toolchain    │
  │ eve/client, react, vue,  │  │ eve, eve/server, workflow   │  │ bin/eve.js -> dist/cli   │
  │ svelte, solid            │  │                             │  │                          │
  │ • Zero Zod               │  │ • peerDeps: ai, zod,        │  │ • Normal deps: nitro,    │
  │ • Zero new Function (CSP)│  │   @opentelemetry/api        │  │   rolldown               │
  │ • Shared client modules  │  │ • deps: @workflow/*,        │  │ • In-tree registry HTTP  │
  │   (no 3x 173 KB copy)    │  │   @vercel/oidc, @vercel/    │  │   client (drops 3.8 MB   │
  └──────────────────────────┘  │   otel, @vercel/agent-runs, │  │   @shadcn/registry)      │
                                │   @ai-sdk/mcp, jose, etc.   │  │ • Leaf CLI deps inlined  │
                                └──────────────┬──────────────┘  │   into single CLI entry  │
                                               │                 └──────────────────────────┘
                                               ▼
                                ┌─────────────────────────────┐
                                │ Optional capabilities       │
                                │ (optional peerDependencies, │
                                │  installed by `eve add`)    │
                                │ • Channels: slack, twilio,  │
                                │   photon, linq, chat, mcp   │
                                │ • Sandboxes: @vercel/sandbox│
                                │ • Storage/Queue: blob, queue│
                                │ • AI providers: openai,     │
                                │   anthropic, google         │
                                │ • VMs: quickjs-wasi, run    │
                                └─────────────────────────────┘
```

## Measured baseline (why the current system fails)

Every measurement below is taken directly from the repository checkout (`packages/eve`, `apps/fixtures/weather-agent/.output`, and #7292).

### Package & tarball footprint

- `packages/eve/.generated/compiled`: **763 files, 20.22 MB** (15.15 MB JS, 3.77 MB `.d.ts`, 1.29 MB `.wasm`/`.so`/licenses).
- `packages/eve/.package/dist`: **3,289 files, 24.04 MB** after declaration pruning; `src/compiled/` is **16.51 MB (68.7%)**, while `eve`'s own JS across 2,290 files is **5.92 MB**.
- `packages/eve/.package/eve.tgz`: **8.17 MB** compressed (~26 MB unpacked).
- Allowed runtime dependencies (`nitro` + `rolldown`): **11 packages, 649 files, 26.84 MB** (`@rolldown/binding-*` 21.3 MB, `nitro` 3.5 MB).

### Active bugs & dead weight

1. **Stale scoped directory leak (`pruneStaleCompiledEntries`).** `_shared.mjs` only retains top-level segments (`@ai-sdk`, `@vercel`, `@workflow`), never pruning removed scoped children. Because CI caches `.generated/compiled`, **6 dead directories totaling 1.83 MB** survive into `dist/src/compiled/` and `eve.tgz`: `@ai-sdk/code-mode` (1,016 KB), `@vercel/sandbox-delete` (287 KB), `@vercel/sandbox-drives` (285 KB), `@vercel/sandbox-stable` (198 KB), `@workflow/core-body` (28 KB), and `@workflow/builders` (16 KB).
2. **Dead modules in `MODULES`.** `env-runner` (67 KB, plus custom `crossws`/`srvx` version-stamp logic; already a runtime dep of `nitro`), `immer` (21 KB; 1 unit test only), and `zod-validation-error` (11.5 KB; 0 references anywhere in the repo).

### Duplication inside `eve` and in user deployments

| Library        | Copies inside `.generated/compiled`                                                                                                                             | Observed impact in user builds                                                                                                                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `zod`          | **5–6** (`#compiled/zod` 437 KB, `shadcn-registry` private copy, pre-bundled inside both `_chunks/node/token-util-*.js`, `dist-B85WrDvp.js`, `@vercel/sandbox`) | `weather-agent/.output` ships both `_libs/ai+zod.mjs` (840 KB) and `_chunks/zod.mjs` (437 KB, v3+v4), plus 3 `token-util-*.mjs` chunks (377 KB). Next.js client apps load 368 KB raw / 89 KB compressed duplicate Zod (#7292). |
| `undici`       | **3** (`@vercel/sandbox` v8.12.4, `_chunks/node/undici-*.js` v7.30.5 at 514 KB, `shadcn-registry` v7.30.5) + 1 shimmed out (`@vercel/blob` v6.28.1)             | `weather-agent/.output/server/_libs/undici.mjs` is **1,199 KB** despite `engines.node >= 24`.                                                                                                                                  |
| `@vercel/oidc` | **4 versions** (`6.0.5`, `4.0.0`, `3.8.10`, plus `@vercel/connect`'s copy)                                                                                      | Two `token-util-*.js` chunks in `_chunks/node/` (128 KB + 109 KB); three `token-util-*.mjs` chunks in `weather-agent/.output` (377 KB).                                                                                        |
| `quickjs-wasi` | **2 versions** (`3.6.0` embedded in `run/index.js` at 982 KB; `3.10.0` in `@workflow/core/quickjs-assets/` at 1,048 KB + 223 KB runtime)                        | ~2.4 MB of WASM/`.so` shipped to every user regardless of whether QuickJS or code mode is enabled.                                                                                                                             |
| Other          | `semver` (3×), `jose` (3×), `ws` (5 files), `mime-db` (4×), `ajv` (2×), `ms` (5×), `devalue` (2×), `async-retry` (3×), `picocolors` (2×)                        | Redundant parse, disk, and bundle size across both package install and Nitro outputs.                                                                                                                                          |

### Systemic friction

- **Singleton hacks:** `@opentelemetry/api` requires 184 LOC of manual `node_modules` walking and `exports` parsing in `entries/@opentelemetry/api.mjs` plus ~94 LOC of duplicated resolution in `hosted-graph-plugin.ts`.
- **Declaration theatre:** `vendor-compiled` runs `tsc` inside workspace packages, copies/AST-parses/regex-rewrites 495 `.d.ts` files (3.77 MB), maintains 21 hand-written `.d.ts` files and ~10 stub generators, and enforces Rule 30 forbidding `package.json` under `compiled/`. `prune-declarations.mjs` then runs `tsc` twice and deletes 475 of those 495 files (96%), leaving 20 `.d.ts` files—including `chat/index.d.ts` (`export * from "chat"`) and `zod/index.d.ts` (`export * from "zod"`), which still require those packages in `node_modules` for consumer typechecking.
- **Unminified framework duplication:** `build-rolldown.mjs` re-bundles `eve/vue`, `eve/svelte`, and `eve/solid` separately with `minify: false`, inlining `eve`'s client code 3 times (~173 KB each = 520 KB).
- **Perverse CI ratchet:** `scripts/nitro-bundle-report-budget.mjs` rejects any new runtime dependency with _"prefer a vendored devDependency when possible"_, rewarding hidden tarball bloat over transparent package-manager graphs.

## Why big bang instead of incremental migration

An incremental migration leaves the worst parts of both worlds alive for months:

- While even one module remains under `#compiled/*`, `eve` must keep `scripts/vendor-compiled/`, `package.json` `imports` (`#compiled/*`), `eve/internal/compiled/*`, `package-imports-hook.ts`, `build-rolldown.mjs` rewrite plugins, `prune-declarations.mjs`, Rule 30, and CI `.generated/compiled` caching.
- Partial peer migration creates asymmetric upgrade pain (e.g., users hit breaking peer requirements across multiple minor releases instead of one clean contract change).
- A single cutover allows `eve` to land the upstream Vercel package fixes first, verify the full end-to-end metrics (install footprint, Nitro output, client bundle, CLI startup) on one branch, and ship one clear major/breaking contract reset with zero hybrid-mode dead code.

## Target architecture & boundaries

### 1. Four-tier dependency policy

Every external dependency in `eve` belongs to exactly one of four tiers. No other mechanism (no `#compiled/*`, no `vendor-compiled/`) is permitted.

| Tier                                               | Package manifest field                                                   | Scope & rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Shared contracts & singletons**               | `peerDependencies` (required)                                            | Packages whose runtime object identity, global singleton registry, or type graph crosses the boundary between `eve` and user code (`ai`, `zod`, `@opentelemetry/api` optional peer). Guarantees **one copy** in every app.                                                                                                                                                                                                                                                                                          |
| **2. Optional capabilities**                       | `peerDependencies` + `peerDependenciesMeta.*.optional: true`             | Integrations, channels, platform adapters, sandboxes, AI providers, and optional VMs that only a subset of agents use. Installed automatically by `eve add` / `eve init` when selected, or by user `package.json` with an actionable error if imported when absent.                                                                                                                                                                                                                                                 |
| **3. Core server/build runtime**                   | `dependencies`                                                           | Always-needed runtime, workflow, and build packages (`nitro`, `rolldown`, `@workflow/core`, `@workflow/errors`, `@workflow/world*`, `@vercel/oidc`, `@vercel/otel`, `@vercel/agent-runs`, `@ai-sdk/mcp`, `jose`, `croner`, `js-yaml`, `@cfworker/json-schema`, `@standard-schema/spec`). Deduplicated by the package manager, audited by `npm audit`, patchable via user `overrides`, and tree-shaken by Nitro/Rolldown during `eve build`.                                                                         |
| **4. Private code & standalone CLI leaf bundling** | In-tree / workspace `devDependencies` compiled via Rolldown `noExternal` | Strictly limited to: (a) private unpublished workspace packages (`@eve/catalog`, built-in extensions), and (b) leaf CLI-only dependencies (`commander`, `@clack/core`, `marked`, `semver`, `jsonc-parser`, `chokidar`, `picocolors`, `just-secrets`, `@vercel/detect-agent`) bundled directly into the single standalone CLI entrypoint (`dist/cli/run.js`) during `eve`'s normal single-pass Rolldown build. No `.d.ts`, no `#compiled/*`, no shared-chunk plumbing, because nothing imports the CLI as a library. |

### 2. Zero-Zod, strict-CSP browser client boundary

`eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, and `eve/solid` must carry **zero Zod runtime dependency** and **zero `new Function` / `eval` calls**:

- Replace runtime Zod schemas reachable from browser entrypoints (`src/client/agent-info-schema.ts`, `src/client/health-schema.ts`, `src/client/extension-mount.ts`, and browser-reachable validators under `src/protocol/`) with plain TypeScript structural validators (~zero dependencies, full type preservation).
- Remove the separate unminified Rolldown loop for `vue`, `svelte`, and `solid` in `build-rolldown.mjs`; emit them through the same module-preserving build as `eve/react` so all framework bindings share `dist/src/client/*`.
- Result: resolves #7292 (eliminates **368 KB raw / 89 KB compressed** from Next.js/Vite first-load client bundles) and satisfies `client/csp.test.ts` (#5365) without patching Zod or mutating `z.config({ jitless: true })`.

### 3. Replacing oversized CLI/setup misfits in-tree

Two dependencies account for massive bloat relative to the surface `eve` uses:

- **`@shadcn/registry` (3.79 MB vendored):** `eve` uses 3 functions (`searchRegistries`, `getRegistryItems`, `addRegistryItems`) while bundling `@babel/core`, `@babel/parser`, `@babel/preset-typescript`, `postcss`, `recast`, `undici`, and a private Zod. Replace with a native HTTP/JSON registry client (`fetch` + `jsonc-parser` + `eve`'s existing scaffold/file transaction layer) for `eve registry search|view` and `eve add` for eve registry items. If full shadcn UI component AST-transform installation is still required for web templates, invoke it via an optional peer / on-demand `shadcn` CLI subprocess rather than embedding Babel + PostCSS in `eve`.
- **`@vercel/sdk` (45.4 MB / 5,878 files raw; 60.9 KB vendored):** `eve` imports only 2 JSON-codec helpers (`updateProjectTrustedSourcesFromJSON`, `trustedSourcesToJSON`) in `src/setup/remote-auth/vercel-trusted-sources.ts`. Replace with a ~30-line local schema and serializer.

### 4. Optional capability loading contract

Moving optional channels, sandboxes, AI providers, and QuickJS VMs to optional `peerDependencies` must preserve `eve`'s agent-ready DX:

- **Static subpath imports** (e.g., `import { slackChannel } from "eve/channels/slack"`): keep the exact same public subpath exports. The underlying adapter module imports its peer (`@chat-adapter/slack`, `chat`, etc.) cleanly; when the peer is missing at `eve dev`, `eve build`, or runtime, `eve` catches `ERR_MODULE_NOT_FOUND` (and checks declared optional peers during `eve build` / `eve dev` compilation) and emits a single actionable error naming the exact package(s) and install command (e.g., `pnpm add @chat-adapter/slack chat`).
- **Scaffolding integration:** `eve add <integration>` and `eve init` already write dependencies via `src/setup/scaffold/update/dependencies.ts`; every channel, sandbox, storage backend, and VM template declares its required optional peer packages there so scaffolded projects install them automatically.
- **Built-in provider tools (`builtin-provider-tools.ts`):** Stop importing `@ai-sdk/openai`, `@ai-sdk/anthropic`, and `@ai-sdk/google` just to construct static web-search provider-tool descriptors. Emit the provider-defined tool spec directly (or load the optional peer only when the provider helper is invoked), keeping **711 KB** of unused AI SDK provider code out of Nitro deployments like `weather-agent`.
- **Workflow & QuickJS VMs:** Keep `@workflow/core`'s QuickJS WASM assets (`quickjs-wasi`) and `run` as optional peers resolved only when `workflow.vm: "quickjs"` or `codeMode: true` is configured, removing ~2.4 MB from default installs and keeping workflow-only packages out of HTTP server functions (#6153).

### 5. Complete disposition of all 55 vendored modules

| Current `#compiled/*` module       | Source package                     | Big-bang disposition                                                              | Rationale                                                                                                                                                          |
| ---------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `env-runner`                       | `env-runner`                       | **Delete**                                                                        | 0 imports in `src/`/`bin/`; already a dep of `nitro`.                                                                                                              |
| `immer`                            | `immer`                            | **Delete**                                                                        | 0 prod imports (keep in `devDependencies` for 1 test, or remove test use).                                                                                         |
| `zod-validation-error`             | `zod-validation-error`             | **Delete**                                                                        | 0 references anywhere in the repo.                                                                                                                                 |
| `eventsource-parser/stream`        | `eventsource-parser`               | **Delete**                                                                        | `typeOnly` shim for `@ai-sdk/provider-utils`; resolved normally by `tsc`.                                                                                          |
| `json-schema`                      | `@types/json-schema`               | **Delete**                                                                        | `typeOnly` shim for `@ai-sdk/provider`; resolved normally by `tsc`.                                                                                                |
| `@ai-sdk/provider-utils`           | `@ai-sdk/provider-utils`           | **Delete**                                                                        | `typeOnly` shim for `@ai-sdk/*`; resolved normally by `tsc`.                                                                                                       |
| `@workflow/serde`                  | `@workflow/serde`                  | **Delete**                                                                        | `typeOnly` shim for `@workflow/*`; resolved normally by `tsc`.                                                                                                     |
| `shadcn-registry`                  | `@shadcn/registry`                 | **Replace in-tree**                                                               | 3.79 MB (Babel/PostCSS/private Zod); replace with native fetch+JSON client (and optional `shadcn` subprocess for web UI items).                                    |
| `@vercel/sdk`                      | `@vercel/sdk`                      | **Replace in-tree**                                                               | 45.4 MB raw for 2 JSON helpers in `vercel-trusted-sources.ts`.                                                                                                     |
| `zod`                              | `zod`                              | **Required `peerDependency`** (`^4.0.0`)                                          | Already installed by `eve init`; fixes dual-Zod in Nitro and #7292 (with zero-Zod browser client).                                                                 |
| `@opentelemetry/api`               | `@opentelemetry/api`               | **Optional `peerDependency`** (`^1.9.0`) + direct fallback dep via `@vercel/otel` | Restores true single-module Node singleton; deletes 278 LOC of `node_modules` walking hacks.                                                                       |
| `@vercel/connect`                  | `@vercel/connect`                  | **Optional `peerDependency`** (`^2.9.2`)                                          | Already installed by `eve init`; eliminates duplicate `@vercel/oidc` (`token-util`) copy.                                                                          |
| `chat`                             | `chat`                             | **Optional `peerDependency`** (`^4.47.0`)                                         | Already listed as optional peer; only needed by Chat SDK channels.                                                                                                 |
| `@chat-adapter/slack`              | `@chat-adapter/slack`              | **Optional `peerDependency`**                                                     | Optional Slack channel (445 KB).                                                                                                                                   |
| `@chat-adapter/state-memory`       | `@chat-adapter/state-memory`       | **Optional `peerDependency`**                                                     | Only used by Chat SDK channels (`linq`, `photon`, conformance tests).                                                                                              |
| `@chat-adapter/twilio`             | `@chat-adapter/twilio`             | **Optional `peerDependency`**                                                     | Optional Twilio channel.                                                                                                                                           |
| `@photon-ai/chat-adapter-imessage` | `@photon-ai/chat-adapter-imessage` | **Optional `peerDependency`**                                                     | Optional Photon iMessage channel (**2.22 MB**).                                                                                                                    |
| `@linqapp/chat-sdk-adapter`        | `@linqapp/chat-sdk-adapter`        | **Optional `peerDependency`**                                                     | Optional Linq channel (already peers on `@linqapp/sdk`).                                                                                                           |
| `@modelcontextprotocol/server`     | `@modelcontextprotocol/server`     | **Optional `peerDependency`**                                                     | Only used by `eve/channels/mcp` (355 KB + `ajv`).                                                                                                                  |
| `@agentclientprotocol/sdk`         | `@agentclientprotocol/sdk`         | **Optional `peerDependency`**                                                     | Only used by `eve acp` adapter.                                                                                                                                    |
| `@vercel/sandbox`                  | `@vercel/sandbox`                  | **Optional `peerDependency`**                                                     | Only used by `eve/sandbox/vercel` (864 KB + `undici@8`).                                                                                                           |
| `@vercel/blob`                     | `@vercel/blob`                     | **Optional `peerDependency`**                                                     | Only used by `eve/memory/file/vercel`.                                                                                                                             |
| `@vercel/queue`                    | `@vercel/queue`                    | **Optional `peerDependency`**                                                     | Only used by schedule collection queue consumer & local dev queue.                                                                                                 |
| `@vercel/schedules`                | `@vercel/schedules`                | **Optional `peerDependency`**                                                     | Only used by `eve/schedules/vercel`.                                                                                                                               |
| `@ai-sdk/anthropic`                | `@ai-sdk/anthropic`                | **Optional `peerDependency`**                                                     | Only used by `eve/models/anthropic` (not Gateway string models).                                                                                                   |
| `@ai-sdk/openai`                   | `@ai-sdk/openai`                   | **Optional `peerDependency`**                                                     | Only used by `eve/models/openai` (not Gateway string models).                                                                                                      |
| `@ai-sdk/google`                   | `@ai-sdk/google`                   | **Optional `peerDependency`** (or remove via static provider-tool spec)           | Used only for 1 call: `google.tools.googleSearch({})`.                                                                                                             |
| `run`                              | `run`                              | **Optional `peerDependency`**                                                     | 982 KB embedded QuickJS 3.6; only needed when `codeMode` / dynamic workflow programs run.                                                                          |
| `@workflow/core`                   | `@workflow/core`                   | **`dependencies`** (`quickjs-wasi` as optional peer)                              | Core workflow host runtime; Nitro tree-shakes per route.                                                                                                           |
| `@workflow/errors`                 | `@workflow/errors`                 | **`dependencies`**                                                                | Core workflow error types & serialization.                                                                                                                         |
| `@workflow/world`                  | `@workflow/world`                  | **`dependencies`**                                                                | Core workflow world interface & hook schemas.                                                                                                                      |
| `@workflow/world-local`            | `@workflow/world-local`            | **`dependencies`**                                                                | Default local dev/self-hosted workflow world.                                                                                                                      |
| `@workflow/world-vercel`           | `@workflow/world-vercel`           | **`dependencies`**                                                                | Vercel production workflow world.                                                                                                                                  |
| `@vercel/oidc`                     | `@vercel/oidc`                     | **`dependencies`**                                                                | Deduplicates 4 copies of `@vercel/oidc` across `eve`, `@workflow/world-vercel`, `@vercel/sandbox`, `@vercel/connect`.                                              |
| `@vercel/otel`                     | `@vercel/otel`                     | **`dependencies`**                                                                | Core OTel registration pipeline.                                                                                                                                   |
| `@vercel/agent-runs`               | `@vercel/agent-runs`               | **`dependencies`**                                                                | Already a published package in this monorepo (`packages/tracing`).                                                                                                 |
| `@ai-sdk/mcp`                      | `@ai-sdk/mcp`                      | **`dependencies`**                                                                | Core MCP client connections.                                                                                                                                       |
| `@ai-sdk/otel`                     | `@ai-sdk/otel`                     | **`dependencies`**                                                                | Core AI SDK telemetry bridge.                                                                                                                                      |
| `@ai-sdk/provider`                 | `@ai-sdk/provider`                 | **`dependencies`**                                                                | Core AI SDK provider interfaces (already transitive via `ai`).                                                                                                     |
| `@opentelemetry/otlp-transformer`  | `@opentelemetry/otlp-transformer`  | **`dependencies`**                                                                | Local & Vercel runtime OTLP span export.                                                                                                                           |
| `@cfworker/json-schema`            | `@cfworker/json-schema`            | **`dependencies`**                                                                | Runtime JSON Schema validation (22 KB, zero deps).                                                                                                                 |
| `@standard-schema/spec`            | `@standard-schema/spec`            | **`dependencies`**                                                                | Standard Schema types (6 KB, zero deps).                                                                                                                           |
| `croner`                           | `croner`                           | **`dependencies`**                                                                | Timezone schedule runtime (30 KB, zero deps).                                                                                                                      |
| `jose`                             | `jose`                             | **`dependencies`**                                                                | JWT/JWKS channel auth (58 KB, zero deps).                                                                                                                          |
| `js-yaml`                          | `js-yaml`                          | **`dependencies`**                                                                | Frontmatter parser (44 KB, zero deps).                                                                                                                             |
| `@eve/catalog`                     | `@eve/catalog`                     | **Private workspace compile** (`noExternal`)                                      | Private internal catalog; bundled into `eve/dist` by `build-rolldown.mjs` alongside built-in extensions.                                                           |
| `commander`                        | `commander`                        | **CLI single-entry bundle**                                                       | Leaf CLI parser; inlined into `dist/cli/run.js`.                                                                                                                   |
| `@clack/core`                      | `@clack/core`                      | **CLI single-entry bundle**                                                       | Leaf CLI prompt primitives; inlined into `dist/cli/run.js`.                                                                                                        |
| `chokidar`                         | `chokidar`                         | **CLI single-entry bundle**                                                       | Local dev file watcher; inlined into `dist/cli/run.js`.                                                                                                            |
| `jsonc-parser`                     | `jsonc-parser`                     | **CLI single-entry bundle**                                                       | CLI/config JSONC parsing; inlined into `dist/cli/run.js`.                                                                                                          |
| `just-secrets`                     | `just-secrets`                     | **CLI single-entry bundle** (or `dependencies`)                                   | Local CLI `/login` credential store (7.6 KB + `windows.ps1`).                                                                                                      |
| `marked`                           | `marked`                           | **CLI single-entry bundle**                                                       | Dev TUI markdown renderer; inlined into `dist/cli/run.js`.                                                                                                         |
| `picocolors`                       | `picocolors`                       | **CLI single-entry bundle**                                                       | CLI ANSI colors (2 KB); inlined into `dist/cli/run.js`.                                                                                                            |
| `semver`                           | `semver`                           | **CLI single-entry bundle**                                                       | CLI engine/registry version check (26 KB); inlined into `dist/cli/run.js` + `bin/eve.js` uses minimal numeric Node-major check without loading `#compiled/semver`. |
| `@vercel/detect-agent`             | `@vercel/detect-agent`             | **CLI single-entry bundle**                                                       | CLI agent environment detection (2.3 KB); inlined into `dist/cli/run.js`.                                                                                          |

### 6. Disposition of all 11 build-time vendor plugins (upstream prerequisites)

No bundler string-replace patches are allowed after cutover. Every existing patch has a clean exit:

| Existing vendor plugin                                                                                  | Target package                           | Resolution                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `eve-zod-no-eval`                                                                                       | `zod`                                    | **Eliminated.** Zero-Zod browser client means `eve` never runs Zod under browser CSP.                                                                                                                              |
| `eve:preserve-opentelemetry-api-singleton`                                                              | `@opentelemetry/api`                     | **Eliminated.** Standard npm resolution preserves Node's native module singleton.                                                                                                                                  |
| `eve-json5-shim`                                                                                        | `@shadcn/registry`                       | **Eliminated.** `@shadcn/registry` removed.                                                                                                                                                                        |
| `eve-optional-native-stub` (`bufferutil`, `utf-8-validate`, `fsevents`)                                 | `@chat-adapter/slack`, `@vercel/sandbox` | **Eliminated.** Both move to optional peers; Nitro/Node already handle optional CJS `require()` fallbacks natively.                                                                                                |
| `eve:vercel-blob-undici-shim`                                                                           | `@vercel/blob`                           | **Upstream / Node 24+.** `@vercel/blob` is a Vercel package; drop `undici` dependency in favor of native `globalThis.fetch` (also removes `undici` from `@vercel/sandbox` and `@workflow/world-*` where feasible). |
| `eve-lazy-vercel-oidc-index`                                                                            | `@vercel/oidc`                           | **Upstream fix.** Make CLI token refresh lazy inside `@vercel/oidc` itself (and stop pre-bundling Zod inside `dist/token-util.js`).                                                                                |
| `eve-ai-sdk-mcp-*` (3 patches: protocol version fallback, single inbound SSE stream, 5s DELETE timeout) | `@ai-sdk/mcp`                            | **Upstream fix.** Land all 3 bugfixes in `@ai-sdk/mcp` before cutover.                                                                                                                                             |
| `eve:stub-core-world-factories` & `eve:patch-core-quickjs-assets-loader`                                | `@workflow/core`                         | **Upstream fix.** Accept explicit world wiring without dynamic world-factory imports, and load `quickjs-wasi` assets directly from installed `quickjs-wasi` (removing the 7-path vendored asset search).           |
| `eve-workflow-world-local-version`                                                                      | `@workflow/world-local`                  | **Eliminated.** When `@workflow/world-local` is a real npm package, it reads its own `package.json` version natively instead of hitting `'bundled'`.                                                               |
| `eve-mcp-fail-fast-validation`                                                                          | `@modelcontextprotocol/server`           | **Upstream / config.** Pass a fail-fast validator (`allErrors: false`) via `@modelcontextprotocol/server` options or upstream PR—never regex-patch hashed `dist/ajvProvider-*.mjs` filenames.                      |

## Externally observable semantics & breaking-change contract

Because this cutover changes dependency expectations for projects that rely on previously vendored optional integrations, it ships as a **major (`2.0`) release** (or behind one documented breaking release note) with explicit compatibility rules:

1. **Removed internal surfaces:**
   - Remove `eve/internal/compiled/*` from `package.json` `exports`.
   - Remove `#compiled/*` from `package.json` `imports`.
   - Remove `src/internal/package-imports-hook.ts` and `src/internal/package-imports.ts` (standard Node subpath/relative resolution applies directly).
2. **Required peer contract:**
   - `zod: "^4.0.0"` is added to `peerDependencies` alongside `ai`. (`eve init` already scaffolds both `ai` and `zod`.)
3. **Optional peer contract:**
   - Importing a subpath for an optional channel, sandbox, AI provider, storage backend, or VM without its peer installed fails fast with a structured `EveMissingDependencyError` naming the feature, missing package(s), and exact install command.
   - `eve init` and `eve add` install the corresponding optional peers automatically.
   - Templates under `apps/templates/` declare every optional peer they use and regenerate `pnpm-lock.yaml` in the same cutover.
4. **Build & workflow compatibility:**
   - `eve build` continues to pass `rolldown` to Nitro via `deps.paths` (`deps: { install: false }`) so Nitro never resolves or installs packages at build time.
   - `WorkflowBundleBuilder` resolves `@workflow/*` and external packages directly from `node_modules` using `platform: "neutral"` for the workflow VM bundle, preserving full isolation from Node builtins.
5. **Security & license hygiene:**
   - Every runtime third-party dependency appears in the consumer's lockfile and SBOM, is scannable by `npm audit`, and can be overridden via package-manager `overrides`/`resolutions`.
   - `NOTICE` retains attribution only for genuinely embedded/adapted code (e.g., `pi` edit tool), and no upstream package has its license stripped by minification.

## Invariants & CI guardrails

The cutover replaces the old vendoring guardrails with mechanical checks aligned to real user outcomes:

1. **Ban vendored shadow trees (`scripts/guard-invariants.mjs`):**
   - Replace Rule 30 (no `package.json` inside `compiled/`) with a hard rule forbidding `#compiled/*` imports, `scripts/vendor-compiled/`, and any committed or generated third-party bundles under `packages/eve/dist/src/compiled/`.
   - Remove `packages/eve/.generated/compiled` from `.github/workflows/*.yml` caches and from `guard-invariants.mjs` Rule 93.
2. **Zero duplicate core singletons in build outputs:**
   - Extend `scripts/nitro-bundle-report.mjs` to inspect `.output/` chunks and **fail CI** if more than one copy of `zod`, `@opentelemetry/api`, `@vercel/oidc`, or `undici` appears in a production build.
3. **Zero Zod and zero `new Function` in browser entries:**
   - Keep `client/csp.test.ts` and add a build assertion that `eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, and `eve/solid` closures import neither `zod` nor `node:*`.
4. **Honest end-to-end size budgets (`scripts/nitro-bundle-report-budget.mjs`):**
   - Remove the `runtime-dependency` failure that demanded vendoring every new dependency into `devDependencies`.
   - Enforce four end-to-end budgets instead:
     1. **Cold `eve init` install footprint** (total `node_modules` bytes including `eve` + transitives, and cold install median latency).
     2. **Production serverless payload** (Nitro `.output/` unique function bytes).
     3. **Browser client bundle size** (minified + gzipped bytes for `eve/client` and framework bindings).
     4. **CLI cold startup time** (`eve --help` and `eve dev` time-to-ready).
5. **Preserve `@eve/core` sealing (`pnpm guard:eve-core`):**
   - `@eve/core` remains sealed with zero `node:*`, zero vendored dependencies, and `<= 35 KB` minified kernel budget.

## Big-bang cutover prerequisites

Before the cutover branch merges, these external prerequisites must land so no build-time monkey-patches need to be carried forward:

1. **Upstream Vercel package fixes published:**
   - `@ai-sdk/mcp`: protocol-version discovery fallback, single inbound SSE stream guard, and bounded 5s `DELETE` session termination.
   - `@vercel/oidc`: lazy CLI token-refresh loading and externalized (non-inlined) Zod.
   - `@workflow/core`: decoupled world selection (no eager `@workflow/world-*` factory imports) and direct `quickjs-wasi` asset resolution.
   - `@vercel/blob` / `@vercel/sandbox` / `@workflow/world-*`: drop `undici` where Node ≥ 24 `globalThis.fetch` suffices (or align on one deduplicated version).
   - `@modelcontextprotocol/server`: configurable fail-fast validation (`allErrors: false`) without patching compiled output.
2. **Baseline comparison snapshot:**
   - Capture before/after measurements from `scripts/package-publish-report.mjs`, `scripts/init-install-report.mjs`, `scripts/nitro-bundle-report.mjs`, `packages/eve/scripts/benchmark-package.mjs`, and `packages/eve/scripts/benchmark-startup.mjs` to lock in the new CI budgets at cutover time.

#!/usr/bin/env node
/**
 * Mechanical enforcement of framework code invariants.
 *
 * Several framework invariants can be checked mechanically. Each one gets a
 * dedicated guard here. Every guard prints an error message that explains
 * *why* the invariant exists and how to fix the violation, so contributors
 * can self-correct without needing a reviewer to re-explain the rule.
 *
 * The numeric rule IDs below are stable identifiers for these lints, tied to
 * the underlying invariant.
 *
 *   rule 9  — No symlinks anywhere in the repo. (Rationale: symlinks are
 *             too unpredictable for a framework to rely on; replace with a
 *             real file or a small loader.)
 *   rule 13 — No spread-ternary object composition
 *             (`...(c ? {} : { k: v })`). (Rationale: hard to read, easy
 *             to mistype; declare the object then assign optional keys.)
 *   rule 19 — No direct `node:async_hooks` value imports, `nodeBuiltin("node:async_hooks")`,
 *             or `new AsyncLocalStorage()` outside the allowlisted files. All ambient
 *             runtime state flows through `#context/container.js`.
 *   rule 21 — No authored `name:` (or `id:`) field on
 *             `defineMcpClientConnection`, `defineTool`, `defineSkill`,
 *             `defineSandbox`, `defineSchedule`, `defineAgent`, or
 *             `defineEval` calls inside authored
 *             agent trees (`apps/<name>/agent/**`,
 *             `apps/<category>/<name>/agent/**`,
 *             `apps/<name>/evals/**`,
 *             `apps/<category>/<name>/evals/**`, or a top-level `agent/**` /
 *             `evals/**` directory). Identity is derived from the file
 *             path (or, for the root agent, from the package name); an
 *             authored field creates a redundant source of truth that
 *             can drift. Evals also reject `id:` because eval
 *             identity comes from the path under `evals/`.
 *   rule 23 — No new `as unknown as T` double casts (ratcheted via
 *             baseline). Double casts hide real type errors.
 *   rule 25 — No new direct calls to `installBundledCompiledArtifacts`,
 *             `resetBundledCompiledArtifacts`, or
 *             `clearProcessDefaultRuntimeSession` from test bodies.
 *             Tests must scope runtime state through
 *             `createTestRuntime().run(fn)` / `withRuntimeSession(...)`.
 *   rule 26 — No `loadContext() as ContextContainer` casts. Thread a
 *             `ContextContainer` parameter through instead.
 *   rule 27 — No `state:` field on hook lifecycle result types in
 *             `packages/eve/src/definitions/authoring/hook.ts`. Hook
 *             return shapes must carry only what the harness consumes;
 *             durable state belongs on `ctx.eve`.
 *   rule 28 — Imports under `packages/eve/src/setup/scaffold/**` stay within
 *             their layer: node:* builtins, relative siblings, and eve's
 *             vendored integration catalog. The scaffold stays free of
 *             framework runtime, compiler, terminal UI, and provider SDK
 *             dependencies.
 *   rule 29 — Changeset package keys must match workspace package names and
 *             summaries must start with one complete sentence.
 *             Release metadata is consumed before `pnpm release`, so bad
 *             changeset package names must fail in PR CI rather than in the
 *             post-merge release workflow.
 *   rule 30 — No shadow vendor tree (`#compiled/*`, `scripts/vendor-compiled/`,
 *             `.generated/compiled/`), no `package.json` under `dist/vendor/`,
 *             no `node_modules` path segment under `dist/`, and every entry in
 *             `pnpm-workspace.yaml#patchedDependencies` and
 *             `packages/eve/vendor.policy.mjs#replace` must carry an upstream
 *             issue URL, sunset condition, and target only vendored packages.
 *   rule 31 — Active source and docs must not reference the removed
 *             `create-eve` package or `eve setup` command. Use `eve init`
 *             for project creation and the dedicated current commands
 *             (`eve link`, `eve channels add`, `eve deploy`) afterward.
 *             Changelogs and changesets are historical records and excluded.
 *   rule 32 — Every Markdown file under `research/` must have valid YAML
 *             frontmatter with non-empty `issue` and `status` fields plus an
 *             ISO `last_updated` date. Research documents are implementation
 *             plans attached to tracked GitHub work, not an unowned parallel
 *             backlog.
 *   rule 33 — Workflow runtime imports and queue-namespace environment writes
 *             must go through the `src/hosts/workflow/runtime/runtime.ts` facade and
 *             `queue-namespace.ts`. The generated agent bootstrap installs the
 *             agent-scoped namespace before queue-producing APIs can run.
 *   rule 37 — Instrumentation ownership stays provider-neutral and outside the
 *             harness. The lifecycle contract must not import from `ai`, harness
 *             code may import only runtime facade types, and execution may use
 *             only runtime entrypoints and cancellation-state preservation.
 *   rule 38 — Workspace build scripts must not launch a nested
 *             `pnpm --filter eve build`. Turbo owns workspace dependency
 *             ordering; nested builds race on eve's clean-and-publish dist
 *             directory and let consumers observe a partial package.
 *   rule 43 — Reusable session plumbing stays independent of the subagent
 *             executor. The generic inbox and state cursor must not
 *             import subagent modules; session/turn composition roots may
 *             compose built-in executors directly.
 *   rule 44 — Sandbox providers are built on the public provider contract.
 *             Files under `src/sandbox/runtime/bindings/` and
 *             `src/sandbox/providers/` reach the contract only through
 *             `#public/sandbox/*` and never import core sandbox modules
 *             (session construction, ensure, prewarm, sandbox state, the
 *             shutdown registry, tool sessions, the runtime sandbox
 *             registry, or the shared provider and session internals).
 *             `sandbox/providers/default.ts` may import `#sandbox/state.js`
 *             for `DefaultSandbox`'s two internal state hooks. Engine
 *             helpers such as other binding modules,
 *             stream utilities, and the optional-package loader stay
 *             allowed. Every concrete built-in under `src/sandbox/providers/`
 *             is defined through `defineSandboxProvider()`.
 *   rule 45 — Provided tools under `packages/eve/src/tools/provided/**` and
 *             the body of every agent tool import only public eve entry
 *             points (the `#` specifiers of the package's `exports`), the
 *             vendored Workflow SDK that authored bodies import as
 *             `workflow`, and each other. eve is built on eve: a provided
 *             tool that needs a private hook means authors cannot build the
 *             same tool. Files that predate the rule are baselined and may
 *             only leave the baseline.
 *   rule 46 — Running work owns its record, and tasks their words. Only
 *             `execution/core/running-work.ts` names the session's one record of
 *             running work, and only its two owners read or write it:
 *             `execution/tasks/table*.ts` for tasks and
 *             `execution/core/workflow-tool-runs.ts` for the runs a turn waits on.
 *             `backcompat/checkpoints/checkpoint-migrations.ts` may also name it:
 *             its upgrades pin the shapes released builds wrote.
 *             The model-facing task markers appear only in
 *             `execution/tasks/render.ts`, which holds all of the tasks'
 *             model text.
 *   rule 47 — A caller hears from its session only at a turn's real end.
 *             Only `hosts/workflow/session/program.ts` sends the caller's reply,
 *             after the turn loop returns, and `hosts/workflow/session/finalization.ts`
 *             when the session ends. A held turn is still open, so nothing
 *             inside the turn loop or the harness may reply.
 *   rule 48 — Retired: remote agent protocol 1 and its directory were removed.
 *   rule 49 — Provided tool definitions carry a framework tool flag,
 *             so telemetry ownership survives renamed and namespaced tools.
 *   rule 50 — The human-in-the-loop lifecycle in `harness/hitl/` is
 *             reached only through its `index.ts`, its request vocabulary
 *             (`approval-prompt`, `budget-request`, `relays`, `sign-ins`) and
 *             read surface via index.ts or the Workflow-safe view.ts.
 *             Only commit.ts and checkpoint-migrations.ts import requests.ts
 *             for saving and legacy upgrades.
 *   rule 51 — Only the kernel (`harness/session-machine/`, `harness/hitl/`)
 *             builds session facts and reads the machine's private state. A
 *             file builds a fact when it imports a builder from
 *             `harness/{facts,call-facts,interaction-facts}.ts`, calls
 *             `fact("…")`, or writes a catalog fact type in value position.
 *             The baseline counts the places that still do, per file; it is
 *             computed from this rule's output and must match it exactly, so
 *             it only shrinks. Relay payloads use `relayEvent`; translators of
 *             earlier stream versions and code outside the session that names
 *             its own events after facts are exempt.
 *   rule 52 — The tracing library in `packages/tracing/src/` imports only
 *             itself and external packages. eve reaches it only through the
 *             vendored root, delegation, otel, and ai-sdk entrypoints under
 *             `#compiled/@vercel/agent-runs/`, never the workspace package itself.
 *   rule 53 — The session event contract (`protocol/session-events/`) and
 *             the shared fold (`protocol/session-projection/`) stand alone:
 *             they import only each other, plus the vendored Zod in the
 *             schema files, so a runtime refactor can't change the wire.
 *             Legacy snapshots stay at ingress so current execution consumes
 *             only normalized session state.
 *   rule 54 — Zod stays out of readers. The modules readers load (the
 *             contract's catalog, envelope, guards, and index; the fold;
 *             `eve/events`; the client) never import a schema module by
 *             value: schemas serve tests and development only.
 *
 *   rule 55 — Public named exports match checker-generated per-entry lists,
 *             and no entry exports a name `stripInternal` drops (`@internal`).
 *   rule 56 — Retired: dangling references to stripped declarations are caught
 *             by `packages/eve/test/scenarios/packed-public-types.scenario.test.ts`.
 *   rule 57 — No `rollup:before` hooks under `packages/eve/src`. eve's build
 *             plugins are one ordered list passed as `buildPlugins`;
 *             hooks that splice plugins into Nitro's bundler config reorder
 *             them behind the host's back.
 *   rule 58 — No writes to `nitro.options` (assignment, `.push(`, `.unshift(`)
 *             under `packages/eve/src` outside an explicit allowlist. eve's
 *             host is configured entirely by the config it passes to
 *             `createNitro`; options written afterward bypass the host spec.
 *   rule 59 — No `#nitro/` string literals under `packages/eve/src`. Every
 *             eve-owned Nitro id uses `#eve/`, and nothing pins Nitro's
 *             private virtual ids. Files that predate the rule are baselined
 *             and may only leave the baseline.
 *   rule 60 — Session history changes through `changeHistory`
 *             (`harness/session-machine/history.ts`) or a transition's `history`.
 *             Writing `{ ...session, history }` elsewhere, or `history: …` after a
 *             session spread with other properties between, skips the checks and the
 *             resets a rewrite needs. A spread under another name isn't caught.
 *   rule 61 — No file in the kernel (`harness/`) imports the Workflow runtime
 *             directly: no `#compiled/@workflow/*`, `#hosts/workflow/*`, `workflow`,
 *             or `@workflow/*` imports. The wrapper in `hosts/workflow/` reads
 *             Workflow metadata and passes what the kernel
 *             needs (its callback URL, attribute sink) in. The rule checks
 *             direct imports only: `harness/` still reaches Workflow code
 *             through `execution/` and `runtime/`.
 *   rule 62 — Only the gate mints a `Clearance`: `mintClearance` is called
 *             only in `harness/clearance.ts` and `harness/tools.ts`
 *             (`decideApproval`), and nothing casts `as Clearance`. The
 *             harness's `invokeTool` requires one before it runs a call. Two
 *             paths run `execute` without taking one: `execution/invoke-tool.ts`
 *             decides approval itself, and a catalog route's `runEntryCall` runs
 *             only inside `invokeTool`.
 *   rule 63 — `definitions/` reaches the kernel only through the modules it
 *             offers definitions: announcements, messages, the session's
 *             current view, provider tool history, the usage sink, the
 *             pending-approvals note, and the harness's types. A definition
 *             that needs more of the kernel asks for it here first.
 *   rule 64 — eve never resolves a package from Nitro's directory: no
 *             `nitro/package.json` lookups in `packages/eve/src` outside test
 *             helpers. eve declares what it builds with, such as `rolldown`,
 *             and hands it to Nitro through `deps.paths`.
 *   rule 65 — Entries that browser bundles import (`eve/client`, `eve/react`,
 *             `eve/vue`, `eve/svelte`, `eve/solid`, `eve/events`,
 *             `eve/internal/legacy-events`) never reach a Node builtin through
 *             their value imports. One import of a server module from a shared
 *             one breaks every client bundle that loads the entry.
 *   rule 66 — The host-neutral core doesn't import Workflow: the host-neutral
 *             session modules (`execution/session/{state-cursor,input-queue,
 *             checkpoint,step-state-delta}.ts`), the inbox
 *             (`execution/session-inbox/inbox.ts`), the host registry and tool
 *             stub port (`execution/{hosts,tool-stub-host}.ts`), and the in-process
 *             test host (`hosts/local/`) import none of
 *             rule 61's specifiers, nor `#hosts/workflow/runtime/workflow-runtime.js`, nor
 *             Workflow's side of a port (`#hosts/workflow/session/workflow-host.js`,
 *             `#hosts/workflow/session-inbox/workflow-transport.js`). Relative
 *             specifiers are resolved to their `#` alias first, and lazy
 *             `import()`s count, including ones split across lines. Workflow
 *             reaches these modules through their host ports and the host
 *             registry. Only direct imports are checked.
 *   rule 67 — Source under `packages/` carries comments only as JSDoc on
 *             declarations users can see: what a published package entry
 *             exports, plus the types those declarations refer to. Tool
 *             directives (`@ts-expect-error`, `oxlint-disable`,
 *             `/// <reference>`, `@__PURE__`) and license notices (`/*!`,
 *             `@license`, `SPDX-License-Identifier`) are allowed anywhere. Anything
 *             else drifts from the code it describes; an invariant belongs in
 *             code that throws when it breaks (a named assert, a type, or a
 *             guard rule). See `scripts/comment-policy.mjs`.
 *   rule 68 — Every export of a published package entry has JSDoc. Users
 *             read these docs in their editor and in the generated API
 *             reference.
 *   rule 69 — No workspace package resolves from the npm registry in
 *             `pnpm-lock.yaml`. A third-party peer dependency that falls back
 *             to a published workspace version passes on `main` (where that
 *             version exists on npm) but breaks release PRs when `pnpm update`
 *             tries to fetch the bumped, unpublished version from npm.
 *   rule 70 — `packages/eve/src/kernel/` imports are allowlist-only: resolved via
 *             AST and `aliasOfSpecifier`, every static import, export-from, and
 *             dynamic `import()` must stay inside `#kernel/*`, `#protocol/*`,
 *             or the explicit pure `#shared/` allowlist (`#shared/dev-checks.js`,
 *             `#shared/json.js`).
 *   rule 71 — `packages/eve/src/kernel/` stays synchronous: AST check bans
 *             `async` modifiers, `await` expressions, `Promise`, and
 *             `PromiseLike` references in all kernel production files.
 *   rule 72 — `server/` routes session operations through the active
 *             host runtime, not direct imports of Workflow session modules.
 *   rule 73 — `kernel/`, `harness/`, `definitions/`, and `embed/` cannot
 *             import quarantined `backcompat/` code or `eve/internal/legacy-events`.
 *   rule 74 — `protocol/` cannot import `channel/`, `internal/`, or `execution/`.
 *   rule 75 — `client/` cannot import `channel/`, `internal/`, `execution/`, or `cli/`.
 *   rule 76 — `shared/` cannot import `public/`, and its value imports stay
 *             within `shared/`, `protocol/`, `#compiled/`, and external packages.
 *   rule 77 — Only `cli/` and test support may import `cli/`.
 *   rule 78 — Keep `computer-use/`, `extensions/`, `evals/`, and `self-modification/`
 *             as leaves. Only their own domains, the exact internal git mount,
 *             `cli/` (evals), and `setup/` (self-modification) may import them.
 *   rule 79 — Production files outside `testing/` cannot import test support.
 *   rule 80 — Workflow directives and SDK imports stay in the Workflow host
 *             (or test support and v26 migrations). Other callers may use only
 *             exact, named Workflow entry points. Remove unused exceptions and
 *             import each deep target at most once per caller.
 *   rule 81 — Keep `channels/` as a leaf: only `channels/`, `public/channels/`,
 *             `public/experimental/channels/`, and test support may import built-in
 *             channel adapters.
 *   rule 82 — All `public/**` and UI framework entries only re-export from their
 *             owning domain, and internal production code outside the Rule 44/45
 *             public-contract domains does not import `#public/*`.
 *   rule 83 — `harness/` stays below the execution/host layers: its value imports
 *             cannot reach `execution/`, `internal/`, or `hosts/`.
 *   rule 84 — Peer host isolation: `hosts/workflow/` cannot import `hosts/local/`
 *             or `hosts/fenced/`, and `hosts/fenced/` cannot import
 *             `hosts/workflow/`, `hosts/local/`, or `embed/`.
 *   rule 85 — Every publishable package under `packages/` must be declared as a
 *             `"workspace:*"` `devDependency` of `apps/package-artifacts/package.json`
 *             so Vercel affected-project builds trigger `eve-pkg` deployments.
 *   rule 86 — `context/` core purity: value imports leaving `packages/eve/src/context/`
 *             stay within lower layers (`context/`, `shared/`, `protocol/`,
 *             `#compiled/`, and external packages).
 *   rule 87 — Extended leaf isolation: `acp/`, `source-change/`, `setup/`,
 *             `memory/`, and `framework/` are leaf domains reachable only from
 *             their declared callers and exact allowlisted integration edges.
 *   rule 88 — `discover -> compiler` DAG: production code in `discover/` cannot
 *             import `#compiler/`.
 *   rule 89 — `execution/core/` directional guard: value imports inside
 *             `execution/core/` cannot reach `hosts/workflow/`, `internal/`,
 *             `cli/`, `setup/`, `channels/`, `sandbox/`, or `execution/session/`.
 *   rule 90 — Shrink-only ratchets on `#internal/*` inbound file counts per
 *             domain, `cli/dev/tui/**` outbound `#setup/flows/*` / `#internal/*`
 *             imports (`rule90_tuiOutboundByFile`), and `cli/dev/tui/**` outbound
 *             non-flow `#setup/*` / `#cli/commands/*` / non-TUI `#cli/dev/*`
 *             imports (`rule90_tuiSetupCliOutboundByFile`).
 *   rule 92 — `client/` allowlist: production files under `packages/eve/src/client/`
 *             may only import `#client/`, `#protocol/`, `#shared/`, `#compiled/`,
 *             `#backcompat/`, and external packages.
 *   rule 93 — Packaging and CI integrity: every non-test `.ts` file under
 *             `packages/eve/src/public/**` is reachable from `package.json#exports`,
 *             `testing/` and `*.fixtures.ts` stay excluded from `tsconfig.build.json`
 *             and `build-rolldown.mjs`, and every sibling built-in extension package
 *             appears in `.github/workflows/{bundle-analysis,ci}.yml` without stale
 *             `src/extensions/computer-use/extension` paths.
 *   rule 94 — Shrink-only ratchet on ambient ALS context access (`loadContext()`,
 *             `contextStorage.getStore()`, `withContextScopeValue()`,
 *             `contextScopeValue()`, `activeAlsContext()`, `readActiveContextKey()`,
 *             `updateActiveVirtualContext()`) in production `packages/eve/src/` files.
 *             Thread explicit `ctx` / `ContextReader` parameters instead of
 *             reading ambient ALS. Permanent allowlist covers only the ALS
 *             boundary (`context/container.ts`, `definitions/authoring/state.ts`,
 *             `context/workflow-step.ts`).
 *   rule 95 — Test files never assert an upper bound on wall-clock elapsed time
 *             (`expect(performance.now() - start).toBeLessThan(200)`,
 *             `expect(elapsed).toBeLessThan(1_000)`,
 *             `assert.ok(Date.now() - sentAt < 1_000)`). Such an assertion
 *             measures the CI machine, not the product: it passes on an idle
 *             laptop and fails whenever the runner is oversubscribed. Assert the
 *             observable state change, await the event that proves completion, or
 *             compare two runs of the same code. A genuine algorithmic-complexity
 *             guard states its reason inline: `// @timing-ok: <reason>`.
 *   rule 96 — Strict Workflow World quarantine (zero baseline): no non-test
 *             production file under `packages/eve/src/` outside the explicit
 *             quarantine allowlist (`hosts/workflow/`, `hosts/world/`,
 *             `hosts/local/`, `internal/workflow-build/`,
 *             `internal/build/host/`, `backcompat/`, `public/workflow/`,
 *             `public/experimental/workflow/`, `hosts/runtime/workflow-host.ts`,
 *             `hosts/runtime/world-strategy.ts`,
 *             `routes/runtime-stack.ts`,
 *             `internal/package-imports.ts`, `cli/commands/logs-events.ts`,
 *             `cli/dev/diagnostic-dump.ts`,
 *             `public/internal/workflow-step-execution.ts`) may import
 *             `#hosts/workflow/*` or `#hosts/world/*`. Channels, subscriptions,
 *             `eve-channel/`, `tools/`, `execution/connections/`, and other
 *             runtime callers reach Workflow through the narrow lazy host
 *             bridges (`hosts/runtime/workflow-host.ts`,
 *             `hosts/runtime/subagent-adapter.ts`,
 *             `hosts/runtime/workflow-callbacks.ts`,
 *             `hosts/runtime/workflow-run-reader.ts`,
 *             `hosts/runtime/workflow-tool-stubs.ts`), which may only use
 *             dynamic `import()` for allowlisted `#hosts/workflow/*` modules.
 *   rule 98 — No private `prepare*` pre-start hooks on `HarnessLayer` (zero
 *             baseline): keep built-in layers composable through `defineHarness()`
 *             and demand-driven async context getters rather than private
 *             pre-execution side channels.
 *   rule 99 — Compaction strategies stay independent of `execution/core/`:
 *             files under `execution/compaction/strategies/` cannot import
 *             `#execution/core/*`.
 *   rule 100 — `definitions/harness/` internal modules stay acyclic with the
 *              stack barrel: files under `definitions/harness/` cannot import
 *              `#definitions/harness/stack.js` (import leaf primitives/types
 *              from `#definitions/harness/stack-model.js`).
 *   rule 101 — Shrink-only Tarjan runtime value-import SCC guard: no new
 *              runtime value-import strongly connected component (excluding
 *              type-only imports and inline `import("...").Type` queries) may
 *              appear or grow in `packages/eve/src/`. Remaining small legacy
 *              SCCs live in `rule101_runtimeValueSccs` and may only shrink.
 *   rule 102 — Compilation/lowering Phase DAG (zero baseline): enforces
 *              strict downward phase layering (`agent-config/` pure leaf with
 *              zero `#internal/*`, `#compiler/*`, `#hosts/*`, `#execution/*`,
 *              `#lowering/*`, `#runtime-stack/*`, `#sandbox/*`, `#services/*`;
 *              `compiler/` cannot reach `#lowering/*`, `#runtime-stack/*`,
 *              `#hosts/*`, `#execution/*`, `#embed/*`, `#sandbox/*`,
 *              `#internal/nitro/*`; `lowering/` cannot reach `#compiler/*`,
 *              `#internal/*`, `#cli/*`, or `#hosts/*` except
 *              `#hosts/register-eve-host.js`).
 *   rule 103 — Nitro host route auth classification & private Vercel function
 *              guard (zero baseline): (a) `HOST_ROUTE_AUTH_CLASSIFICATION` in
 *              `internal/nitro/host/host-routes.ts` covers every `HostRoute["kind"]`,
 *              (b) every `HostRoute` variant and route object literal setting
 *              `vercelFunction` also wires `privateVercelFunction`, and
 *              (c) `internal/nitro/host/route-handlers.ts` invokes
 *              `rejectUnlessPrivateFunction` whenever `privateVercelFunction` is set.
 *
 * Baselines for rules with pre-existing violations live in
 * `guard-invariants-baseline.json`. Counts and allowlists in that file
 * may only shrink (as offenders are removed) — they may never grow.
 * Rules 67 and 68 have no baseline.
 */
import { existsSync, realpathSync } from "node:fs";
import { glob, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { load as loadYaml } from "js-yaml";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { publishablePackages } from "../apps/package-artifacts/lib/package.mjs";
import { parseSummary } from "./changeset-format.mjs";
import { builtInExtensions, syncExtensions } from "../packages/eve/scripts/sync-extensions.mjs";
import { createSourceFileCache, lineOf } from "./guard-ast.mjs";
import { checkRule101RuntimeValueSccs, runSyntaxRules } from "./guard-syntax-rules.mjs";

const WORKER_URL = new URL("./guard-worker.mjs", import.meta.url);

/** @param {"public-exports" | "comment-policy"} task */
function runGuardWorker(task) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_URL, { workerData: { task } });
    worker.once("message", resolvePromise);
    worker.once("error", rejectPromise);
    worker.once("exit", (code) => {
      if (code !== 0) rejectPromise(new Error(`guard worker (${task}) exited with code ${code}`));
    });
  });
}

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const BASELINE_PATH = join(REPO_ROOT, "scripts/guard-invariants-baseline.json");

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

/**
 * Parses a Markdown document's YAML frontmatter. Returns `undefined` when the
 * document has no complete leading `---` block.
 *
 * @param {string} content
 * @returns {unknown}
 */
function readFrontmatter(content) {
  const match = FRONTMATTER_RE.exec(content);
  if (match === null || match.index !== 0) return undefined;
  return loadYaml(match[1] ?? "") ?? {};
}

/** @param {string} content */
function startsWithFrontmatter(content) {
  return /^\uFEFF?---/.test(content);
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".turbo",
  ".eve",
  ".next",
  ".nitro",
  ".output",
  "dist",
  "build",
  "coverage",
  ".vercel",
]);

/** @typedef {{ rule: number; file: string; line?: number; message: string }} Violation */

/** @param {string} relPath */
function toPosix(relPath) {
  return sep === "/" ? relPath : relPath.split(sep).join("/");
}

/** @param {string} relPath */
function isTsLike(relPath) {
  return /\.(ts|tsx|mts|cts)$/.test(relPath) && !relPath.endsWith(".d.ts");
}

const ACTIVE_CLI_REFERENCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|mdx?|json|ya?ml)$/;
const ACTIVE_CLI_REFERENCE_ROOTS = [
  "apps/",
  "docs/",
  "e2e/",
  "packages/eve/src/",
  "packages/eve/test/",
];
const ACTIVE_CLI_REFERENCE_ROOT_FILES = new Set(["AGENTS.md", "CONTRIBUTING.md", "README.md"]);
const REMOVED_CLI_REFERENCES = [
  {
    pattern: /\b(?:npm|pnpm|yarn)\s+create\s+eve(?:@[^\s`"'<>]+)?\b/i,
    replacement: "`eve init <name>`",
  },
  { pattern: /\bcreate-eve\b/i, replacement: "`eve init`" },
  { pattern: /\beve\s+setup\b/i, replacement: "the dedicated current eve command" },
];

/** @param {string} posix */
function isActiveCliReferenceFile(posix) {
  if (!ACTIVE_CLI_REFERENCE_EXTENSIONS.test(posix)) return false;
  return (
    ACTIVE_CLI_REFERENCE_ROOT_FILES.has(posix) ||
    ACTIVE_CLI_REFERENCE_ROOTS.some((prefix) => posix.startsWith(prefix))
  );
}

/**
 * Single recursive walk of the workspace using `withFileTypes` (no `lstat` calls).
 *
 * @param {string} root
 * @returns {Promise<{
 *   symlinks: string[];
 *   tsFiles: { absPath: string; posix: string }[];
 *   extraCliRefFiles: { absPath: string; posix: string }[];
 * }>}
 */
async function collectRepoFiles(root) {
  /** @type {string[]} */
  const symlinks = [];
  /** @type {{ absPath: string; posix: string }[]} */
  const tsFiles = [];
  /** @type {{ absPath: string; posix: string }[]} */
  const extraCliRefFiles = [];

  /** @param {string} dir */
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    const subdirs = [];
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const absPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(toPosix(relative(REPO_ROOT, absPath)));
        continue;
      }
      if (entry.isDirectory()) {
        subdirs.push(absPath);
      } else if (entry.isFile()) {
        const posix = toPosix(relative(REPO_ROOT, absPath));
        if (isTsLike(posix) || /^packages\/eve\/src\/.*\.[cm]?jsx?$/.test(posix)) {
          tsFiles.push({ absPath, posix });
        } else if (isActiveCliReferenceFile(posix)) {
          extraCliRefFiles.push({ absPath, posix });
        }
      }
    }
    if (subdirs.length > 0) await Promise.all(subdirs.map(walk));
  };

  await walk(root);
  return { symlinks, tsFiles, extraCliRefFiles };
}

/**
 * Recursively collects regular files under a subdirectory.
 *
 * @param {string} dir
 * @returns {Promise<{ absPath: string; posix: string }[]>}
 */
async function collectFilesUnder(dir) {
  /** @type {{ absPath: string; posix: string }[]} */
  const files = [];
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const absPath = join(current, entry.name);
      if (entry.isDirectory()) await walk(absPath);
      else if (entry.isFile())
        files.push({ absPath, posix: toPosix(relative(REPO_ROOT, absPath)) });
    }
  };
  await walk(dir);
  return files;
}

const FACT_CATALOG_PATH = "packages/eve/src/protocol/session-events/catalog.ts";

/** Loads the set of catalog fact types for Rule 51. */
async function loadInlineFactTypes() {
  const catalog = await readFile(join(REPO_ROOT, FACT_CATALOG_PATH), "utf8");
  const body = catalog.slice(catalog.indexOf("export const FACT_CATALOG"));
  const types = new Set(
    [...body.slice(0, body.indexOf("\n};")).matchAll(/^\s+"([a-z]+\.[a-z]+)":/gm)].map(
      (match) => match[1],
    ),
  );
  if (types.size === 0) throw new Error(`rule 51: no fact types found in ${FACT_CATALOG_PATH}`);
  return types;
}

/**
 * Checks Rule 31 (removed CLI references) on already-loaded file content.
 *
 * @param {string} posix
 * @param {string} content
 * @param {Violation[]} violations
 */
function checkRule31Content(posix, content, violations) {
  if (!/create-eve|create\s+eve|eve\s+setup/i.test(content)) return;
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    const removed = REMOVED_CLI_REFERENCES.find(({ pattern }) => pattern.test(line));
    if (removed === undefined) return;
    violations.push({
      rule: 31,
      file: posix,
      line: index + 1,
      message: `references a removed eve CLI entry point. Replace it with ${removed.replacement}. Historical mentions belong only in changelogs or changesets.`,
    });
  });
}

/**
 * Walks the working copy once, batch-reads TypeScript and CLI-reference files,
 * and runs all AST-backed syntax rules using the shared `sourceFileCache`.
 *
 * @param {any} state
 * @param {ReturnType<typeof createSourceFileCache>} sourceFileCache
 * @param {Set<string>} inlineFactTypes
 */
async function scanRepo(state, sourceFileCache, inlineFactTypes) {
  const { symlinks, tsFiles, extraCliRefFiles } = await collectRepoFiles(REPO_ROOT);
  state.symlinks.push(...symlinks);

  const READ_BATCH = 64;
  for (let i = 0; i < tsFiles.length; i += READ_BATCH) {
    const batch = tsFiles.slice(i, i + READ_BATCH);
    const contents = await Promise.all(
      batch.map(({ absPath }) => {
        const cached = sourceFileCache.get(absPath);
        return cached !== undefined ? cached.text : readFile(absPath, "utf8");
      }),
    );

    for (let j = 0; j < batch.length; j++) {
      const { absPath, posix } = batch[j];
      const content = contents[j];

      if (isActiveCliReferenceFile(posix)) {
        checkRule31Content(posix, content, state.violations);
      }

      runSyntaxRules(sourceFileCache.createFile(posix, absPath, content), state, inlineFactTypes);
    }
  }

  for (let i = 0; i < extraCliRefFiles.length; i += READ_BATCH) {
    const batch = extraCliRefFiles.slice(i, i + READ_BATCH);
    const contents = await Promise.all(batch.map(({ absPath }) => readFile(absPath, "utf8")));
    for (let j = 0; j < batch.length; j++) {
      checkRule31Content(batch[j].posix, contents[j], state.violations);
    }
  }
}

// ---------- Rule 65: browser entries reach no Node builtin ----------

const BROWSER_ENTRIES = [
  "packages/eve/src/client/index.ts",
  "packages/eve/src/client/errors.ts",
  "packages/eve/src/public/react/index.ts",
  "packages/eve/src/public/vue/index.ts",
  "packages/eve/src/public/svelte/index.ts",
  "packages/eve/src/public/solid/index.ts",
  "packages/eve/src/public/events/index.ts",
  "packages/eve/src/public/experimental/agent/browser.ts",
  "packages/eve/src/public/experimental/agent/storage/browser.ts",
  "packages/eve/src/public/tools/ask-question-browser.ts",
  "packages/eve/src/public/tools/sleep-browser.ts",
  "packages/eve/src/backcompat/v26/legacy-events.ts",
];
const NODE_BUILTINS = new Set(require("node:module").builtinModules);

/**
 * @param {string} specifier
 * @param {string} from
 */
function resolveEveSource(specifier, from) {
  if (specifier.startsWith("#compiled/")) return undefined;
  if (specifier.startsWith("#"))
    return `packages/eve/src/${specifier.slice(1).replace(/\.js$/, ".ts")}`;
  if (specifier.startsWith("."))
    return toPosix(join(dirname(from), specifier)).replace(/\.js$/, ".ts");
  return undefined;
}

/** @param {ReturnType<typeof createSourceFileCache>} sourceFileCache */
async function checkRule65(sourceFileCache) {
  /** @type {Violation[]} */
  const violations = [];
  /** @type {Map<string, string | undefined>} */
  const parents = new Map(BROWSER_ENTRIES.map((entry) => [entry, undefined]));
  const queue = [...BROWSER_ENTRIES];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.shift());
    const absPath = join(REPO_ROOT, file);
    let source = sourceFileCache.get(absPath);
    if (source === undefined) {
      const content = await readFile(absPath, "utf8");
      source = sourceFileCache.getOrParse(absPath, content);
    }
    for (const imp of sourceFileCache.getImports(source).imports) {
      if (imp.isTypeOnly) continue;
      const specifier = imp.specifier;
      if (
        NODE_BUILTINS.has(specifier) ||
        specifier.startsWith("node:") ||
        specifier === "@workflow/core" ||
        specifier.startsWith("@workflow/")
      ) {
        const chain = [file];
        for (let at = parents.get(file); at !== undefined; at = parents.get(at)) chain.push(at);
        violations.push({
          rule: 65,
          file,
          message: `imports "${specifier}", which browser bundles of ${chain.at(-1)} can't load. Import chain: ${chain.reverse().join(" -> ")}. Keep server-only modules out of what browser entries import.`,
        });
        continue;
      }
      const next = resolveEveSource(specifier, file);
      if (next === undefined || parents.has(next)) continue;
      parents.set(next, file);
      queue.push(next);
    }
  }
  return violations;
}

// ---------- Rule 29: changeset package names and summaries ----------

const CHANGESET_DIR = ".changeset";

/**
 * @param {Set<string>} workspacePackageNames
 * @returns {Promise<Violation[]>}
 */
async function checkRule29ChangesetPackageNames(workspacePackageNames) {
  const changesetPath = join(REPO_ROOT, CHANGESET_DIR);
  /** @type {Violation[]} */
  const violations = [];

  let entries;
  try {
    entries = await readdir(changesetPath, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return violations;
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "README.md") continue;

    const relPath = `${CHANGESET_DIR}/${entry.name}`;
    const content = await readFile(join(REPO_ROOT, relPath), "utf8");

    if (!startsWithFrontmatter(content)) {
      violations.push({
        rule: 29,
        file: relPath,
        message:
          "changeset files must start with YAML frontmatter mapping package names to version bump types.",
      });
      continue;
    }

    let data;
    try {
      data = readFrontmatter(content);
    } catch (error) {
      violations.push({
        rule: 29,
        file: relPath,
        message: `changeset frontmatter must be valid YAML: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      violations.push({
        rule: 29,
        file: relPath,
        message:
          "changeset frontmatter must be an object mapping package names to version bump types.",
      });
      continue;
    }

    const releases = Object.entries(data);
    if (releases.length === 0) {
      violations.push({
        rule: 29,
        file: relPath,
        message: "changeset frontmatter must declare at least one package bump.",
      });
      continue;
    }

    for (const [packageName] of releases) {
      if (workspacePackageNames.has(packageName)) continue;

      violations.push({
        rule: 29,
        file: relPath,
        message: `changeset references package "${packageName}", but no workspace package has that name. Use the exact package.json "name" from the target workspace package; for packages/eve that is "eve".`,
      });
    }
    try {
      const frontmatter = FRONTMATTER_RE.exec(content);
      parseSummary(content.slice(frontmatter[0].length), entry.name);
    } catch (error) {
      violations.push({
        rule: 29,
        file: relPath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return violations;
}

// ---------- Rule 30: no shadow vendor tree & vendor policy / patch governance ----------

const LEGACY_VENDOR_PATHS = [
  "packages/eve/scripts/vendor-compiled",
  "packages/eve/scripts/vendor-compiled.mjs",
  "packages/eve/scripts/copy-compiled-assets.mjs",
  "packages/eve/.generated/compiled",
];
const BANNED_COMPILED_IMPORT_RE = /(?:from|import\s*\(|import)\s*["']#compiled\//u;

/** @returns {Promise<Violation[]>} */
async function checkRule30VendorPolicyAndNoShadowTree() {
  /** @type {Violation[]} */
  const violations = [];

  for (const relPath of LEGACY_VENDOR_PATHS) {
    if (existsSync(join(REPO_ROOT, relPath))) {
      violations.push({
        rule: 30,
        file: relPath,
        message: `Legacy shadow vendor path "${relPath}" is banned. Use packages/eve/vendor.policy.mjs and dist/vendor/.`,
      });
    }
  }

  const eveSrcDir = join(REPO_ROOT, "packages/eve/src");
  for (const { absPath, posix } of await collectFilesUnder(eveSrcDir)) {
    if (!/\.(?:[cm]?ts|tsx|[cm]?js)$/u.test(posix)) continue;
    const content = await readFile(absPath, "utf8");
    if (BANNED_COMPILED_IMPORT_RE.test(content)) {
      violations.push({
        rule: 30,
        file: posix,
        message:
          "Banned `#compiled/*` import detected. Use bare npm package specifiers governed by packages/eve/vendor.policy.mjs.",
      });
    }
  }

  const distDir = join(REPO_ROOT, "packages/eve/dist");
  if (existsSync(distDir)) {
    for (const { posix } of await collectFilesUnder(distDir)) {
      const segments = posix.split("/");
      if (segments.includes("node_modules")) {
        violations.push({
          rule: 30,
          file: posix,
          message: "Forbidden `node_modules` path segment emitted under packages/eve/dist/.",
        });
      }
      if (posix.startsWith("packages/eve/dist/vendor/") && segments.at(-1) === "package.json") {
        violations.push({
          rule: 30,
          file: posix,
          message: "Forbidden `package.json` emitted under packages/eve/dist/vendor/.",
        });
      }
    }
  }

  const policyPath = join(REPO_ROOT, "packages/eve/vendor.policy.mjs");
  if (!existsSync(policyPath)) {
    violations.push({
      rule: 30,
      file: "packages/eve/vendor.policy.mjs",
      message: "Missing packages/eve/vendor.policy.mjs.",
    });
    return violations;
  }

  const { default: policy } = await import(pathToFileURL(policyPath).href);
  const vendoredSet = new Set(policy.vendored ?? []);

  for (const rule of policy.replace ?? []) {
    if (typeof rule.issue !== "string" || !/^https?:\/\//u.test(rule.issue)) {
      violations.push({
        rule: 30,
        file: "packages/eve/vendor.policy.mjs",
        message: `vendor.policy.mjs#replace rule for ${JSON.stringify(rule.specifiers)} must declare an upstream issue URL.`,
      });
    }
    if (typeof rule.sunset !== "string" || rule.sunset.trim().length === 0) {
      violations.push({
        rule: 30,
        file: "packages/eve/vendor.policy.mjs",
        message: `vendor.policy.mjs#replace rule for ${JSON.stringify(rule.specifiers)} must declare a non-empty sunset condition.`,
      });
    }
  }

  const workspaceYaml = /** @type {Record<string, any> | null} */ (
    loadYaml(await readFile(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"))
  );
  const patchedDeps = workspaceYaml?.patchedDependencies ?? {};
  const patchMetaByPackage = new Map((policy.patches ?? []).map((entry) => [entry.package, entry]));

  for (const [pkgKey, patchPath] of Object.entries(patchedDeps)) {
    const lastAt = pkgKey.lastIndexOf("@");
    const pkgName = lastAt > 0 ? pkgKey.slice(0, lastAt) : pkgKey;
    if (!vendoredSet.has(pkgName)) {
      violations.push({
        rule: 30,
        file: "pnpm-workspace.yaml",
        message: `patchedDependencies entry "${pkgKey}" targets non-vendored package "${pkgName}". pnpm patches are restricted strictly to vendored packages.`,
      });
    }
    const meta = patchMetaByPackage.get(pkgKey);
    if (
      meta === undefined ||
      typeof meta.issue !== "string" ||
      !/^https?:\/\//u.test(meta.issue) ||
      typeof meta.sunset !== "string" ||
      meta.sunset.trim().length === 0 ||
      meta.path !== patchPath
    ) {
      violations.push({
        rule: 30,
        file: "packages/eve/vendor.policy.mjs",
        message: `patchedDependencies entry "${pkgKey}" (${patchPath}) must be documented in vendor.policy.mjs#patches with path, upstream issue URL, and sunset condition.`,
      });
    }
  }

  const patchesDir = join(REPO_ROOT, "patches");
  if (existsSync(patchesDir)) {
    const registeredPaths = new Set(Object.values(patchedDeps));
    for (const { posix } of await collectFilesUnder(patchesDir)) {
      if (!posix.endsWith(".patch")) continue;
      if (!registeredPaths.has(posix)) {
        violations.push({
          rule: 30,
          file: posix,
          message: `Orphan patch file "${posix}" is not referenced in pnpm-workspace.yaml#patchedDependencies.`,
        });
      }
    }
  }

  return violations;
}

// ---------- Rule 32: research document frontmatter ----------

const RESEARCH_DIR = "research";
const RESEARCH_LAST_UPDATED_RE = /^\d{4}-\d{2}-\d{2}$/;

/** @returns {Promise<Violation[]>} */
async function checkRule32ResearchFrontmatter() {
  /** @type {Violation[]} */
  const violations = [];
  const researchRoot = join(REPO_ROOT, RESEARCH_DIR);

  try {
    await readdir(researchRoot);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return violations;
    }
    throw error;
  }

  for (const { absPath, posix } of await collectFilesUnder(researchRoot)) {
    if (!posix.endsWith(".md")) continue;

    const content = await readFile(absPath, "utf8");
    if (!startsWithFrontmatter(content)) {
      violations.push({
        rule: 32,
        file: posix,
        message:
          "research documents must start with YAML frontmatter containing `issue`, `status`, and `last_updated` fields.",
      });
      continue;
    }

    let data;
    try {
      data = readFrontmatter(content);
    } catch (error) {
      violations.push({
        rule: 32,
        file: posix,
        message: `research frontmatter must be valid YAML: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      violations.push({
        rule: 32,
        file: posix,
        message: "research frontmatter must parse to an object.",
      });
      continue;
    }

    for (const field of ["issue", "status"]) {
      if (typeof data[field] === "string" && data[field].trim().length > 0) continue;
      violations.push({
        rule: 32,
        file: posix,
        message: `research frontmatter must set \`${field}\` to a non-empty string.`,
      });
    }

    if (
      typeof data.last_updated !== "string" ||
      !RESEARCH_LAST_UPDATED_RE.test(data.last_updated)
    ) {
      violations.push({
        rule: 32,
        file: posix,
        message: "research frontmatter must set `last_updated` to a quoted `YYYY-MM-DD` string.",
      });
    }
  }

  return violations;
}

// ---------- Rule 38: one owner for the eve package build ----------

const NESTED_EVE_BUILD_RE = /\bpnpm\s+(?:--filter(?:=|\s+)eve|-F\s+eve)\s+(?:run\s+)?build\b/;

/**
 * @param {string[]} workspacePackageDirs
 * @returns {Promise<Violation[]>}
 */
async function checkRule38NoNestedEveBuild(workspacePackageDirs) {
  /** @type {Violation[]} */
  const violations = [];

  for (const dir of workspacePackageDirs) {
    if (dir === "packages/eve") continue;
    const packageJson = await readJsonIfExists(join(REPO_ROOT, dir, "package.json"));
    for (const [scriptName, command] of Object.entries(packageJson?.scripts ?? {})) {
      if (typeof command !== "string" || !NESTED_EVE_BUILD_RE.test(command)) continue;
      violations.push({
        rule: 38,
        file: `${dir}/package.json`,
        message: `script "${scriptName}" launches a nested eve package build. Declare eve as a workspace dependency and let Turbo's ^build edge produce it once; rebuilding eve inside a consumer races its destructive dist clean against other consumers.`,
      });
    }
  }

  return violations;
}

// ---------- Rule 69: no workspace package resolved from npm in pnpm-lock.yaml ----------

/**
 * @param {Set<string>} workspacePackageNames
 * @returns {Promise<Violation[]>}
 */
async function checkRule69WorkspacePackagesNotFromRegistry(workspacePackageNames) {
  const content = await readFile(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
  /** @type {Violation[]} */
  const violations = [];
  const lines = content.split(/\r?\n/);
  let inPackages = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === "packages:") {
      inPackages = true;
      continue;
    }
    if (inPackages && line.length > 0 && !line.startsWith(" ")) {
      inPackages = false;
      continue;
    }
    if (!inPackages || !line.startsWith("  ") || line.startsWith("   ")) continue;

    const rest = line.slice(2);
    const keyPart = rest.replace(/:\s*(?:\{\})?\s*$/, "");
    if (keyPart === rest) continue;

    const rawKey = keyPart.replace(/^['"]|['"]$/g, "");
    const atIdx = rawKey.indexOf("@", 1);
    if (atIdx <= 0) continue;

    const name = rawKey.slice(0, atIdx);
    const ref = rawKey.slice(atIdx + 1);
    if (!workspacePackageNames.has(name) || ref.startsWith("file:")) continue;

    violations.push({
      rule: 69,
      file: "pnpm-lock.yaml",
      line: idx + 1,
      message: `workspace package "${name}" resolved from npm as "${rawKey}". Third-party peer dependencies that resolve to a published workspace version pass on main but break release PRs when \`pnpm update\` tries to fetch the unpublished next version. Map "${name}" to \`workspace:*\` under \`overrides\` in pnpm-workspace.yaml and regenerate pnpm-lock.yaml.`,
    });
  }

  return violations;
}

// ---------- Rule 85: apps/package-artifacts declares all publishable packages ----------

/** @returns {Promise<Violation[]>} */
async function checkRule85PackageArtifactsDependencies() {
  const packagesRoot = join(REPO_ROOT, "packages");
  const entries = await readdir(packagesRoot, { withFileTypes: true });
  const packageJsons = (
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => readJsonIfExists(join(packagesRoot, entry.name, "package.json"))),
    )
  ).filter(Boolean);

  const artifactsManifest = await readJsonIfExists(
    join(REPO_ROOT, "apps/package-artifacts/package.json"),
  );
  const devDependencies = artifactsManifest?.devDependencies ?? {};
  /** @type {Violation[]} */
  const violations = [];

  for (const { name } of publishablePackages(packageJsons)) {
    if (devDependencies[name] === "workspace:*") continue;
    violations.push({
      rule: 86,
      file: "apps/package-artifacts/package.json",
      message: `missing \`"${name}": "workspace:*"\` in \`devDependencies\`. \`eve-pkg\` uses Vercel affected-project deployments, so every publishable package under \`packages/\` must be declared here or changes to it will skip \`pkg.eve.dev\` builds.`,
    });
  }

  return violations;
}

/**
 * @param {string[]} packageDirs
 * @returns {Promise<Set<string>>}
 */
async function readWorkspacePackageNames(packageDirs) {
  const manifests = await Promise.all(
    packageDirs.map((dir) => readJsonIfExists(join(REPO_ROOT, dir, "package.json"))),
  );
  const packageNames = new Set();
  for (const manifest of manifests) {
    if (manifest?.name) packageNames.add(manifest.name);
  }
  return packageNames;
}

/** @returns {Promise<string[]>} */
async function readPnpmWorkspacePackageDirs() {
  const workspace = /** @type {{ packages?: string[] }} */ (
    loadYaml(await readFile(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"))
  );
  const includeDirs = new Set();
  const excludeDirs = new Set();

  for (const rawPattern of workspace?.packages ?? []) {
    const excluded = rawPattern.startsWith("!");
    const pattern = excluded ? rawPattern.slice(1) : rawPattern;
    const dirs = await expandWorkspacePackagePattern(pattern);
    if (!excluded && dirs.length === 0) {
      throw new Error(`Workspace package pattern "${rawPattern}" matched no package.json files.`);
    }
    const target = excluded ? excludeDirs : includeDirs;
    dirs.forEach((dir) => target.add(dir));
  }

  excludeDirs.forEach((dir) => includeDirs.delete(dir));
  return [...includeDirs].sort();
}

/**
 * @param {string} pattern
 * @returns {Promise<string[]>}
 */
async function expandWorkspacePackagePattern(pattern) {
  const normalizedPattern = pattern.replace(/\/+$/, "");
  const dirs = [];

  for await (const manifestPath of glob(`${normalizedPattern}/package.json`, {
    cwd: REPO_ROOT,
  })) {
    dirs.push(toPosix(dirname(manifestPath)));
  }

  return dirs.sort();
}

/**
 * @param {string} path
 * @returns {Promise<any | undefined>}
 */
async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// ---------- Reporting helpers ----------

/** @param {Violation[]} violations */
function printViolations(violations) {
  for (const v of violations) {
    const where = v.line ? `${v.file}:${v.line}` : v.file;
    process.stderr.write(`  [rule ${v.rule}] ${where}\n    ${v.message}\n`);
  }
}

function collectPackageExportTargets(value, out) {
  if (typeof value === "string") {
    const distMatch = /^\.\/dist\/src\/(.+)\.(?:d\.ts|js)$/.exec(value);
    if (distMatch !== null) out.add(`${distMatch[1]}.ts`);
    const srcMatch = /^\.\/src\/(.+\.ts)$/.exec(value);
    if (srcMatch !== null) out.add(srcMatch[1]);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      collectPackageExportTargets(child, out);
    }
  }
}

/**
 * Rule 93 — Packaging & CI integrity checks.
 *
 * @param {Set<string>} unexportedPublicAllowlist
 * @param {string} [repoRoot]
 * @returns {Promise<Violation[]>}
 */
export async function checkRule93PackagingAndCiIntegrity(
  unexportedPublicAllowlist = new Set(),
  repoRoot = REPO_ROOT,
) {
  /** @type {Violation[]} */
  const violations = [];
  const eveDir = join(repoRoot, "packages/eve");
  const eveSrcDir = join(eveDir, "src");
  const [pkgRaw, tsconfigRaw, rolldownRaw, bundleAnalysisRaw, ciRaw] = await Promise.all([
    readFile(join(eveDir, "package.json"), "utf8"),
    readFile(join(eveDir, "tsconfig.build.json"), "utf8"),
    readFile(join(eveDir, "scripts/build-rolldown.mjs"), "utf8"),
    readFile(join(repoRoot, ".github/workflows/bundle-analysis.yml"), "utf8"),
    readFile(join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
  ]);

  const pkg = JSON.parse(pkgRaw);
  /** @type {Set<string>} */
  const exportedTargets = new Set();
  collectPackageExportTargets(pkg.exports ?? {}, exportedTargets);

  // Follow direct re-exports from exported entries inside `src/index.ts` and `src/public/**`
  // so barrel sub-modules re-exported by a public entry count as reachable from `exports`.
  const reexportRe = /from\s+["'](#public\/[^"']+\.js|\.\/[^"']+\.js)["']/g;
  const queue = [...exportedTargets].filter(
    (rel) => rel === "index.ts" || rel.startsWith("public/"),
  );
  const visited = new Set(queue);
  while (queue.length > 0) {
    const rel = queue.pop();
    if (rel === undefined) continue;
    let content;
    try {
      content = await readFile(join(eveSrcDir, rel), "utf8");
    } catch {
      continue;
    }
    for (const match of content.matchAll(reexportRe)) {
      const spec = match[1];
      const resolved = spec.startsWith("#")
        ? spec.slice(1).replace(/\.js$/, ".ts")
        : toPosix(join(dirname(rel), spec)).replace(/\.js$/, ".ts");
      exportedTargets.add(resolved);
      if (!visited.has(resolved) && resolved.startsWith("public/")) {
        visited.add(resolved);
        queue.push(resolved);
      }
    }
  }

  for await (const entry of glob("**/*.ts", { cwd: join(eveSrcDir, "public") })) {
    const posixRel = `public/${toPosix(entry)}`;
    if (posixRel.endsWith(".test.ts") || posixRel.endsWith(".d.ts")) continue;
    const repoRel = `packages/eve/src/${posixRel}`;
    if (!exportedTargets.has(posixRel) && !unexportedPublicAllowlist.has(repoRel)) {
      violations.push({
        rule: 93,
        file: repoRel,
        message:
          "public entry file is not referenced by any target in `packages/eve/package.json#exports`. Export it in `package.json#exports`, re-export it from an exported `public/` barrel, or remove the orphan file.",
      });
    }
  }

  const tsconfig = JSON.parse(tsconfigRaw);
  const excludes = Array.isArray(tsconfig.exclude) ? tsconfig.exclude : [];
  for (const requiredExclude of ["src/testing/**/*.ts", "src/**/*.fixtures.ts"]) {
    if (!excludes.includes(requiredExclude)) {
      violations.push({
        rule: 93,
        file: "packages/eve/tsconfig.build.json",
        message: `missing required build exclude "${requiredExclude}" in packages/eve/tsconfig.build.json.`,
      });
    }
  }
  if (!/EXCLUDED_DIRECTORIES\s*=\s*new Set\(\[[^\]]*["']testing["']/.test(rolldownRaw)) {
    violations.push({
      rule: 93,
      file: "packages/eve/scripts/build-rolldown.mjs",
      message: 'must keep "testing" in EXCLUDED_DIRECTORIES so test helpers never ship in dist.',
    });
  }
  if (!rolldownRaw.includes("/\\.fixtures\\.ts$/")) {
    violations.push({
      rule: 93,
      file: "packages/eve/scripts/build-rolldown.mjs",
      message: "must keep /\\.fixtures\\.ts$/ excluded so fixture files never ship in dist.",
    });
  }

  const extEntries =
    repoRoot === REPO_ROOT
      ? builtInExtensions
      : Object.entries(pkg.eve?.builtInExtensions ?? {})
          .filter(([, { dist }]) => !dist.startsWith("./dist/src/self-modification/"))
          .map(([subpath, { dist }]) => {
            const name = subpath.split("/").at(-1);
            return {
              name,
              source: join(repoRoot, "packages", `eve-${name}`, "extension"),
              target: join(eveDir, dist.replace(/^\.\/dist\//u, "")),
            };
          });

  const bundleAnalysisYaml = /** @type {Record<string, any> | null} */ (
    loadYaml(bundleAnalysisRaw)
  );
  const ciYaml = /** @type {Record<string, any> | null} */ (loadYaml(ciRaw));
  const bundlePathGroups = [
    ["on.push.paths", bundleAnalysisYaml?.on?.push?.paths],
    ["on.pull_request.paths", bundleAnalysisYaml?.on?.pull_request?.paths],
  ];
  /** @type {{ label: string; key: string; paths: Set<string> }[]} */
  const ciExtensionCacheSteps = [];
  for (const [jobName, job] of Object.entries(ciYaml?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      const uses = typeof step?.uses === "string" ? step.uses : "";
      const rawPath = typeof step?.with?.path === "string" ? step.with.path : "";
      if (
        !uses.startsWith("actions/cache") ||
        (!rawPath.includes("packages/eve/src/extensions/") &&
          !rawPath.includes("packages/eve/src/computer-use/extension") &&
          !rawPath.includes(".generated/compiled"))
      ) {
        continue;
      }
      const label = `${jobName} / ${step?.name ?? uses}`;
      if (rawPath.includes(".generated/compiled")) {
        violations.push({
          rule: 93,
          file: ".github/workflows/ci.yml",
          message: `cache step "${label}" still caches removed path "packages/eve/.generated/compiled".`,
        });
      }
      const paths = new Set(
        rawPath
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean),
      );
      ciExtensionCacheSteps.push({
        label,
        key: typeof step?.with?.key === "string" ? step.with.key : "",
        paths,
      });
    }
  }
  const ciHashCacheSteps = ciExtensionCacheSteps.filter((step) => step.key.includes("hashFiles("));

  if (extEntries.length > 0 && ciExtensionCacheSteps.length === 0) {
    violations.push({
      rule: 93,
      file: ".github/workflows/ci.yml",
      message: "missing synced eve extensions cache step covering built-in extensions.",
    });
  }
  if (extEntries.length > 0 && ciHashCacheSteps.length === 0) {
    violations.push({
      rule: 93,
      file: ".github/workflows/ci.yml",
      message: "missing synced eve extensions cache key hashing built-in extension sources.",
    });
  }

  for (const ext of extEntries) {
    const pkgGlob = `packages/eve-${ext.name}/extension/**`;
    const targetRel = toPosix(relative(repoRoot, ext.target));
    for (const [groupLabel, paths] of bundlePathGroups) {
      if (!Array.isArray(paths) || !paths.includes(pkgGlob)) {
        violations.push({
          rule: 93,
          file: ".github/workflows/bundle-analysis.yml",
          message: `missing built-in extension path "${pkgGlob}" in ${groupLabel} derived from packages/eve/package.json#eve.builtInExtensions.`,
        });
      }
    }
    for (const step of ciHashCacheSteps) {
      if (!step.key.includes(pkgGlob)) {
        violations.push({
          rule: 93,
          file: ".github/workflows/ci.yml",
          message: `cache step "${step.label}" is missing built-in extension hash input "${pkgGlob}" derived from packages/eve/package.json#eve.builtInExtensions.`,
        });
      }
    }
    for (const step of ciExtensionCacheSteps) {
      if (!step.paths.has(targetRel)) {
        violations.push({
          rule: 93,
          file: ".github/workflows/ci.yml",
          message: `cache step "${step.label}" is missing built-in extension cache path "${targetRel}" derived from packages/eve/package.json#eve.builtInExtensions.`,
        });
      }
    }
  }

  for (const [wfFile, wfContent] of [
    [".github/workflows/ci.yml", ciRaw],
    [".github/workflows/bundle-analysis.yml", bundleAnalysisRaw],
  ]) {
    if (wfContent.includes("src/extensions/computer-use/extension")) {
      violations.push({
        rule: 93,
        file: wfFile,
        message:
          'references nonexistent cache path "src/extensions/computer-use/extension"; computer-use syncs to "packages/eve/src/computer-use/extension".',
      });
    }
  }

  return violations;
}

// ---------- Rule 103: Nitro host route auth classification & private Vercel function guard ----------

const RULE103_HOST_ROUTES_FILE = "packages/eve/src/routes/host-route-table.ts";
const RULE103_RENDER_HOST_ROUTES_FILE =
  "packages/eve/src/internal/build/host/application-builder.ts";
const RULE103_ROUTE_HANDLERS_FILE = "packages/eve/src/internal/build/host/route-handlers.ts";

/**
 * @param {import("typescript/ast").Node} node
 * @param {(child: import("typescript/ast").Node) => void} visit
 */
function walkAst(node, visit) {
  visit(node);
  node.forEachChild((child) => walkAst(child, visit));
}

/** @param {import("typescript/ast").PropertyName | undefined} name */
function propertyKeyOf(name) {
  if (name === undefined) return undefined;
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

/** @param {import("typescript/ast").Expression} expr */
function unwrapExpression(expr) {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    current.kind === ts.SyntaxKind.TypeAssertionExpression
  ) {
    current = current.expression;
  }
  return current;
}

/** @param {import("typescript/ast").Expression} expr */
function isExplicitUndefinedExpression(expr) {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined") return true;
  if (unwrapped.kind === ts.SyntaxKind.VoidExpression) return true;
  return false;
}

/** @param {import("typescript/ast").ObjectLiteralExpression} obj */
function directPropertyStatus(obj, propName) {
  let status = "missing";
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propertyKeyOf(prop.name) === propName) {
      status = isExplicitUndefinedExpression(prop.initializer) ? "undefined" : "defined";
    } else if (ts.isShorthandPropertyAssignment(prop) && propertyKeyOf(prop.name) === propName) {
      status = "defined";
    }
  }
  return status;
}

/** @param {import("typescript/ast").ObjectLiteralExpression} obj */
function objectLiteralHasDirectProperty(obj, propName) {
  return directPropertyStatus(obj, propName) === "defined";
}

/** @param {import("typescript/ast").ObjectLiteralExpression} obj */
function objectLiteralWiresProperty(obj, propName) {
  const direct = directPropertyStatus(obj, propName);
  if (direct === "defined") return true;
  if (direct === "undefined") return false;
  for (const prop of obj.properties) {
    if (!ts.isSpreadAssignment(prop)) continue;
    let found = false;
    walkAst(prop.expression, (child) => {
      if (
        ts.isObjectLiteralExpression(child) &&
        directPropertyStatus(child, propName) === "defined"
      ) {
        found = true;
      }
    });
    if (found) return true;
  }
  return false;
}

/** @param {import("typescript/ast").Node} node */
function isNestedFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/**
 * Walk descendants of `root` without descending into nested function bodies.
 *
 * @param {import("typescript/ast").Node} root
 * @param {(child: import("typescript/ast").Node) => void} visit
 */
function walkDirectAst(root, visit) {
  /** @param {import("typescript/ast").Node} node */
  const step = (node) => {
    visit(node);
    node.forEachChild((child) => {
      if (isNestedFunctionLike(child)) return;
      step(child);
    });
  };
  root.forEachChild((child) => {
    if (isNestedFunctionLike(child)) return;
    step(child);
  });
}

/**
 * @param {import("typescript/ast").Node} typeNode
 * @param {Map<string, import("typescript/ast").Node>} typeDecls
 * @param {Set<string>} [visited]
 */
function typeNodeAcceptsPrivateVercelFunction(typeNode, typeDecls, visited = new Set()) {
  let found = false;
  walkAst(typeNode, (child) => {
    if (found) return;
    if (
      child.kind === ts.SyntaxKind.PropertySignature &&
      propertyKeyOf(child.name) === "privateVercelFunction"
    ) {
      found = true;
      return;
    }
    if (ts.isTypeReferenceNode(child) && ts.isIdentifier(child.typeName)) {
      const refName = child.typeName.text;
      if (!visited.has(refName) && typeDecls.has(refName)) {
        visited.add(refName);
        if (typeNodeAcceptsPrivateVercelFunction(typeDecls.get(refName), typeDecls, visited)) {
          found = true;
        }
      }
    }
  });
  return found;
}

/**
 * @param {import("typescript/ast").ParameterDeclaration} param
 * @param {Map<string, import("typescript/ast").Node>} typeDecls
 */
function paramAcceptsPrivateVercelFunction(param, typeDecls) {
  if (ts.isIdentifier(param.name) && param.name.text === "privateVercelFunction") return true;
  if (ts.isObjectBindingPattern(param.name)) {
    for (const element of param.name.elements) {
      if (!ts.isBindingElement(element)) continue;
      const key =
        element.propertyName !== undefined
          ? propertyKeyOf(element.propertyName)
          : ts.isIdentifier(element.name)
            ? element.name.text
            : undefined;
      if (key === "privateVercelFunction") return true;
    }
  }
  if (param.type !== undefined) {
    return typeNodeAcceptsPrivateVercelFunction(param.type, typeDecls);
  }
  return false;
}

/**
 * @param {import("typescript/ast").Node} node
 * @param {{ varName?: string; importsId?: string; statementId?: string }} guardRef
 * @param {"imports" | "statement"} propName
 */
function nodeMatchesGuardProp(node, guardRef, propName) {
  if (
    guardRef.varName !== undefined &&
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === guardRef.varName &&
    node.name.text === propName
  ) {
    return true;
  }
  const destructuredId = propName === "imports" ? guardRef.importsId : guardRef.statementId;
  if (destructuredId !== undefined && ts.isIdentifier(node) && node.text === destructuredId) {
    return true;
  }
  return false;
}

/**
 * @param {import("typescript/ast").Expression} expr
 * @param {Set<string>} knownVars
 * @param {{ varName?: string; importsId?: string; statementId?: string }} guardRef
 * @param {"imports" | "statement"} propName
 */
function exprIncorporatesGuardProp(expr, knownVars, guardRef, propName) {
  const unwrapped = unwrapExpression(expr);
  if (ts.isConditionalExpression(unwrapped)) {
    return (
      exprIncorporatesGuardProp(unwrapped.whenTrue, knownVars, guardRef, propName) &&
      exprIncorporatesGuardProp(unwrapped.whenFalse, knownVars, guardRef, propName)
    );
  }
  let found = false;
  /** @param {import("typescript/ast").Node} node */
  const visit = (node) => {
    if (found) return;
    if (nodeMatchesGuardProp(node, guardRef, propName)) {
      found = true;
      return;
    }
    if (ts.isIdentifier(node) && knownVars.has(node.text)) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression);
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      visit(node.initializer);
      return;
    }
    node.forEachChild((child) => {
      if (isNestedFunctionLike(child)) return;
      visit(child);
    });
  };
  visit(unwrapped);
  return found;
}

/** @param {import("typescript/ast").Statement | undefined} stmt */
function statementAlwaysTerminates(stmt) {
  if (stmt === undefined) return false;
  if (ts.isReturnStatement(stmt) || stmt.kind === ts.SyntaxKind.ThrowStatement) return true;
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementAlwaysTerminates(s));
  }
  if (ts.isIfStatement(stmt)) {
    return (
      statementAlwaysTerminates(stmt.thenStatement) && statementAlwaysTerminates(stmt.elseStatement)
    );
  }
  return false;
}

/**
 * @param {import("typescript/ast").Node} body
 * @param {Set<string>} guardHelperNames
 */
function checkRendererGuardPaths(body, guardHelperNames) {
  let callsGuardHelper = false;
  /** @type {{ varName?: string; importsId?: string; statementId?: string }} */
  const guardRef = {};

  const recordGuardHelper = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      ts.isCallExpression(unwrapExpression(node.initializer))
    ) {
      const call = unwrapExpression(node.initializer);
      if (ts.isIdentifier(call.expression) && guardHelperNames.has(call.expression.text)) {
        callsGuardHelper = true;
        if (ts.isIdentifier(node.name)) {
          guardRef.varName = node.name.text;
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
            const key =
              element.propertyName !== undefined
                ? propertyKeyOf(element.propertyName)
                : element.name.text;
            if (key === "imports") guardRef.importsId = element.name.text;
            if (key === "statement") guardRef.statementId = element.name.text;
          }
        }
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      guardHelperNames.has(node.expression.text)
    ) {
      callsGuardHelper = true;
    }
  };

  if (!ts.isBlock(body)) {
    recordGuardHelper(body);
    walkDirectAst(body, recordGuardHelper);
    const hasRef =
      guardRef.varName !== undefined ||
      (guardRef.importsId !== undefined && guardRef.statementId !== undefined);
    if (!callsGuardHelper || !hasRef) return false;
    const empty = new Set();
    return (
      exprIncorporatesGuardProp(body, empty, guardRef, "statement") &&
      exprIncorporatesGuardProp(body, empty, guardRef, "imports")
    );
  }

  walkDirectAst(body, recordGuardHelper);
  const hasRef =
    guardRef.varName !== undefined ||
    (guardRef.importsId !== undefined && guardRef.statementId !== undefined);
  if (!callsGuardHelper || !hasRef) return false;

  let directReturnCount = 0;
  let unguardedReturnCount = 0;

  /**
   * @param {{ statementVars: Set<string>; importsVars: Set<string> }} state
   */
  const cloneState = (state) => ({
    statementVars: new Set(state.statementVars),
    importsVars: new Set(state.importsVars),
  });

  /**
   * @param {import("typescript/ast").Statement} stmt
   * @param {{ statementVars: Set<string>; importsVars: Set<string> }} state
   */
  const walkStmt = (stmt, state) => {
    if (ts.isBlock(stmt)) {
      for (const inner of stmt.statements) {
        walkStmt(inner, state);
      }
      return;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        const name = decl.name.text;
        if (
          exprIncorporatesGuardProp(decl.initializer, state.statementVars, guardRef, "statement")
        ) {
          state.statementVars.add(name);
        }
        if (exprIncorporatesGuardProp(decl.initializer, state.importsVars, guardRef, "imports")) {
          state.importsVars.add(name);
        }
      }
      return;
    }
    if (ts.isExpressionStatement(stmt)) {
      const expr = unwrapExpression(stmt.expression);
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        (expr.expression.name.text === "push" ||
          expr.expression.name.text === "unshift" ||
          expr.expression.name.text === "splice")
      ) {
        const target = expr.expression.expression.text;
        for (const arg of expr.arguments) {
          if (exprIncorporatesGuardProp(arg, state.statementVars, guardRef, "statement")) {
            state.statementVars.add(target);
          }
          if (exprIncorporatesGuardProp(arg, state.importsVars, guardRef, "imports")) {
            state.importsVars.add(target);
          }
        }
      } else if (ts.isBinaryExpression(expr) && ts.isIdentifier(expr.left)) {
        const target = expr.left.text;
        const op = expr.operatorToken.kind;
        if (op === ts.SyntaxKind.PlusEqualsToken) {
          if (exprIncorporatesGuardProp(expr.right, state.statementVars, guardRef, "statement")) {
            state.statementVars.add(target);
          }
          if (exprIncorporatesGuardProp(expr.right, state.importsVars, guardRef, "imports")) {
            state.importsVars.add(target);
          }
        } else if (op === ts.SyntaxKind.EqualsToken) {
          if (exprIncorporatesGuardProp(expr.right, state.statementVars, guardRef, "statement")) {
            state.statementVars.add(target);
          } else {
            state.statementVars.delete(target);
          }
          if (exprIncorporatesGuardProp(expr.right, state.importsVars, guardRef, "imports")) {
            state.importsVars.add(target);
          } else {
            state.importsVars.delete(target);
          }
        }
      }
      return;
    }
    if (ts.isReturnStatement(stmt)) {
      directReturnCount += 1;
      const hasStatement =
        stmt.expression !== undefined &&
        exprIncorporatesGuardProp(stmt.expression, state.statementVars, guardRef, "statement");
      const hasImports =
        stmt.expression !== undefined &&
        exprIncorporatesGuardProp(stmt.expression, state.importsVars, guardRef, "imports");
      if (!hasStatement || !hasImports) {
        unguardedReturnCount += 1;
      }
      return;
    }
    if (ts.isIfStatement(stmt)) {
      const thenState = cloneState(state);
      walkStmt(stmt.thenStatement, thenState);
      if (stmt.elseStatement !== undefined) {
        const elseState = cloneState(state);
        walkStmt(stmt.elseStatement, elseState);
        const thenEnds = statementAlwaysTerminates(stmt.thenStatement);
        const elseEnds = statementAlwaysTerminates(stmt.elseStatement);
        if (!thenEnds && !elseEnds) {
          state.statementVars = new Set(
            [...thenState.statementVars].filter((v) => elseState.statementVars.has(v)),
          );
          state.importsVars = new Set(
            [...thenState.importsVars].filter((v) => elseState.importsVars.has(v)),
          );
        } else if (thenEnds && !elseEnds) {
          state.statementVars = elseState.statementVars;
          state.importsVars = elseState.importsVars;
        } else if (!thenEnds && elseEnds) {
          state.statementVars = thenState.statementVars;
          state.importsVars = thenState.importsVars;
        }
      }
      return;
    }
    if (ts.isSwitchStatement(stmt)) {
      for (const clause of stmt.caseBlock.clauses) {
        const clauseState = cloneState(state);
        for (const inner of clause.statements) {
          walkStmt(inner, clauseState);
        }
      }
      return;
    }
    if (ts.isTryStatement(stmt)) {
      walkStmt(stmt.tryBlock, cloneState(state));
      if (stmt.catchClause !== undefined) {
        walkStmt(stmt.catchClause.block, cloneState(state));
      }
      if (stmt.finallyBlock !== undefined) {
        walkStmt(stmt.finallyBlock, cloneState(state));
      }
      return;
    }
    if (
      ts.isForStatement(stmt) ||
      ts.isForOfStatement(stmt) ||
      ts.isForInStatement(stmt) ||
      ts.isWhileStatement(stmt) ||
      ts.isDoStatement(stmt)
    ) {
      walkStmt(stmt.statement, cloneState(state));
    }
  };

  walkStmt(body, { statementVars: new Set(), importsVars: new Set() });
  return directReturnCount > 0 && unguardedReturnCount === 0;
}

/** @param {import("typescript/ast").Node} node */
function nodeMentionsTextInLiteral(node, needle) {
  let found = false;
  walkAst(node, (child) => {
    if (found) return;
    if (
      (ts.isStringLiteral(child) ||
        ts.isNoSubstitutionTemplateLiteral(child) ||
        ts.isTemplateHead(child) ||
        ts.isTemplateMiddle(child) ||
        ts.isTemplateTail(child)) &&
      child.text.includes(needle)
    ) {
      found = true;
    }
  });
  return found;
}

/**
 * Rule 103 — Nitro host route auth classification & private Vercel function guard.
 *
 * @param {ReturnType<typeof createSourceFileCache>} sourceFileCache
 * @param {string} [repoRoot]
 * @returns {Promise<Violation[]>}
 */
export async function checkRule103NitroHostRouteInvariants(sourceFileCache, repoRoot = REPO_ROOT) {
  /** @type {Violation[]} */
  const violations = [];
  const hostRoutesAbs = join(repoRoot, RULE103_HOST_ROUTES_FILE);
  const renderHostRoutesAbs = join(repoRoot, RULE103_RENDER_HOST_ROUTES_FILE);
  const routeHandlersAbs = join(repoRoot, RULE103_ROUTE_HANDLERS_FILE);
  const [hostRoutesRaw, renderHostRoutesRaw, routeHandlersRawMaybe] = await Promise.all([
    readFile(hostRoutesAbs, "utf8"),
    readFile(renderHostRoutesAbs, "utf8").catch(() => undefined),
    readFile(routeHandlersAbs, "utf8").catch(() => undefined),
  ]);
  const effectiveRouteHandlersAbs =
    routeHandlersRawMaybe !== undefined ? routeHandlersAbs : renderHostRoutesAbs;
  const routeHandlersRaw = routeHandlersRawMaybe ?? renderHostRoutesRaw;
  if (routeHandlersRaw === undefined) {
    throw new Error(`Rule 103 could not read ${routeHandlersAbs} or ${renderHostRoutesAbs}`);
  }
  const hostRoutesAst = sourceFileCache.getOrParse(hostRoutesAbs, hostRoutesRaw);
  const renderHostRoutesAst =
    renderHostRoutesRaw === undefined
      ? undefined
      : sourceFileCache.getOrParse(renderHostRoutesAbs, renderHostRoutesRaw);
  const routeHandlersAst = sourceFileCache.getOrParse(effectiveRouteHandlersAbs, routeHandlersRaw);

  /** @type {Map<string, import("typescript/ast").TypeLiteralNode>} */
  const declaredKinds = new Map();
  /** @type {Set<string>} */
  const vercelFunctionKinds = new Set();
  /** @type {import("typescript/ast").VariableDeclaration | undefined} */
  let classificationDecl;
  /** @type {Map<string, import("typescript/ast").Node>} */
  const hostLocalFunctions = new Map();

  const collectFunctions = (ast) => {
    walkAst(ast, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
        hostLocalFunctions.set(node.name.text, node.body);
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        const init = unwrapExpression(node.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          hostLocalFunctions.set(node.name.text, init.body);
        }
      }
    });
  };
  if (renderHostRoutesAst !== undefined) collectFunctions(renderHostRoutesAst);

  walkAst(hostRoutesAst, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      hostLocalFunctions.set(node.name.text, node.body);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const init = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        hostLocalFunctions.set(node.name.text, init.body);
      }
    }

    if (ts.isTypeAliasDeclaration(node) && node.name.text === "HostRoute") {
      const members = ts.isUnionTypeNode(node.type) ? node.type.types : [node.type];
      for (const member of members) {
        const unwrappedMember = ts.isParenthesizedTypeNode(member) ? member.type : member;
        if (!ts.isTypeLiteralNode(unwrappedMember)) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, member),
            message:
              "`HostRoute` union variants must be inline object type literals so Rule 103 can verify `kind`, `vercelFunction`, and `privateVercelFunction`.",
          });
          continue;
        }
        let kindValue;
        let hasVercelFunction = false;
        let hasPrivateVercelFunction = false;
        for (const prop of unwrappedMember.members) {
          if (prop.kind !== ts.SyntaxKind.PropertySignature) continue;
          const propName = propertyKeyOf(prop.name);
          if (propName === "kind" && prop.type && ts.isLiteralTypeNode(prop.type)) {
            if (ts.isStringLiteral(prop.type.literal)) kindValue = prop.type.literal.text;
          } else if (propName === "vercelFunction") {
            hasVercelFunction = true;
          } else if (propName === "privateVercelFunction") {
            hasPrivateVercelFunction = true;
          }
        }
        if (kindValue !== undefined) {
          declaredKinds.set(kindValue, unwrappedMember);
          if (hasVercelFunction) vercelFunctionKinds.add(kindValue);
        }
        if (hasVercelFunction && !hasPrivateVercelFunction) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, unwrappedMember),
            message: `HostRoute variant "${kindValue ?? "<unknown>"}" declares \`vercelFunction\` without \`privateVercelFunction\`. Every Vercel-function host route must wire \`privateVercelFunction\` so \`rejectUnlessPrivateFunction\` enforces private-function invocation on Vercel.`,
          });
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "HOST_ROUTE_AUTH_CLASSIFICATION"
    ) {
      classificationDecl = node;
    } else if (
      ts.isObjectLiteralExpression(node) &&
      objectLiteralHasDirectProperty(node, "vercelFunction") &&
      !objectLiteralWiresProperty(node, "privateVercelFunction")
    ) {
      violations.push({
        rule: 103,
        file: RULE103_HOST_ROUTES_FILE,
        line: lineOf(hostRoutesAst, node),
        message:
          "Route object literal sets `vercelFunction` without wiring `privateVercelFunction`. Wire `privateVercelFunction` on every Vercel-function route so `rejectUnlessPrivateFunction` guards it on Vercel.",
      });
    }
  });

  if (declaredKinds.size === 0) {
    violations.push({
      rule: 103,
      file: RULE103_HOST_ROUTES_FILE,
      message:
        "Could not find any `HostRoute` union variants with string-literal `kind` fields in `host-routes.ts`.",
    });
  }

  if (classificationDecl === undefined || classificationDecl.initializer === undefined) {
    violations.push({
      rule: 103,
      file: RULE103_HOST_ROUTES_FILE,
      message:
        'Missing `HOST_ROUTE_AUTH_CLASSIFICATION` map in `host-routes.ts`. Classify every `HostRoute["kind"]` explicitly.',
    });
  } else {
    const init = unwrapExpression(classificationDecl.initializer);
    if (!ts.isObjectLiteralExpression(init)) {
      violations.push({
        rule: 103,
        file: RULE103_HOST_ROUTES_FILE,
        line: lineOf(hostRoutesAst, classificationDecl),
        message:
          '`HOST_ROUTE_AUTH_CLASSIFICATION` must be an object literal mapping every `HostRoute["kind"]` to a `HostRouteAuthPolicy`.',
      });
    } else {
      /** @type {Set<string>} */
      const classifiedKinds = new Set();
      for (const prop of init.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = propertyKeyOf(prop.name);
        const value = unwrapExpression(prop.initializer);
        if (
          key !== undefined &&
          (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) &&
          value.text.length > 0
        ) {
          classifiedKinds.add(key);
        }
      }
      for (const kind of declaredKinds.keys()) {
        if (!classifiedKinds.has(kind)) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, classificationDecl),
            message: `\`HOST_ROUTE_AUTH_CLASSIFICATION\` is missing an auth classification for \`HostRoute["kind"]\` "${kind}".`,
          });
        }
      }
      for (const key of classifiedKinds) {
        if (!declaredKinds.has(key)) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, classificationDecl),
            message: `\`HOST_ROUTE_AUTH_CLASSIFICATION\` contains unknown \`HostRoute["kind"]\` "${key}".`,
          });
        }
      }
    }
  }

  const RENDERER_CALL_NAMES = new Set([
    "renderHostHandler",
    "renderPrivateFunctionHandler",
    "renderWorkflowFileHandler",
  ]);
  /** @type {Set<import("typescript/ast").CallExpression>} */
  const flaggedRenderCalls = new Set();

  /**
   * @param {import("typescript/ast").Node[]} roots
   * @param {string} contextLabel
   */
  const collectAndVerifyRendererCalls = (roots, contextLabel) => {
    let rendererCallCount = 0;
    /** @type {Set<string>} */
    const visitedFns = new Set();
    /** @param {import("typescript/ast").Node} root */
    const scan = (root) => {
      walkAst(root, (child) => {
        if (!ts.isCallExpression(child) || !ts.isIdentifier(child.expression)) return;
        const callee = child.expression.text;
        if (RENDERER_CALL_NAMES.has(callee)) {
          rendererCallCount += 1;
          const arg0 = child.arguments[0];
          const unwrappedArg = arg0 !== undefined ? unwrapExpression(arg0) : undefined;
          if (
            unwrappedArg === undefined ||
            !ts.isObjectLiteralExpression(unwrappedArg) ||
            !objectLiteralWiresProperty(unwrappedArg, "privateVercelFunction")
          ) {
            if (!flaggedRenderCalls.has(child)) {
              flaggedRenderCalls.add(child);
              violations.push({
                rule: 103,
                file: RULE103_HOST_ROUTES_FILE,
                line: lineOf(hostRoutesAst, child),
                message: `\`${callee}\` call for ${contextLabel} does not forward \`privateVercelFunction\`. Forward \`privateVercelFunction: route.privateVercelFunction\` on every Vercel-function route.`,
              });
            }
          }
          return;
        }
        if (hostLocalFunctions.has(callee) && !visitedFns.has(callee)) {
          visitedFns.add(callee);
          scan(hostLocalFunctions.get(callee));
        }
      });
    };
    for (const root of roots) scan(root);
    return rendererCallCount;
  };

  if (vercelFunctionKinds.size > 0) {
    const renderHostRoutesBody =
      hostLocalFunctions.get("renderDirectRoutesModule") ??
      hostLocalFunctions.get("renderDirectRouteTable") ??
      hostLocalFunctions.get("renderHostRoutes");
    if (renderHostRoutesBody === undefined) {
      violations.push({
        rule: 103,
        file: RULE103_HOST_ROUTES_FILE,
        message:
          "Missing `renderHostRoutes` in `host-routes.ts`; Rule 103 requires verifying that Vercel-function routes forward `privateVercelFunction` to their handler renderer.",
      });
    } else {
      /** @type {Map<string, import("typescript/ast").Statement[]>} */
      const kindCases = new Map();
      walkAst(renderHostRoutesBody, (node) => {
        if (!ts.isSwitchStatement(node)) return;
        const clauses = node.caseBlock.clauses;
        /** @type {string[]} */
        let pendingKinds = [];
        for (const clause of clauses) {
          if (ts.isCaseClause(clause)) {
            const expr = unwrapExpression(clause.expression);
            if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
              pendingKinds.push(expr.text);
            }
          } else {
            pendingKinds = [];
          }
          if (clause.statements.length > 0 && pendingKinds.length > 0) {
            for (const kind of pendingKinds) {
              kindCases.set(kind, [...clause.statements]);
            }
            pendingKinds = [];
          }
        }
      });

      for (const kind of vercelFunctionKinds) {
        const stmts = kindCases.get(kind);
        if (stmts === undefined) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, renderHostRoutesBody),
            message: `\`renderHostRoutes\` is missing a \`case "${kind}"\` branch that forwards \`privateVercelFunction\` for Vercel-function route "${kind}".`,
          });
          continue;
        }
        const callCount = collectAndVerifyRendererCalls(stmts, `Vercel-function route "${kind}"`);
        if (callCount === 0) {
          violations.push({
            rule: 103,
            file: RULE103_HOST_ROUTES_FILE,
            line: lineOf(hostRoutesAst, stmts[0]),
            message: `\`renderHostRoutes\` branch for Vercel-function route "${kind}" does not call \`renderHostHandler\` or \`renderWorkflowFileHandler\` with \`privateVercelFunction\`.`,
          });
        }
      }
    }

    const writeWorkflowBody = hostLocalFunctions.get("writeWorkflowFileHandler");
    if (writeWorkflowBody !== undefined) {
      collectAndVerifyRendererCalls([writeWorkflowBody], "`writeWorkflowFileHandler`");
    }
  }

  /** @type {Map<string, import("typescript/ast").Node>} */
  const routeHandlerTypeDecls = new Map();
  /** @type {Array<{ name: string; parameters: readonly import("typescript/ast").ParameterDeclaration[]; body: import("typescript/ast").Node; node: import("typescript/ast").Node }>} */
  const candidateRouteFunctions = [];

  walkAst(routeHandlersAst, (node) => {
    if (ts.isTypeAliasDeclaration(node)) {
      routeHandlerTypeDecls.set(node.name.text, node.type);
    } else if (ts.isInterfaceDeclaration(node)) {
      routeHandlerTypeDecls.set(node.name.text, node);
    } else if (
      ts.isFunctionDeclaration(node) &&
      node.name !== undefined &&
      node.body !== undefined
    ) {
      candidateRouteFunctions.push({
        name: node.name.text,
        parameters: node.parameters,
        body: node.body,
        node,
      });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const init = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        candidateRouteFunctions.push({
          name: node.name.text,
          parameters: init.parameters,
          body: init.body,
          node,
        });
      }
    }
  });

  /** @type {Set<string>} */
  const guardHelperNames = new Set();
  /** @type {typeof candidateRouteFunctions} */
  const privateFunctionRenderers = [];

  for (const fn of candidateRouteFunctions) {
    const acceptsPrivateVercelFunction = fn.parameters.some((param) =>
      paramAcceptsPrivateVercelFunction(param, routeHandlerTypeDecls),
    );
    if (!acceptsPrivateVercelFunction) continue;
    if (nodeMentionsTextInLiteral(fn.body, "rejectUnlessPrivateFunction(")) {
      guardHelperNames.add(fn.name);
    } else {
      privateFunctionRenderers.push(fn);
    }
  }

  if (guardHelperNames.size === 0) {
    violations.push({
      rule: 103,
      file: RULE103_ROUTE_HANDLERS_FILE,
      message:
        "`route-handlers.ts` must emit a `rejectUnlessPrivateFunction(...)` guard when `privateVercelFunction` is set.",
    });
  }

  for (const fn of privateFunctionRenderers) {
    if (!checkRendererGuardPaths(fn.body, guardHelperNames)) {
      violations.push({
        rule: 103,
        file: RULE103_ROUTE_HANDLERS_FILE,
        line: lineOf(routeHandlersAst, fn.node),
        message: `\`${fn.name}\` accepts \`privateVercelFunction\` but does not invoke the \`rejectUnlessPrivateFunction\` guard across all rendered handler paths.`,
      });
    }
  }

  return violations;
}

/**
 * @param {Map<string, number>} current
 * @param {Record<string, number>} baseline
 */
function diffCounts(current, baseline) {
  /** @type {{ file: string; was: number; now: number }[]} */
  const additions = [];
  for (const [file, now] of current) {
    const was = baseline[file] ?? 0;
    if (now > was) additions.push({ file, was, now });
  }
  return additions;
}

// ---------- Entry point ----------

async function main() {
  using api = new API();
  const sourceFileCache = createSourceFileCache(api);
  const [inlineFactTypes, baselineRaw, workspacePackageDirs] = await Promise.all([
    loadInlineFactTypes(),
    readFile(BASELINE_PATH, "utf8"),
    readPnpmWorkspacePackageDirs(),
    syncExtensions(),
  ]);
  const baseline = JSON.parse(baselineRaw);

  // Run the two isolated `ts.Program` checker passes in parallel worker threads
  // while the main thread scans the workspace and runs metadata rules.
  const publicExportsPromise = runGuardWorker("public-exports");
  const commentsPromise = runGuardWorker("comment-policy");

  /** @type {Violation[]} */
  const violations = [];
  const state = {
    violations,
    rule13: { baseline: baseline.rule13_spreadTernaryByFile, current: new Map() },
    rule19: {
      allowlist: new Set(baseline.rule19_asyncLocalStorageAllowlist),
      current: new Set(),
      lines: new Map(),
    },
    rule21Allowlist: new Set(baseline.rule21_authoredNameAllowlist ?? []),
    rule23: { baseline: baseline.rule23_unknownCastByFile, current: new Map() },
    rule25: {
      allowlist: new Set(baseline.rule25_installRuntimeArtifactsAllowlist),
      new: new Map(),
    },
    rule45Allowlist: new Set(baseline.rule45_providedToolPrivateImportAllowlist),
    rule51: { current: /** @type {Map<string, number>} */ (new Map()), violations },
    rule59Allowlist: new Set(baseline.rule59_nitroVirtualIdAllowlist),
    rule66: {
      baseline: baseline.rule66_workflowStepImportsByFile ?? {},
      current: /** @type {Map<string, number>} */ (new Map()),
    },
    rule90: {
      internalBaseline: baseline.rule90_internalInboundByDomain ?? {},
      internalInboundByDomain: /** @type {Map<string, number>} */ (new Map()),
      tuiBaseline: baseline.rule90_tuiOutboundByFile ?? {},
      tuiOutboundByFile: /** @type {Map<string, number>} */ (new Map()),
      tuiSetupCliBaseline: baseline.rule90_tuiSetupCliOutboundByFile ?? {},
      tuiSetupCliOutboundByFile: /** @type {Map<string, number>} */ (new Map()),
    },
    rule94: {
      baseline: baseline.rule94_ambientContextByFile ?? {},
      ambientContextByFile: /** @type {Map<string, number>} */ (new Map()),
    },
    rule101: {
      baseline: baseline.rule101_runtimeValueSccs ?? [],
      edgesByFile: /** @type {Map<string, Set<string>>} */ (new Map()),
    },
    symlinks: /** @type {string[]} */ ([]),
  };

  await scanRepo(state, sourceFileCache, inlineFactTypes);

  // Rule 9
  for (const file of state.symlinks) {
    violations.push({
      rule: 9,
      file,
      message: `symlink detected. Symlinks are forbidden — they are too unpredictable for a framework to rely on. Replace it with a real file or a small loader that references the canonical location.`,
    });
  }

  // Rule 13
  for (const { file, was, now } of diffCounts(state.rule13.current, state.rule13.baseline)) {
    violations.push({
      rule: 13,
      file,
      message: `${now} spread-ternary object composition${now === 1 ? "" : "s"} detected (baseline: ${was}). Replace \`...(cond ? {} : { key: value })\` with explicit assignment: declare the object, then \`if (cond) obj.key = value;\` (or use the conditional form for the *value* not the spread).`,
    });
  }

  // Rule 19
  for (const file of state.rule19.current) {
    if (state.rule19.allowlist.has(file)) continue;
    violations.push({
      rule: 19,
      file,
      line: state.rule19.lines.get(file),
      message: `Direct \`node:async_hooks\` or \`new AsyncLocalStorage()\` usage outside the allowlist. All ambient runtime state must flow through the unified EveContext (\`#context/container.js\`). If you genuinely need a new ALS, justify it in code review and add this file to scripts/guard-invariants-baseline.json under "rule19_asyncLocalStorageAllowlist".`,
    });
  }

  // Rule 23
  for (const { file, was, now } of diffCounts(state.rule23.current, state.rule23.baseline)) {
    violations.push({
      rule: 23,
      file,
      message: `${now} \`as unknown as T\` cast${now === 1 ? "" : "s"} detected (baseline: ${was}). Avoid double casts through \`unknown\` — they hide real type errors. Try a direct \`as T\`, fix the source type, or thread a properly typed parameter through. To lower the baseline after a cleanup, regenerate the baseline file. The baseline may shrink, never grow.`,
    });
  }

  // Rule 25
  for (const [file, count] of state.rule25.new) {
    violations.push({
      rule: 25,
      file,
      message: `${count} call${count === 1 ? "" : "s"} to install/reset/clear runtime-session helpers. Tests must scope runtime state through createTestRuntime().run(fn) / runAsSession(init, fn) / withRuntimeSession(...). Direct calls mutate the process-default RuntimeSession and leak state across tests.`,
    });
  }

  // Rule 51 baseline ratchet
  const rule51Baseline = baseline.rule51_factBuildersByFile ?? {};
  for (const file of new Set([...state.rule51.current.keys(), ...Object.keys(rule51Baseline)])) {
    const now = state.rule51.current.get(file) ?? 0;
    const was = rule51Baseline[file] ?? 0;
    if (now === was) continue;
    violations.push({
      rule: 51,
      file,
      message:
        now > was
          ? `builds session facts in ${now} place${now === 1 ? "" : "s"} (baseline: ${was}). Only the kernel (\`harness/session-machine/\`, \`harness/hitl/\`) builds facts: return them from a transition and commit what it returns. A relay payload uses \`relayEvent\`.`
          : `builds session facts in ${now} place${now === 1 ? "" : "s"}, fewer than its baseline (${was}). Lower \`rule51_factBuildersByFile\` in scripts/guard-invariants-baseline.json.`,
    });
  }

  // Rule 66 step-body baseline ratchet
  for (const { file, was, now } of diffCounts(state.rule66.current, state.rule66.baseline)) {
    violations.push({
      rule: 66,
      file,
      message: `has ${now} \`#hosts/workflow/*\` import${now === 1 ? "" : "s"} in a host-neutral/local file (baseline: ${was}). Route Workflow access through host ports rather than adding new \`#hosts/workflow/*\` imports.`,
    });
  }

  // Rule 90 shrink-only ratchets (#internal/* inbound by domain & cli/dev/tui outbound)
  for (const { file, was, now } of diffCounts(
    state.rule90.internalInboundByDomain,
    state.rule90.internalBaseline,
  )) {
    violations.push({
      rule: 90,
      file,
      message: `domain has ${now} production file${now === 1 ? "" : "s"} importing \`#internal/*\` (baseline: ${was}). Avoid adding new dependencies on \`packages/eve/src/internal/\`; move shared contracts to their owning domain.`,
    });
  }
  for (const { file, was, now } of diffCounts(
    state.rule90.tuiOutboundByFile,
    state.rule90.tuiBaseline,
  )) {
    violations.push({
      rule: 90,
      file,
      message: `TUI module has ${now} \`#setup/flows/*\` / \`#internal/*\` import${now === 1 ? "" : "s"} (baseline: ${was}). Keep \`cli/dev/tui/\` isolated behind CLI/controller seams.`,
    });
  }
  for (const { file, was, now } of diffCounts(
    state.rule90.tuiSetupCliOutboundByFile,
    state.rule90.tuiSetupCliBaseline,
  )) {
    violations.push({
      rule: 90,
      file,
      message: `TUI module has ${now} non-flow \`#setup/*\` / \`#cli/commands/*\` / non-TUI \`#cli/dev/*\` import${now === 1 ? "" : "s"} (baseline: ${was}). Keep \`cli/dev/tui/\` isolated behind CLI/controller seams.`,
    });
  }

  // Rule 101 shrink-only Tarjan runtime value-import SCCs
  checkRule101RuntimeValueSccs(state.rule101.edgesByFile, state.rule101.baseline, violations);

  // Rule 94 shrink-only ratchet (ambient ALS context reads/scopes)
  for (const { file, was, now } of diffCounts(
    state.rule94.ambientContextByFile,
    state.rule94.baseline,
  )) {
    violations.push({
      rule: 94,
      file,
      message: `has ${now} ambient ALS context call${now === 1 ? "" : "s"} (\`loadContext\`, \`contextStorage.getStore\`, \`withContextScopeValue\`, \`contextScopeValue\`, \`activeAlsContext\`, \`readActiveContextKey\`, \`updateActiveVirtualContext\`) (baseline: ${was}). Thread an explicit \`ctx\` / \`ContextReader\` parameter instead.`,
    });
  }

  const workspacePackageNames = await readWorkspacePackageNames(workspacePackageDirs);
  const [
    rule29,
    rule30,
    rule32,
    rule38,
    rule65,
    rule69,
    rule85,
    rule93,
    rule103,
    publicExportIssues,
    commentIssues,
  ] = await Promise.all([
    checkRule29ChangesetPackageNames(workspacePackageNames),
    checkRule30VendorPolicyAndNoShadowTree(),
    checkRule32ResearchFrontmatter(),
    checkRule38NoNestedEveBuild(workspacePackageDirs),
    checkRule65(sourceFileCache),
    checkRule69WorkspacePackagesNotFromRegistry(workspacePackageNames),
    checkRule85PackageArtifactsDependencies(),
    checkRule93PackagingAndCiIntegrity(new Set(baseline.rule93_unexportedPublicFiles ?? [])),
    checkRule103NitroHostRouteInvariants(sourceFileCache),
    publicExportsPromise,
    commentsPromise,
  ]);

  violations.push(
    ...rule29,
    ...rule30,
    ...rule32,
    ...rule38,
    ...rule65,
    ...rule69,
    ...rule85,
    ...rule93,
    ...rule103,
    ...commentIssues,
  );

  for (const issue of publicExportIssues) {
    violations.push({ rule: 55, ...issue });
  }

  if (violations.length === 0) {
    process.stdout.write("[eve:guard:invariants] ok — all mechanical lints passed.\n");
    return;
  }

  process.stderr.write(
    `[eve:guard:invariants] FAIL: ${violations.length} violation${violations.length === 1 ? "" : "s"} of framework mechanical rules.\n\n`,
  );
  printViolations(violations);
  process.stderr.write(
    `\nEach rule above enforces a framework invariant. The header comment in scripts/guard-invariants.mjs explains the rationale for each rule ID. Fix the violation, or — if the failure is for a baselined rule and you have a deliberate reduction — update scripts/guard-invariants-baseline.json (counts and allowlists may shrink, never grow).\n`,
  );
  process.exitCode = 1;
}

function isDirectMainEntry() {
  if (process.argv[1] === undefined) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === selfPath;
  }
}

if (isDirectMainEntry()) {
  await main();
}

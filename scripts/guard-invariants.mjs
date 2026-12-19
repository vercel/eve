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
 *   rule 19 — No `new AsyncLocalStorage()` outside the allowlisted
 *             files. All ambient runtime state flows through a single
 *             `EveContext`.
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
 *   rule 30 — The compiled-vendor pipeline (`scripts/vendor-compiled/**`)
 *             must not write a per-package `package.json` into a vendored
 *             output directory. Such a file creates a package scope that
 *             shadows eve's `#compiled/*` imports map, so a cross-package
 *             `#compiled/<pkg>` reference inside one vendored `.d.ts`
 *             (e.g. `@workflow/core` → `@workflow/world` → `zod`) silently
 *             degrades to `any` under `skipLibCheck`. The bundled ESM
 *             inherits `"type": "module"` from eve's root package.json, so
 *             no per-package file is needed. See `prepareCompiledModule`.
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
 *             Only `execution/session/program.ts` sends the caller's reply,
 *             after the turn loop returns, and `execution/session/finalization.ts`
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
 *   rule 66 — The host-neutral core doesn't import Workflow: the session
 *             loop (`execution/session/{program,turn,active-turn,state-cursor,
 *             input-queue,next-input}.ts`), the turn step, owner boot,
 *             checkpoint and step entry (`execution/session/{turn-step,
 *             owner-boot,checkpoint,step-state-delta}.ts`), the inbox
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
 *   rule 83 — `harness/` stays below the runtime/host layers: its value imports
 *             cannot reach `execution/`, `internal/`, `runtime/`, or `hosts/`.
 *   rule 84 — Peer host isolation: `hosts/workflow/` cannot import `hosts/local/`
 *             or `hosts/fenced/`, and `hosts/fenced/` cannot import
 *             `hosts/workflow/`, `hosts/local/`, or `embed/`.
 *   rule 85 — Every publishable package under `packages/` must be declared as a
 *             `"workspace:*"` `devDependency` of `apps/package-artifacts/package.json`
 *             so Vercel affected-project builds trigger `eve-pkg` deployments.
 *   rule 86 — `context/` core purity: value imports leaving `packages/eve/src/context/`
 *             stay within core-safe domains (`context/`, `shared/`, `protocol/`,
 *             `approval/`, `kernel/`, `harness/`, `definitions/`, `execution/core/`,
 *             `#compiled/`, and external packages).
 *   rule 87 — Extended leaf isolation: `acp/`, `source-change/`, `setup/`,
 *             `memory/`, and `framework/` are leaf domains reachable only from
 *             their declared callers and exact allowlisted integration edges.
 *   rule 88 — `discover -> runtime -> compiler` DAG: production code in
 *             `discover/` and `runtime/` cannot import `#compiler/` (except the
 *             single lazy `compiled-session-agent.ts` bridge).
 *   rule 89 — `execution/core/` directional guard: value imports inside
 *             `execution/core/` cannot reach `hosts/workflow/`, `internal/`,
 *             `cli/`, `setup/`, `channels/`, `sandbox/`, or `execution/session/`.
 *   rule 90 — Shrink-only ratchets on `#internal/*` inbound file counts per
 *             domain and `cli/dev/tui/**` outbound `#setup/flows/*` / `#internal/*`
 *             imports.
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
 *             `contextScopeValue()`) in production `packages/eve/src/` files.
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
 *   rule 96 — Single source of truth for extension tool and skill catalogs:
 *             extension instructions under `packages/eve-<name>/extension/instructions*`
 *             (and local `extension/lib/` helpers directly value-imported by
 *             TypeScript instruction files) must not enumerate registered tools
 *             or non-deferred skills of that extension. The session's active
 *             tool list, eve's catalog announcement, and `Available skills` are
 *             the source of truth. Existing counts are ratcheted shrink-only
 *             under `rule96_extensionInstructionCatalogByFile`.
 *
 * Baselines for rules with pre-existing violations live in
 * `guard-invariants-baseline.json`. Counts and allowlists in that file
 * may only shrink (as offenders are removed) — they may never grow.
 * Rules 67 and 68 have no baseline.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { glob, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { load as loadYaml } from "js-yaml";
import { publishablePackages } from "../apps/package-artifacts/lib/package.mjs";
import { parseSummary } from "./changeset-format.mjs";
import { builtInExtensions, syncExtensions } from "../packages/eve/scripts/sync-extensions.mjs";
import { createSourceFileCache, ts } from "./guard-ast.mjs";
import { runSyntaxRules } from "./guard-syntax-rules.mjs";

const execFileAsync = promisify(execFile);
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
      if (NODE_BUILTINS.has(specifier) || specifier.startsWith("node:")) {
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

// ---------- Rule 30: vendored compiled output has no per-package package.json ----------

const VENDOR_COMPILED_DIR = "packages/eve/scripts/vendor-compiled";
const COMPILED_PACKAGE_JSON_WRITE_RE =
  /(?:writeFile|copyFile)\s*\(\s*join\([^)]*["']package\.json["']/;

/** @returns {Promise<Violation[]>} */
async function checkRule30VendoredCompiledPackageJson() {
  /** @type {Violation[]} */
  const violations = [];
  const files = await collectFilesUnder(join(REPO_ROOT, VENDOR_COMPILED_DIR));
  for (const { absPath, posix } of files) {
    if (!absPath.endsWith(".mjs")) continue;
    const content = await readFile(absPath, "utf8");
    if (COMPILED_PACKAGE_JSON_WRITE_RE.test(content)) {
      violations.push({
        rule: 30,
        file: posix,
        message:
          'vendored-compile pipeline writes a package.json into the compiled output. Remove it: a per-package package.json creates a scope that shadows eve\'s `#compiled/*` imports map, so cross-package vendored type references (e.g. @workflow/core -> @workflow/world -> zod) silently resolve to `any` under skipLibCheck. The bundled ESM inherits `"type": "module"` from eve\'s root package.json, so no per-package file is needed.',
      });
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
  const ciCompiledCacheSteps = [];
  for (const [jobName, job] of Object.entries(ciYaml?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      const uses = typeof step?.uses === "string" ? step.uses : "";
      const rawPath = typeof step?.with?.path === "string" ? step.with.path : "";
      if (!uses.startsWith("actions/cache") || !rawPath.includes(".generated/compiled")) continue;
      const label = `${jobName} / ${step?.name ?? uses}`;
      const paths = new Set(
        rawPath
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean),
      );
      ciCompiledCacheSteps.push({
        label,
        key: typeof step?.with?.key === "string" ? step.with.key : "",
        paths,
      });
    }
  }
  const ciHashCacheSteps = ciCompiledCacheSteps.filter((step) => step.key.includes("hashFiles("));

  if (extEntries.length > 0 && ciCompiledCacheSteps.length === 0) {
    violations.push({
      rule: 93,
      file: ".github/workflows/ci.yml",
      message: "missing compiled eve assets cache step covering built-in extensions.",
    });
  }
  if (extEntries.length > 0 && ciHashCacheSteps.length === 0) {
    violations.push({
      rule: 93,
      file: ".github/workflows/ci.yml",
      message: "missing compiled eve assets cache key hashing built-in extension sources.",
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
    for (const step of ciCompiledCacheSteps) {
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

// ---------- Rule 96: extension instructions do not duplicate tool/skill catalogs ----------

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_SPAN_RE = /`([^`\r\n]+)`/g;

/**
 * Extracts backticked standalone registered tool or skill names from prose.
 *
 * @param {string} text
 * @param {ReadonlySet<string>} registeredNames
 * @param {Set<string>} matched
 */
function collectCatalogReferences(text, registeredNames, matched) {
  const stripped = text.replace(FENCED_CODE_BLOCK_RE, "");
  for (const match of stripped.matchAll(INLINE_CODE_SPAN_RE)) {
    const raw = match[1]?.trim();
    if (!raw || /\s/.test(raw)) continue;
    const cleaned = raw.replace(/\(\)$/, "");
    const bare = cleaned.includes("__") ? cleaned.slice(cleaned.lastIndexOf("__") + 2) : cleaned;
    if (registeredNames.has(bare)) matched.add(bare);
  }
}

/**
 * Extracts text from string and template literals in a TypeScript file (skipping
 * comments, imports, exports, and code identifiers) and collects catalog references.
 *
 * @param {import("typescript").SourceFile} sourceFile
 * @param {ReadonlySet<string>} registeredNames
 * @returns {string[]}
 */
function findCatalogReferencesInTs(sourceFile, registeredNames) {
  /** @type {Set<string>} */
  const matched = new Set();

  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      collectCatalogReferences(node.text, registeredNames, matched);
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return [...matched].sort();
}

/**
 * Whether a TypeScript skill module marks itself `deferred: true`.
 *
 * @param {import("typescript").SourceFile} sourceFile
 * @returns {boolean}
 */
function hasDeferredTrueProperty(sourceFile) {
  let found = false;
  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    if (found) return;
    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && node.name.text === "deferred") ||
        (ts.isStringLiteral(node.name) && node.name.text === "deferred")) &&
      node.initializer.kind === ts.SyntaxKind.TrueKeyword
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * Resolves a relative specifier from `fromFile` to an existing `.ts` file inside `libDir`.
 *
 * @param {string} fromFile
 * @param {string} specifier
 * @param {string} libDir
 * @returns {string | undefined}
 */
function resolveLocalLibModule(fromFile, specifier, libDir) {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (!candidate.startsWith(`${libDir}${sep}`)) continue;
    if (candidate.endsWith(".ts") && !candidate.endsWith(".d.ts") && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Rule 96 — Single source of truth for extension tool and skill catalogs.
 *
 * Scans `packages/eve-<name>/extension/instructions*` (and local `extension/lib/`
 * helpers directly value-imported by TypeScript instruction files) for
 * backticked mentions of tools or non-deferred skills registered by the same
 * extension.
 *
 * @param {ReturnType<typeof createSourceFileCache>} sourceFileCache
 * @param {Record<string, number>} [baselineMap]
 * @param {string} [repoRoot]
 * @returns {Promise<Violation[]>}
 */
export async function checkRule96ExtensionInstructionCatalog(
  sourceFileCache,
  baselineMap = {},
  repoRoot = REPO_ROOT,
) {
  /** @type {Violation[]} */
  const violations = [];
  const packagesDir = join(repoRoot, "packages");
  let packageEntries;
  try {
    packageEntries = await readdir(packagesDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return violations;
    }
    throw error;
  }

  for (const pkgEntry of packageEntries) {
    if (!pkgEntry.isDirectory() || !pkgEntry.name.startsWith("eve-")) continue;
    const extDir = join(packagesDir, pkgEntry.name, "extension");
    if (!existsSync(extDir)) continue;

    /** @type {Set<string>} */
    const registeredNames = new Set();

    const toolsDir = join(extDir, "tools");
    if (existsSync(toolsDir)) {
      for (const entry of await readdir(toolsDir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".ts") ||
          entry.name.endsWith(".test.ts") ||
          entry.name.endsWith(".d.ts")
        ) {
          continue;
        }
        registeredNames.add(entry.name.slice(0, -3));
      }
    }

    const skillsDir = join(extDir, "skills");
    if (existsSync(skillsDir)) {
      for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const skillMdPath = join(skillsDir, entry.name, "SKILL.md");
          if (!existsSync(skillMdPath)) continue;
          const content = await readFile(skillMdPath, "utf8");
          let deferred = false;
          try {
            const fm = readFrontmatter(content);
            deferred =
              fm !== null && typeof fm === "object" && "deferred" in fm && fm.deferred === true;
          } catch {
            deferred = false;
          }
          if (!deferred) registeredNames.add(entry.name);
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".d.ts")
        ) {
          const absPath = join(skillsDir, entry.name);
          const cached = sourceFileCache.get(absPath);
          const sf =
            cached !== undefined
              ? cached
              : sourceFileCache.getOrParse(absPath, await readFile(absPath, "utf8"));
          if (!hasDeferredTrueProperty(sf)) registeredNames.add(entry.name.slice(0, -3));
        }
      }
    }

    if (registeredNames.size === 0) continue;

    /** @type {Set<string>} */
    const instructionFiles = new Set();
    for (const rootFile of ["instructions.md", "instructions.ts"]) {
      const candidate = join(extDir, rootFile);
      if (existsSync(candidate)) instructionFiles.add(candidate);
    }
    const instDir = join(extDir, "instructions");
    if (existsSync(instDir)) {
      for (const entry of await readdir(instDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (
          entry.name.endsWith(".md") ||
          (entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".test.ts") &&
            !entry.name.endsWith(".d.ts"))
        ) {
          instructionFiles.add(join(instDir, entry.name));
        }
      }
    }

    const libDir = join(extDir, "lib");
    /** @type {Set<string>} */
    const scanFiles = new Set(instructionFiles);
    for (const absPath of instructionFiles) {
      if (!absPath.endsWith(".ts")) continue;
      const cached = sourceFileCache.get(absPath);
      const sf =
        cached !== undefined
          ? cached
          : sourceFileCache.getOrParse(absPath, await readFile(absPath, "utf8"));
      for (const imp of sourceFileCache.getImports(sf).imports) {
        if (imp.isTypeOnly) continue;
        const target = resolveLocalLibModule(absPath, imp.specifier, libDir);
        if (target !== undefined) scanFiles.add(target);
      }
    }

    for (const absPath of [...scanFiles].sort()) {
      const posix = toPosix(relative(repoRoot, absPath));
      /** @type {string[]} */
      let matched;
      if (absPath.endsWith(".md")) {
        const content = await readFile(absPath, "utf8");
        /** @type {Set<string>} */
        const found = new Set();
        collectCatalogReferences(content, registeredNames, found);
        matched = [...found].sort();
      } else {
        const cached = sourceFileCache.get(absPath);
        const sf =
          cached !== undefined
            ? cached
            : sourceFileCache.getOrParse(absPath, await readFile(absPath, "utf8"));
        matched = findCatalogReferencesInTs(sf, registeredNames);
      }
      const now = matched.length;
      const was = baselineMap[posix] ?? 0;
      if (now > was) {
        violations.push({
          rule: 96,
          file: posix,
          message: `enumerates ${now} registered extension tool/skill name${now === 1 ? "" : "s"} (${matched.join(", ")}) in instruction prose (baseline: ${was}). Single source of truth: the session's active tool list, eve's catalog announcement, and Available skills already advertise tools and non-deferred skills. Keep extension instructions to behavioral guidance and runtime configuration not in the catalog, and never raise \`rule96_extensionInstructionCatalogByFile\`.`,
        });
      }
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
  const sourceFileCache = createSourceFileCache();
  const eveDir = join(REPO_ROOT, "packages/eve");
  const [inlineFactTypes, baselineRaw, workspacePackageDirs] = await Promise.all([
    loadInlineFactTypes(),
    readFile(BASELINE_PATH, "utf8"),
    readPnpmWorkspacePackageDirs(),
    syncExtensions(),
    execFileAsync(process.execPath, [join(eveDir, "scripts/vendor-compiled.mjs")], {
      cwd: eveDir,
    }),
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
    },
    rule94: {
      baseline: baseline.rule94_ambientContextByFile ?? {},
      ambientContextByFile: /** @type {Map<string, number>} */ (new Map()),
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
      message: `\`new AsyncLocalStorage()\` outside the allowlist. All ambient runtime state must flow through the unified EveContext (one AsyncLocalStorage). If you genuinely need a new ALS, justify it in code review and add this file to scripts/guard-invariants-baseline.json under "rule19_asyncLocalStorageAllowlist".`,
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

  // Rule 94 shrink-only ratchet (ambient ALS context reads/scopes)
  for (const { file, was, now } of diffCounts(
    state.rule94.ambientContextByFile,
    state.rule94.baseline,
  )) {
    violations.push({
      rule: 94,
      file,
      message: `has ${now} ambient ALS context call${now === 1 ? "" : "s"} (\`loadContext\`, \`contextStorage.getStore\`, \`withContextScopeValue\`, \`contextScopeValue\`) (baseline: ${was}). Thread an explicit \`ctx\` / \`ContextReader\` parameter instead.`,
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
    rule96,
    publicExportIssues,
    commentIssues,
  ] = await Promise.all([
    checkRule29ChangesetPackageNames(workspacePackageNames),
    checkRule30VendoredCompiledPackageJson(),
    checkRule32ResearchFrontmatter(),
    checkRule38NoNestedEveBuild(workspacePackageDirs),
    checkRule65(sourceFileCache),
    checkRule69WorkspacePackagesNotFromRegistry(workspacePackageNames),
    checkRule85PackageArtifactsDependencies(),
    checkRule93PackagingAndCiIntegrity(new Set(baseline.rule93_unexportedPublicFiles ?? [])),
    checkRule96ExtensionInstructionCatalog(
      sourceFileCache,
      baseline.rule96_extensionInstructionCatalogByFile ?? {},
    ),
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
    ...rule96,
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
  process.exit(1);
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

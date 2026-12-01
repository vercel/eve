#!/usr/bin/env node
/**
 * Mechanical enforcement of framework code invariants.
 *
 * Several framework invariants can be checked mechanically. Each one gets a
 * dedicated rule, and every violation message explains *why* the invariant
 * exists and how to fix it, so contributors can self-correct without needing a
 * reviewer to re-explain the rule. The numeric rule IDs below are stable
 * identifiers for these lints, tied to the underlying invariant.
 *
 *   rule 9  — No symlinks anywhere in the repo. Symlinks are too unpredictable
 *             for a framework to rely on; use a real file or a small loader.
 *   rule 13 — No spread-ternary object composition (`...(c ? {} : { k: v })`);
 *             declare the object, then assign optional keys.
 *   rule 19 — No `new AsyncLocalStorage()` outside the allowlisted files. All
 *             ambient runtime state flows through a single `EveContext`.
 *   rule 21 — No authored `name:` (or `id:`, for evals) on `defineAgent`,
 *             `defineEval`, `defineMcpClientConnection`, `defineSandbox`,
 *             `defineSchedule`, `defineSkill`, or `defineTool` calls inside
 *             authored `agent/**` and `evals/**` trees. Identity is derived from
 *             the file path (or, for the root agent, the package name); an
 *             authored field is a second source of truth that can drift.
 *   rule 23 — No new `as unknown as T` double casts (ratcheted via baseline);
 *             they hide real type errors.
 *   rule 25 — No direct `installBundledCompiledArtifacts`,
 *             `resetBundledCompiledArtifacts`, or
 *             `clearProcessDefaultRuntimeSession` calls from test bodies. Tests
 *             scope runtime state through `createTestRuntime().run(fn)`.
 *   rule 26 — No `loadContext() as ContextContainer` casts. Thread a
 *             `ContextContainer` parameter through instead.
 *   rule 27 — No `state:` field on hook lifecycle result types in
 *             `public/definitions/hook.ts`. Hook return shapes carry only what
 *             the harness consumes; durable state belongs on `ctx.eve`.
 *   rule 28 — The scaffold (`setup/scaffold/**`) imports only node:* builtins,
 *             relative siblings, and eve's vendored integration catalog — no
 *             framework runtime, compiler, terminal UI, or provider SDKs.
 *   rule 29 — Changeset package keys match workspace package names and their
 *             summaries start with one complete sentence, so bad release
 *             metadata fails in PR CI rather than after merge.
 *   rule 30 — The compiled-vendor pipeline never writes a per-package
 *             `package.json` into a vendored output directory: it shadows eve's
 *             `#compiled/*` imports map, so cross-package references inside a
 *             vendored `.d.ts` silently become `any`.
 *   rule 31 — Active source and docs never reference the removed `create-eve`
 *             package or `eve setup` command. Changelogs and changesets are
 *             historical records and excluded.
 *   rule 32 — Every Markdown file under `research/` carries YAML frontmatter
 *             with non-empty `issue` and `status` plus an ISO `last_updated`:
 *             research documents are plans attached to tracked work.
 *   rule 33 — Workflow runtime imports and queue-namespace environment writes go
 *             through `internal/workflow/runtime.ts` and `queue-namespace.ts`.
 *             The generated bootstrap installs the agent-scoped namespace before
 *             queue-producing APIs run.
 *   rule 34 — `phase` stays a runtime-only dependency: the Eve logo renderer's
 *             GPU boundary (render/, shaders/, the offline render harness)
 *             imports it nowhere.
 *   rule 37 — Instrumentation ownership stays provider-neutral and outside the
 *             harness. The lifecycle contract imports nothing from `ai`, harness
 *             code imports only facade types, and execution uses only runtime
 *             entrypoints and cancellation-state preservation.
 *   rule 38 — Workspace build scripts never launch a nested
 *             `pnpm --filter eve build`. Turbo owns dependency ordering; nested
 *             builds race eve's clean-and-publish dist directory.
 *   rule 43 — Reusable session plumbing stays independent of the subagent
 *             executor: the generic inbox and state cursor import no subagent
 *             module. Session/turn composition roots may compose executors.
 *   rule 44 — Sandbox providers are built on the public provider contract. Files
 *             under `execution/sandbox/bindings/` and `sandbox/providers/` reach
 *             it only through `#public/sandbox/*`, never core sandbox modules,
 *             and every concrete built-in is defined through
 *             `defineSandboxProvider()`.
 *   rule 45 — Provided tools under `tools/provided/**` and the body of every
 *             agent tool import only public eve entry points, the vendored
 *             Workflow SDK, and each other. eve is built on eve: a provided tool
 *             that needs a private hook means authors cannot build the same tool.
 *   rule 46 — Running work owns its record, and tasks their words. Only
 *             `harness/running-work.ts` names the session's record of running
 *             work, only `execution/tasks/table*.ts` and
 *             `harness/workflow-tool-runs.ts` read or write it (plus
 *             `checkpoint-migrations.ts`, whose upgrades pin released shapes),
 *             and the model-facing task text lives only in
 *             `execution/tasks/render.ts`.
 *   rule 47 — A caller hears from its session only at a turn's real end: only
 *             `execution/session/program.ts` sends the caller's reply, and
 *             `finalization.ts` when the session ends.
 *   rule 48 — Retired: remote agent protocol 1 and its directory were removed.
 *   rule 49 — Provided tool definitions carry a framework tool flag, so
 *             telemetry ownership survives renamed and namespaced tools.
 *   rule 50 — The human-in-the-loop lifecycle in `harness/hitl/` is reached only
 *             through its `index.ts`, its request vocabulary
 *             (`approval-prompt`, `budget-request`, `relays`, `sign-ins`) and
 *             its read surface via index.ts or the Workflow-safe `view.ts`.
 *             Only `commit.ts` and `checkpoint-migrations.ts` import
 *             `requests.ts`, for saving and legacy upgrades.
 *   rule 51 — Only the kernel (`harness/session-machine/`, `harness/hitl/`)
 *             builds session facts and reads the machine's private state. A file
 *             builds a fact when it imports a builder from
 *             `harness/{facts,call-facts,interaction-facts}.ts`, calls
 *             `fact("…")`, or writes a catalog fact type in value position. The
 *             baseline counts the remaining places per file and must match this
 *             rule's output exactly, so it only shrinks. Relay payloads use
 *             `relayEvent`; versions translators and code outside the session
 *             that names its own events after facts are exempt.
 *   rule 52 — The tracing library in `packages/tracing/src/` imports only itself
 *             and external packages. eve reaches it only through the vendored
 *             root, delegation, otel, and ai-sdk entrypoints under
 *             `#compiled/@vercel/agent-runs/`.
 *   rule 53 — The session event contract (`protocol/session-events/`) and the
 *             shared fold (`protocol/session-projection/`) stand alone: they
 *             import only each other plus the vendored Zod in the schema files,
 *             so a runtime refactor can't change the wire. Legacy snapshots stay
 *             at ingress.
 *   rule 54 — Zod stays out of readers: the modules readers load never import a
 *             schema module by value. Schemas serve tests and development only.
 *   rule 55 — Public named exports match checker-generated per-entry lists, and
 *             no entry exports a name `stripInternal` drops (`@internal`).
 *   rule 56 — Retired: dangling references to stripped declarations are caught
 *             by `packages/eve/test/scenarios/packed-public-types.scenario.test.ts`.
 *   rule 57 — No `rollup:before` hooks under `packages/eve/src`: eve's build
 *             plugins are one ordered list passed as `buildPlugins`.
 *   rule 58 — No writes to `nitro.options` under `packages/eve/src` outside an
 *             explicit allowlist. eve's host is configured entirely by the
 *             config it passes to `createNitro`.
 *   rule 59 — No `#nitro/` string literals under `packages/eve/src`. Every
 *             eve-owned Nitro id uses `#eve/`, and nothing pins Nitro's private
 *             virtual ids.
 *   rule 60 — Session history changes through `changeHistory` or a transition's
 *             `history`. Writing `{ ...session, history }` elsewhere skips the
 *             checks and the resets a rewrite needs.
 *   rule 61 — No file in the kernel (`harness/`) imports the Workflow runtime
 *             directly. The workflow wrapper in `execution/` reads Workflow
 *             metadata and passes what the kernel needs in.
 *   rule 62 — Only the gate mints a `Clearance`: `mintClearance` is called only
 *             in `harness/clearance.ts` and `harness/tools.ts`, and nothing
 *             casts `as Clearance`.
 *   rule 63 — `definitions/` reaches the kernel only through the modules it
 *             offers definitions: announcements, messages, the session's current
 *             view, provider tool history, the usage sink, the pending-approvals
 *             note, and the harness's types.
 *   rule 64 — eve never resolves a package from Nitro's directory: no
 *             `nitro/package.json` lookups in `packages/eve/src` outside test
 *             helpers. eve declares what it builds with and hands it to Nitro
 *             through `deps.paths`.
 *   rule 65 — Entries that browser bundles import (`eve/client`, `eve/react`,
 *             `eve/vue`, `eve/svelte`, `eve/solid`, `eve/events`,
 *             `eve/internal/legacy-events`) never reach a Node builtin through
 *             their value imports.
 *   rule 66 — The host-neutral core doesn't import Workflow: the session loop,
 *             the turn step, owner boot, checkpoint, the inbox, the host registry
 *             and tool stub port, and the in-process test host import none of
 *             rule 61's specifiers, `#execution/workflow-runtime.js`, or
 *             Workflow's side of a port. Relative specifiers resolve to their
 *             `#` alias first, and lazy `import()`s count.
 *   rule 67 — Source under `packages/` carries comments only as JSDoc on
 *             declarations users can see. Tool directives (`@ts-expect-error`,
 *             `oxlint-disable`, `/// <reference>`, `@__PURE__`) and license
 *             notices are allowed anywhere. See `scripts/comment-policy.mjs`.
 *   rule 68 — Every export of a published package entry has JSDoc; users read
 *             these docs in their editor and the generated API reference.
 *   rule 69 — No workspace package resolves from the npm registry in
 *             `pnpm-lock.yaml`. A peer dependency that falls back to a published
 *             workspace version passes on `main` but breaks release PRs when
 *             `pnpm update` fetches the bumped, unpublished version.
 *
 * Baselines for rules with pre-existing violations live in
 * `guard-invariants-baseline.json`. Counts and allowlists in that file
 * may only shrink (as offenders are removed) — they may never grow.
 * Rules 67 and 68 have no baseline.
 */
import { glob, lstat, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import { parseSummary } from "./changeset-format.mjs";
import { checkComments } from "./comment-policy.mjs";
import { checkPublicExports } from "./public-exports.mjs";

const require = createRequire(import.meta.url);
const extractorRequire = createRequire(require.resolve("@microsoft/api-extractor/package.json"));
const ts = extractorRequire("typescript");
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const BASELINE_PATH = join(REPO_ROOT, "scripts/guard-invariants-baseline.json");

/** @typedef {{ rule: number; file: string; line?: number; message: string }} Violation */
/** @typedef {{ readonly [file: string]: number }} CountBaseline */

/** A test file never ships, so rules that protect produced artifacts skip them. */
const TEST_FILE_RE = /\.(?:test|integration\.test|scenario\.test)\.ts$/;
const EVE_SRC = "packages/eve/src/";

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

/**
 * Recursively walk the workspace, yielding regular files.
 * Skips well-known build/dependency directories.
 *
 * @param {string} root
 * @returns {AsyncGenerator<{ absPath: string; relPath: string; stat: import("node:fs").Stats }>}
 */
async function* walkFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const absPath = join(root, entry.name);
    if (entry.isSymbolicLink() || entry.isFile()) {
      yield { absPath, relPath: relative(REPO_ROOT, absPath), stat: await lstat(absPath) };
    } else if (entry.isDirectory()) {
      yield* walkFiles(absPath);
    }
  }
}

/**
 * Normalize a relative path to forward slashes so baselines stay
 * portable across Windows and POSIX.
 *
 * @param {string} relPath
 */
function toPosix(relPath) {
  return sep === "/" ? relPath : relPath.split(sep).join("/");
}

/** @param {string} relPath */
function isTsLike(relPath) {
  return /\.(ts|tsx|mts|cts)$/.test(relPath) && !relPath.endsWith(".d.ts");
}

/** @param {readonly string[]} prefixes */
function underAny(prefixes) {
  return (/** @type {string} */ path) => prefixes.some((prefix) => path.startsWith(prefix));
}

/**
 * Whether a `set` holds the file, for rules scoped to named files.
 *
 * @param {ReadonlySet<string>} files
 */
function oneOf(files) {
  return (/** @type {string} */ path) => files.has(path);
}

/**
 * A rule matched line by line in the files it names: the shape most framework
 * invariants take.
 *
 * @typedef {object} LineRule
 * @property {number} id
 * @property {(path: string) => boolean} [files]   Which files the rule reads. Defaults to every TypeScript file.
 * @property {(path: string) => boolean} [exclude] Files the rule skips inside `files`.
 * @property {RegExp | string} pattern            A regexp, or text the line must contain.
 * @property {string | ((match: RegExpExecArray, path: string) => string)} message
 * @property {(line: string, path: string) => boolean} [allow]   Lines the rule skips.
 */

// Every line rule runs against each TypeScript file in this order; rule IDs
// therefore appear grouped the way the framework's invariants are organized.
/** @param {Record<string, any>} baseline */
export function lineRules(baseline) {
  return /** @type {readonly LineRule[]} */ ([
    {
      id: 26,
      pattern: /loadContext\s*\(\s*\)\s*as\s+ContextContainer\b/,
      message: `\`loadContext() as ContextContainer\` cast detected. Pass \`ctx: ContextContainer\` as an explicit parameter instead — the cast hides the runtime invariant behind a TypeScript assertion and creates an implicit AsyncLocalStorage dependency.`,
    },
    {
      id: 27,
      files: oneOf(new Set(["packages/eve/src/public/definitions/hook.ts"])),
      pattern: /^\s*(readonly\s+)?state\??\s*:/,
      message: `\`state:\` field detected on a hook type definition. Hook return shapes must not carry a parallel state-patch channel — durable state goes through \`ctx.eve\`. Remove the \`state\` field; if the hook truly needs to persist something across turns, write it to a context key via \`ctx.eve.set(...)\` instead.`,
    },
    {
      id: 33,
      files: underAny([EVE_SRC]),
      pattern:
        /["'](?:#compiled\/@workflow\/core\/runtime(?:\.js|\/[^"']+\.js)|@workflow\/core\/runtime(?:\/[^"']+)?|workflow\/(?:api|runtime))["']/,
      allow: (line, path) =>
        line.trimStart().length === 0 ||
        !/^(?:import|export)\b|^}\s*from\b|\b(?:import|require)\s*\(/.test(line.trimStart()) ||
        /^\s*(?:import|export)\s+type\b/.test(line) ||
        path === "packages/eve/src/internal/workflow/runtime.ts",
      message: `imports the raw Workflow runtime. Import from "#internal/workflow/runtime.js" to preserve eve's single Workflow runtime package identity.`,
    },
    {
      id: 33,
      files: underAny([EVE_SRC]),
      exclude: oneOf(new Set(["packages/eve/src/internal/workflow/queue-namespace.ts"])),
      pattern:
        /process\.env(?:\.WORKFLOW_QUEUE_NAMESPACE|\[\s*(?:WORKFLOW_QUEUE_NAMESPACE_ENV|["']WORKFLOW_QUEUE_NAMESPACE["'])\s*\])\s*=/,
      message: `writes WORKFLOW_QUEUE_NAMESPACE outside the canonical namespace module. Use installEveWorkflowQueueNamespace() so every queue surface derives the same agent-scoped value.`,
    },
    {
      id: 43,
      files: oneOf(
        new Set([
          "packages/eve/src/execution/session-hook-claims.ts",
          "packages/eve/src/execution/session-inbox/inbox.ts",
          "packages/eve/src/execution/session-input-ledger.ts",
          "packages/eve/src/execution/session-input-queue.ts",
          "packages/eve/src/execution/session-state-cursor.ts",
        ]),
      ),
      pattern: /from ["'](?:#|(?:\.\.?\/)+(?:[\w-]+\/)*)subagents(?:\/|\.js|["'])/,
      message:
        "generic session plumbing imports the subagent executor. Move executor-specific behavior to composition roots or subagent-owned modules.",
    },
    {
      id: 44,
      files: underAny([
        "packages/eve/src/execution/sandbox/bindings/",
        "packages/eve/src/sandbox/providers/",
      ]),
      exclude: (path) => path.endsWith(".test.ts"),
      pattern:
        /(?:from\s+|import\s*\()["']#(?:sandbox\/(?:provider|state)|execution\/sandbox\/(?:active-connections|ensure|prewarm|session|logging-session)|execution\/tool-session\/[^"']*|runtime\/sandbox\/[^"']*|shared\/sandbox-(?:provider|session|write-files))\.js["']/,
      allow: (line, path) =>
        path === "packages/eve/src/sandbox/providers/default.ts" &&
        /["']#sandbox\/state\.js["']/.test(line),
      message:
        "Sandbox providers reach the provider contract only through #public/sandbox/* and may not import core sandbox modules. Use the public contract, or an engine helper such as another binding module.",
    },
    {
      id: 45,
      files: (path) =>
        (path.startsWith("packages/eve/src/tools/provided/") && !path.endsWith(".test.ts")) ||
        path === "packages/eve/src/runtime/subagents/workflow.ts",
      exclude: (path) =>
        new Set([
          "packages/eve/src/tools/provided/task-cancel.ts",
          "packages/eve/src/tools/provided/task-wait.ts",
        ]).has(path) || (baseline.rule45_providedToolPrivateImportAllowlist ?? []).includes(path),
      pattern: /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/,
      allow: (line) => /^\s*(?:\*|\/\/)/.test(line) || isProvidedToolImportAllowed(importOf(line)),
      message: (match) =>
        `imports "${match[1]}", which is not a public eve entry point. Provided tools use only the API authors have: import from the matching entry in packages/eve/package.json "exports" (for example "#public/tools/index.js" for eve/tools), or make the capability public first.`,
    },
    {
      id: 46,
      files: underAny([EVE_SRC]),
      exclude: (path) => path.endsWith(".test.ts"),
      pattern: '"eve.work"',
      allow: (_line, path) =>
        path === "packages/eve/src/harness/running-work.ts" ||
        path === "packages/eve/src/execution/session/checkpoint-migrations.ts",
      message:
        "names the session's record of running work outside harness/running-work.ts. Read and write it through its owners' helpers.",
    },
    {
      id: 46,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path.endsWith(".test.ts") ||
        path === "packages/eve/src/harness/running-work.ts" ||
        path === "packages/eve/src/harness/workflow-tool-runs.ts" ||
        /^packages\/eve\/src\/execution\/tasks\/table[\w-]*\.ts$/.test(path),
      pattern: /\b(?:readRunningWork|writeRunningWork)\(/,
      message:
        "reads or writes the record of running work outside its owners. Use execution/tasks/table.ts for tasks and harness/workflow-tool-runs.ts for the runs a turn waits on.",
    },
    {
      id: 46,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path.endsWith(".test.ts") || path === "packages/eve/src/execution/tasks/render.ts",
      pattern: /<task_result|\[Tasks\]|Started task |Sent to task /,
      allow: (line) => /^\s*(?:\/?\*|\/\/)/.test(line),
      message: (match) =>
        `writes the model-facing task text "${match[0]}" outside execution/tasks/render.ts. Keep every string the model reads about tasks in the renderer and import it from there.`,
    },
    {
      id: 47,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path.endsWith(".test.ts") ||
        path === "packages/eve/src/subagents/parent-notification.ts" ||
        path === "packages/eve/src/execution/session/program.ts" ||
        path === "packages/eve/src/execution/session/finalization.ts",
      pattern: /\b(?:notifyTurnCallerStep|notifyCancelledTaskCallerStep)\(/,
      message:
        "sends a caller's reply outside execution/session/program.ts and execution/session/finalization.ts. A turn replies to its caller only at its real end, which the session program owns; finalization replies when the session ends.",
    },
    {
      id: 50,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path.startsWith("packages/eve/src/harness/hitl/") ||
        path.startsWith("packages/eve/src/internal/testing/") ||
        TEST_FILE_RE.test(path),
      pattern:
        /["'](?:#harness\/|(?:\.\.?\/)+)hitl\/(?!(?:index|view|approval-prompt|budget-request|relays|sign-ins)\.js["'])/,
      allow: (line, path) =>
        /["']#harness\/hitl\/requests\.js["']/.test(line) &&
        (path === "packages/eve/src/harness/session-machine/commit.ts" ||
          path === "packages/eve/src/execution/session/checkpoint-migrations.ts"),
      message:
        "imports the human-in-the-loop lifecycle's internals. Reach it through `#harness/hitl/index.js`, or use the read-only `#harness/hitl/view.js` from workflow bodies.",
    },
    {
      id: 57,
      files: underAny([EVE_SRC]),
      pattern: "rollup:before",
      message:
        "`rollup:before` hook detected. Add eve build plugins to the ordered list in internal/nitro/host/host-plugins.ts, which the host passes as `buildPlugins`, instead of splicing them into Nitro's bundler config.",
    },
    {
      id: 58,
      files: underAny([EVE_SRC]),
      exclude: oneOf(
        new Set([
          "packages/eve/src/internal/nitro/host/instrumentation-entry.ts",
          "packages/eve/src/shared/vite-eve-plugin.ts",
        ]),
      ),
      pattern:
        /\bnitro\.options(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])+\s*(?:(?:\|\||&&|\?\?|[-+*/%])?=(?![=>])|\.(?:push|unshift)\()/,
      message:
        "`nitro.options` write detected. eve's host is configured entirely by the config passed to `createNitro`: derive the value in internal/nitro/host/host-spec.ts and render it in create-host-nitro.ts's `toNitroConfig`.",
    },
    {
      id: 61,
      files: underAny(["packages/eve/src/harness/"]),
      exclude: (path) => path.endsWith(".test.ts"),
      pattern: /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/,
      allow: (line) => !WORKFLOW_RUNTIME_SPECIFIER_RE.test(importOf(line)),
      message:
        "imports the Workflow runtime into the kernel. Read it in the workflow wrapper under `execution/` and pass what the kernel needs through `KernelConfig` or the step's context.",
    },
    {
      id: 62,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path === "packages/eve/src/harness/clearance.ts" ||
        path === "packages/eve/src/harness/tools.ts" ||
        path.endsWith(".test.ts") ||
        path.startsWith("packages/eve/src/internal/testing/"),
      pattern: /\bmintClearance\b|\bas Clearance\b/,
      message:
        "mints a clearance outside the gate. A call's clearance comes from `decideApproval` or `approvedClearance`.",
    },
    {
      id: 63,
      files: underAny(["packages/eve/src/definitions/"]),
      exclude: (path) => path.endsWith(".test.ts"),
      pattern: /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["'](#harness\/[^"']+)["']/,
      allow: (_line) => DEFINITION_KERNEL_MODULES.has(importOf(_line)),
      message: (match) =>
        `imports ${match[1]}, which the kernel doesn't offer definitions. Use a module rule 63 lists, or add one there deliberately.`,
    },
    {
      id: 64,
      files: underAny([EVE_SRC]),
      exclude: (path) =>
        path.startsWith("packages/eve/src/internal/testing/") || /\.test\.[cm]?ts$/.test(path),
      pattern: "nitro/package.json",
      message:
        "Package resolved through Nitro's directory. Nitro installs its builder and storage packages on demand, so a consumer install may not have them: declare the package in eve's own dependencies, resolve it from eve, and hand it to Nitro through `deps.paths`.",
    },
    {
      id: 59,
      files: underAny([EVE_SRC]),
      exclude: oneOf(new Set(baseline.rule59_nitroVirtualIdAllowlist)),
      pattern: /["'`]#nitro\//,
      allow: (line) => /^\s*(?:\*|\/\/)/.test(line),
      message:
        "`#nitro/` id literal detected. Name eve-owned Nitro virtual modules under `#eve/`, and assert on routes and handler behavior rather than Nitro's private virtual ids.",
    },
  ]);
}

// ---------- Rule 21: authored identity on define* calls ----------

const DEFINE_FNS = [
  "defineAgent",
  "defineEval",
  "defineMcpClientConnection",
  "defineSandbox",
  "defineSchedule",
  "defineSkill",
  "defineTool",
];
/** `defineEval` rejects both `name:` and `id:`; every other primitive only forbids `name:`. */
const FORBIDDEN_KEYS_BY_FN = { defineEval: ["name", "id"] };
const DEFAULT_FORBIDDEN_KEYS = ["name"];
const AUTHORED_PATH_RE = /(^|\/)(apps\/(?:[^/]+\/)?[^/]+\/(agent|evals)|agent|evals)\//;

/** @param {string} posix @param {string[]} lines @param {Set<string>} allowlist @param {Violation[]} violations */
function checkAuthoredIdentity(posix, lines, allowlist, violations) {
  if (!AUTHORED_PATH_RE.test(posix) || allowlist.has(posix)) return;
  for (let i = 0; i < lines.length; i++) {
    const fn = DEFINE_FNS.find((candidate) => lines[i].includes(`${candidate}(`));
    if (fn === undefined) continue;
    const forbiddenKeys = FORBIDDEN_KEYS_BY_FN[fn] ?? DEFAULT_FORBIDDEN_KEYS;
    const forbiddenKeyRe = new RegExp(`^\\s*(?:${forbiddenKeys.join("|")})\\s*:`);
    let depth = 0;
    let started = false;
    // The forbidden key is authored identity only at the top level of the
    // call's object literal — exactly depth 2 (the call paren plus the outer
    // `{`). Deeper occurrences are legitimate nested data.
    for (let j = i; j < Math.min(lines.length, i + 80); j++) {
      for (const ch of lines[j]) {
        if (ch === "(" || ch === "{") {
          depth++;
          started = true;
        } else if (ch === ")" || ch === "}") {
          depth--;
        }
      }
      if (depth === 2 && forbiddenKeyRe.test(lines[j])) {
        const key =
          forbiddenKeys.find((candidate) => new RegExp(`^\\s*${candidate}\\s*:`).test(lines[j])) ??
          forbiddenKeys[0];
        const identifier =
          posix
            .split("/")
            .pop()
            ?.replace(/\.[^.]+$/, "") ?? "<filename>";
        violations.push({
          rule: 21,
          file: posix,
          line: j + 1,
          message: `authored ${fn}({ ${key}: ... }) — derive the identifier from the file path instead. Adding an authored \`${key}\` creates a redundant source of truth that can drift from the path. Remove the field; the framework derives "${identifier}" automatically.`,
        });
        break;
      }
      if (started && depth <= 0) break;
    }
  }
}

// ---------- Rule 28: scaffold layer dependency whitelist ----------

const SCAFFOLD_PREFIX = "packages/eve/src/setup/scaffold/";
const SCAFFOLD_ALLOWED_INTERNAL_IMPORTS = new Set(["#compiled/@eve/catalog/index.js"]);
// Only match top-of-line `import` statements, not strings nested inside
// template literals (the channel templates embed `from "react"` as generated
// source for the scaffolded project).
const SCAFFOLD_IMPORT_RE = /^\s*import\b[^"']*\sfrom\s+["']([^"']+)["']/;

/** @param {string} posix @param {string[]} lines @param {Violation[]} violations */
function checkScaffoldBoundary(posix, lines, violations) {
  if (!posix.startsWith(SCAFFOLD_PREFIX) || TEST_FILE_RE.test(posix)) return;
  let insideTemplate = false;
  lines.forEach((line, idx) => {
    const spec = !insideTemplate ? SCAFFOLD_IMPORT_RE.exec(line)?.[1] : undefined;
    if (
      spec !== undefined &&
      !spec.startsWith("node:") &&
      !spec.startsWith(".") &&
      !SCAFFOLD_ALLOWED_INTERNAL_IMPORTS.has(spec)
    ) {
      violations.push({
        rule: 28,
        file: posix,
        line: idx + 1,
        message: `import from "${spec}" not allowed in the packages/eve/src/setup/scaffold source layer. Scaffold modules allow only node:* builtins, relative files, and #compiled/@eve/catalog/index.js. Keep runtime, compiler, terminal UI, and provider SDK dependencies in their owning package.`,
      });
    }
    if ((line.match(/(^|[^\\])`/g) ?? []).length % 2 === 1) insideTemplate = !insideTemplate;
  });
}

// ---------- Rules 29 and 32: frontmatter documents ----------

/**
 * Reads a frontmatter document, reporting the shape both rules require: a
 * complete leading block that parses to a mapping.
 *
 * @param {number} rule
 * @param {string} path
 * @param {string} content
 * @param {{ missing: string; invalid: (error: unknown) => string; shape: string }} messages
 * @param {Violation[]} violations
 * @returns {Record<string, any> | undefined}
 */
function readFrontmatterDocument(rule, path, content, messages, violations) {
  const report = (/** @type {string} */ message) => violations.push({ rule, file: path, message });
  if (!startsWithFrontmatter(content)) {
    report(messages.missing);
    return undefined;
  }
  let data;
  try {
    data = readFrontmatter(content);
  } catch (error) {
    report(messages.invalid(error));
    return undefined;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    report(messages.shape);
    return undefined;
  }
  return data;
}

const CHANGESET_FRONTMATTER = {
  missing:
    "changeset files must start with YAML frontmatter mapping package names to version bump types.",
  invalid: (error) =>
    `changeset frontmatter must be valid YAML: ${error instanceof Error ? error.message : String(error)}`,
  shape: "changeset frontmatter must be an object mapping package names to version bump types.",
};

const RESEARCH_FRONTMATTER = {
  missing:
    "research documents must start with YAML frontmatter containing `issue`, `status`, and `last_updated` fields.",
  invalid: (error) =>
    `research frontmatter must be valid YAML: ${error instanceof Error ? error.message : String(error)}`,
  shape: "research frontmatter must parse to an object.",
};

/** @returns {Promise<Violation[]>} */
async function checkChangesetPackageNames(workspacePackageNames) {
  const changesetPath = join(REPO_ROOT, ".changeset");
  /** @type {Violation[]} */
  const violations = [];
  let entries;
  try {
    entries = await readdir(changesetPath, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "README.md") continue;
    const relPath = `.changeset/${entry.name}`;
    const content = await readFile(join(REPO_ROOT, relPath), "utf8");
    const data = readFrontmatterDocument(29, relPath, content, CHANGESET_FRONTMATTER, violations);
    if (data === undefined) continue;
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

/** @returns {Promise<Violation[]>} */
async function checkResearchFrontmatter() {
  const researchRoot = join(REPO_ROOT, "research");
  /** @type {Violation[]} */
  const violations = [];
  try {
    await readdir(researchRoot);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  for await (const { absPath, relPath } of walkFiles(researchRoot)) {
    const posix = toPosix(relPath);
    if (!posix.endsWith(".md")) continue;
    const data = readFrontmatterDocument(
      32,
      posix,
      await readFile(absPath, "utf8"),
      RESEARCH_FRONTMATTER,
      violations,
    );
    if (data === undefined) continue;
    for (const field of ["issue", "status"]) {
      if (typeof data[field] === "string" && data[field].trim().length > 0) continue;
      violations.push({
        rule: 32,
        file: posix,
        message: `research frontmatter must set \`${field}\` to a non-empty string.`,
      });
    }
    if (typeof data.last_updated !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data.last_updated)) {
      violations.push({
        rule: 32,
        file: posix,
        message: "research frontmatter must set `last_updated` to a quoted `YYYY-MM-DD` string.",
      });
    }
  }
  return violations;
}

// ---------- Rule 30: vendored compiled output has no per-package package.json ----------

// Matches a write/copy whose path argument is a `join(...)` ending in the
// `package.json` literal. Reads in `findPackageJson` use `readFile`, so keying
// on `writeFile`/`copyFile` distinguishes a write from a lookup, and `[^)]*`
// keeps the match inside the single `join(...)` argument.
const COMPILED_PACKAGE_JSON_WRITE_RE =
  /(?:writeFile|copyFile)\s*\(\s*join\([^)]*["']package\.json["']/;

/** @returns {Promise<Violation[]>} */
async function checkVendoredCompiledPackageJson() {
  /** @type {Violation[]} */
  const violations = [];
  const root = join(REPO_ROOT, "packages/eve/scripts/vendor-compiled");
  for await (const { absPath, relPath } of walkFiles(root)) {
    if (!absPath.endsWith(".mjs")) continue;
    if (!COMPILED_PACKAGE_JSON_WRITE_RE.test(await readFile(absPath, "utf8"))) continue;
    violations.push({
      rule: 30,
      file: toPosix(relPath),
      message:
        'vendored-compile pipeline writes a package.json into the compiled output. Remove it: a per-package package.json creates a scope that shadows eve\'s `#compiled/*` imports map, so cross-package vendored type references (e.g. @workflow/core -> @workflow/world -> zod) silently resolve to `any` under skipLibCheck. The bundled ESM inherits `"type": "module"` from eve\'s root package.json, so no per-package file is needed.',
    });
  }
  return violations;
}

// ---------- Rule 31: removed CLI entry points stay removed ----------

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

/** @returns {Promise<Violation[]>} */
async function checkRemovedCliReferences() {
  /** @type {Violation[]} */
  const violations = [];
  for await (const { absPath, relPath } of walkFiles(REPO_ROOT)) {
    const posix = toPosix(relPath);
    if (
      !ACTIVE_CLI_REFERENCE_EXTENSIONS.test(posix) ||
      !(
        ACTIVE_CLI_REFERENCE_ROOT_FILES.has(posix) ||
        ACTIVE_CLI_REFERENCE_ROOTS.some((prefix) => posix.startsWith(prefix))
      )
    )
      continue;
    (await readFile(absPath, "utf8")).split(/\r?\n/).forEach((line, index) => {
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
  return violations;
}

// ---------- Rule 34: no `phase` imports under GPU/shader boundaries ----------

const PHASE_BOUNDARY_DIRS = [
  "apps/docs/app/[lang]/(home)/components/eve-logo-shader/render",
  "apps/docs/app/[lang]/(home)/components/eve-logo-shader/shaders",
  "apps/docs/scripts/eve-render",
];
const PHASE_IMPORT_RE =
  /(from\s+|import\s+)(?:type\s+)?['"]phase(?:\/[^'"]*)?['"]|require\(\s*['"]phase(?:\/[^'")]*)?['"]\s*\)|import\(\s*['"]phase(?:\/[^'")]*)?['"]\s*\)/;

/** @returns {Promise<Violation[]>} */
async function checkPhaseBoundary() {
  /** @type {Violation[]} */
  const violations = [];
  for (const relDir of PHASE_BOUNDARY_DIRS) {
    let stats;
    try {
      stats = await lstat(join(REPO_ROOT, relDir));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        continue;
      throw error;
    }
    if (!stats.isDirectory()) continue;
    for await (const entry of walkFiles(join(REPO_ROOT, relDir))) {
      if (!entry.stat.isFile()) continue;
      const content = await readFile(entry.absPath, "utf8");
      const match = content.match(PHASE_IMPORT_RE);
      if (!match) continue;
      violations.push({
        rule: 34,
        file: entry.relPath,
        line: content.slice(0, match.index ?? 0).split(/\r?\n/).length,
        message:
          "imports the `phase` package inside the GPU/shader boundary. Phase must stay in the lifecycle/runtime layer — add lifecycle hooks above render/ and keep render/, shaders/, and scripts/eve-render/ free of `phase` imports.",
      });
    }
  }
  return violations;
}

// ---------- Rule 37: instrumentation lifecycle provider boundary ----------

const INSTRUMENTATION_LIFECYCLE_CONTRACT = "packages/eve/src/instrumentation/lifecycle.ts";
const HARNESS_RUNTIME_IMPORTS = new Map([
  ["InstrumentationAttempt", "type"],
  ["InstrumentationStepScope", "type"],
  ["SessionInstrumentation", "type"],
]);
const EXECUTION_INSTRUMENTATION_IMPORTS = new Map([
  [
    "#instrumentation/runtime.js",
    new Map([
      ["bindSessionInstrumentation", "value"],
      ["ExecutionInstrumentation", "type"],
      ["initializeSessionInstrumentation", "value"],
    ]),
  ],
  ["#instrumentation/state.js", new Map([["preserveSerializedInstrumentationState", "value"]])],
]);

/** @param {string} posix @param {string} source @param {Violation[]} violations */
function checkInstrumentationBoundary(posix, source, violations) {
  const productionHarness =
    posix.startsWith("packages/eve/src/harness/") && !TEST_FILE_RE.test(posix);
  const productionExecution =
    posix.startsWith("packages/eve/src/execution/") && !TEST_FILE_RE.test(posix);
  if (posix !== INSTRUMENTATION_LIFECYCLE_CONTRACT && !productionHarness && !productionExecution)
    return;

  const file = ts.createSourceFile(posix, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const report = (/** @type {any} */ node, /** @type {string} */ message) =>
    violations.push({
      rule: 37,
      file: posix,
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      message,
    });
  const visit = (/** @type {any} */ node) => {
    const specifier = importSpecifier(node);
    const text = specifier?.text;
    if (text !== undefined) {
      if (posix === INSTRUMENTATION_LIFECYCLE_CONTRACT && (text === "ai" || text.startsWith("ai/")))
        report(
          specifier,
          `imports from "ai". Lifecycle event payloads are eve's own shape, so an AI SDK type reaching them makes an SDK upgrade a breaking change for every provider. Add an eve type here and map to it in ai-sdk-hook-bridge.ts.`,
        );
      if (
        productionHarness &&
        text.startsWith("#instrumentation/") &&
        text !== "#instrumentation/runtime.js"
      )
        report(
          specifier,
          `imports "${text}" directly. Harness code may consume instrumentation only through the bound SessionInstrumentation facade from "#instrumentation/runtime.js".`,
        );
      if (productionHarness && text.startsWith("#tracing/"))
        report(
          specifier,
          `imports "${text}" directly. Tracing implementation belongs behind the bound instrumentation facade.`,
        );
      if (
        productionHarness &&
        text === "#instrumentation/runtime.js" &&
        !hasOnlyAllowedNamedImports(node, HARNESS_RUNTIME_IMPORTS)
      )
        report(
          specifier,
          `imports unsupported instrumentation runtime bindings. Harness code may use only the SessionInstrumentation, InstrumentationStepScope, and InstrumentationAttempt types.`,
        );
      if (productionHarness && text.startsWith("#compiled/@opentelemetry/"))
        report(
          specifier,
          `imports OpenTelemetry directly. OTel implementation belongs behind the bound instrumentation facade.`,
        );
      if (
        productionExecution &&
        text.startsWith("#instrumentation/") &&
        !hasOnlyAllowedNamedImports(node, EXECUTION_INSTRUMENTATION_IMPORTS.get(text) ?? new Map())
      )
        report(
          specifier,
          `imports unsupported instrumentation bindings from "${text}". Execution may use only session binding/initialization, the ExecutionInstrumentation type, and cancellation-state preservation.`,
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}

/** @param {any} node @param {Map<string, string>} allowed */
function hasOnlyAllowedNamedImports(node, allowed) {
  if (!ts.isImportDeclaration(node)) return false;
  const clause = node.importClause;
  if (
    clause === undefined ||
    clause.name !== undefined ||
    clause.namedBindings === undefined ||
    !ts.isNamedImports(clause.namedBindings) ||
    clause.namedBindings.elements.length === 0
  )
    return false;
  return clause.namedBindings.elements.every((/** @type {any} */ element) => {
    const imported = element.propertyName?.text ?? element.name.text;
    return allowed.get(imported) === (clause.isTypeOnly || element.isTypeOnly ? "type" : "value");
  });
}

/** @param {any} node @returns {any} */
function importSpecifier(node) {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteralLike(node.moduleSpecifier)
  )
    return node.moduleSpecifier;
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    node.moduleReference.expression !== undefined &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  )
    return node.moduleReference.expression;
  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    ts.isStringLiteralLike(node.argument.literal)
  )
    return node.argument.literal;
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteralLike(node.arguments[0])
  )
    return node.arguments[0];
  return undefined;
}

// ---------- Rule 38: one owner for the eve package build ----------

const NESTED_EVE_BUILD_RE = /\bpnpm\s+(?:--filter(?:=|\s+)eve|-F\s+eve)\s+(?:run\s+)?build\b/;

/** @returns {Promise<Violation[]>} */
async function checkNestedEveBuild() {
  /** @type {Violation[]} */
  const violations = [];
  for (const dir of await readWorkspacePackageDirs()) {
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

// ---------- Rule 44 (second half): built-in providers use defineSandboxProvider ----------

/** @param {string} posix @param {string[]} lines @param {Violation[]} violations */
function checkSandboxProviderDefinition(posix, lines, violations) {
  if (!posix.startsWith("packages/eve/src/sandbox/providers/") || posix.endsWith(".test.ts"))
    return;
  const report = (/** @type {string} */ message) =>
    violations.push({ rule: 44, file: posix, message });
  const source = lines.join("\n");
  if (!/\bdefineSandboxProvider\(/.test(source))
    report("Built-in sandbox providers must use defineSandboxProvider().");
  if (source.includes("createSandboxEnvironment"))
    report(
      "Built-in sandbox providers must not bypass defineSandboxProvider() through createSandboxEnvironment().",
    );
}

// ---------- Rule 49: provided tools carry a framework tool flag ----------

/** @returns {Promise<Violation[]>} */
async function checkFrameworkActionIdentity() {
  /** @type {Violation[]} */
  const violations = [];
  const files = [];
  for (const root of ["packages/eve/src/tools/provided", "packages/eve/src/tools/framework"])
    for await (const file of walkFiles(join(REPO_ROOT, root))) files.push(file);
  for (const { absPath, relPath } of files) {
    if (!absPath.endsWith(".ts") || absPath.endsWith(".test.ts")) continue;
    const ast = ts.createSourceFile(
      relPath,
      await readFile(absPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const report = (/** @type {any} */ node, /** @type {string} */ message) =>
      violations.push({
        rule: 49,
        file: toPosix(relPath),
        line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
        message,
      });
    const visit = (/** @type {any} */ node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ["defineTool", "defineWorkflowTool", "stampToolDefinition"].includes(node.expression.text)
      ) {
        const parent = node.parent;
        if (
          !ts.isCallExpression(parent) ||
          !ts.isIdentifier(parent.expression) ||
          parent.expression.text !== "frameworkTool"
        )
          report(
            node,
            "Wrap provided tool definitions in frameworkTool(definition), so renamed tools remain marked in traces.",
          );
      }
      if (ts.isObjectLiteralExpression(node)) {
        const properties = new Map(
          node.properties
            .filter(ts.isPropertyAssignment)
            .map((property) => [property.name.getText(ast), property.initializer]),
        );
        if (
          properties.has("frameworkAction") &&
          properties.get("frameworkTool")?.kind !== ts.SyntaxKind.TrueKeyword
        )
          report(node, "Framework harness tools must declare frameworkTool: true.");
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return violations;
}

// ---------- Rule 63: definitions reach the kernel through what it offers them ----------

const DEFINITION_KERNEL_MODULES = new Set([
  "#harness/announcements.js",
  "#harness/execute-tool.js",
  "#harness/hitl/approval-prompt.js",
  "#harness/messages.js",
  "#harness/provider-tool-history.js",
  "#harness/session-machine/current.js",
  "#harness/session-machine/view.js",
  "#harness/types.js",
  "#harness/usage-sink.js",
]);

// ---------- Rule 51: the kernel builds session facts ----------

export const HUMAN_INPUT_DIR = "packages/eve/src/harness/hitl/";
const SESSION_MACHINE_DIR = "packages/eve/src/harness/session-machine/";
/** The modules that build facts. Importing one of their builders is building a fact. */
const FACT_BUILDER_MODULE_RE =
  /(?:#harness\/|\.\.?\/(?:\.\.\/)*)(?:facts|call-facts|interaction-facts)\.js$/;
const KERNEL_COMMIT_MODULE_RE = /#harness\/session-machine\/commit\.js$/;
const FACT_BUILDER_FILES = new Set([
  "packages/eve/src/harness/facts.ts",
  "packages/eve/src/harness/call-facts.ts",
  "packages/eve/src/harness/interaction-facts.ts",
]);
/** What those modules export that isn't a fact: values facts carry, ids, and progress. */
const FACT_VALUE_HELPERS = new Set([
  "announcedKind",
  "callProgress",
  "capabilityOf",
  "defined",
  "errorInfoOf",
  "signInInteractionId",
  "signInRequest",
  "toJsonValue",
  "usageOf",
]);
/**
 * Files that build facts without writing them: translators that read stored streams of earlier
 * versions, and code outside the session that builds its own events under the same names
 * (instrumentation and traces, a client's local reader, evals, the CLI's fakes).
 */
const FACT_READER_PREFIXES = [
  "packages/eve/src/execution/v26-history.ts",
  "packages/eve/src/execution/v26-history.fixtures.ts",
  "packages/eve/src/execution/legacy-session/snapshot.ts",
  "packages/eve/src/instrumentation/",
  "packages/eve/src/tracing/",
  "packages/eve/src/client/",
  "packages/eve/src/evals/",
  "packages/eve/src/cli/",
];
const FACT_CATALOG_PATH = "packages/eve/src/protocol/session-events/catalog.ts";
const MACHINE_PRIVATE_IMPORT_RE = /["']#harness\/session-machine\/(?:state|events)\.js["']/;
const IMPORT_NAMED_RE = /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;

/** Matches a fact type in value position, `type: "call.started",`, from the catalog's fact types. */
async function loadInlineFactRe() {
  const catalog = await readFile(join(REPO_ROOT, FACT_CATALOG_PATH), "utf8");
  const body = catalog.slice(catalog.indexOf("export const FACT_CATALOG"));
  const types = [...body.slice(0, body.indexOf("\n};")).matchAll(/^\s+"([a-z]+\.[a-z]+)":/gm)].map(
    (match) => match[1].replace(".", "\\."),
  );
  if (types.length === 0) throw new Error(`rule 51: no fact types found in ${FACT_CATALOG_PATH}`);
  return new RegExp(`\\btype:\\s*"(?:${types.join("|")})"\\s*(?:,|\\}|$)`);
}

/**
 * Counts the places a file builds session facts: a builder imported from a fact module, `fact(…)`,
 * or a fact written inline. The baseline is what still builds them outside the kernel.
 *
 * @param {string} posix @param {string} content @param {string[]} lines
 * @param {Map<string, number>} current @param {RegExp} inlineFactRe @param {Violation[]} violations
 */
function checkFacts(posix, content, lines, current, inlineFactRe, violations) {
  if (
    !posix.startsWith(EVE_SRC) ||
    posix.startsWith(SESSION_MACHINE_DIR) ||
    posix.startsWith(HUMAN_INPUT_DIR) ||
    posix.startsWith("packages/eve/src/protocol/") ||
    posix.startsWith("packages/eve/src/internal/testing/") ||
    TEST_FILE_RE.test(posix) ||
    posix.includes("/test/")
  )
    return;
  lines.forEach((line, idx) => {
    if (!MACHINE_PRIVATE_IMPORT_RE.test(line)) return;
    violations.push({
      rule: 51,
      file: posix,
      line: idx + 1,
      message:
        "imports the session machine's private state or event builders. Read execution state through `#harness/session-machine/view.js`; change it with a transition.",
    });
  });
  if (FACT_BUILDER_FILES.has(posix) || FACT_READER_PREFIXES.some((p) => posix.startsWith(p)))
    return;
  let count = 0;
  for (const match of content.matchAll(IMPORT_NAMED_RE)) {
    if (match[1] !== undefined) continue;
    const names = match[2]
      .split(",")
      .map((raw) => raw.trim())
      .filter((name) => name !== "" && !name.startsWith("type "))
      .map((name) => name.split(/\s+as\s+/)[0]);
    // The kernel's commit module brands facts and transitions; only the kernel may.
    if (KERNEL_COMMIT_MODULE_RE.test(match[3]))
      count += names.filter((name) => name === "transition").length;
    if (!FACT_BUILDER_MODULE_RE.test(match[3])) continue;
    count += names.filter((name) => !FACT_VALUE_HELPERS.has(name)).length;
  }
  for (const line of lines) {
    if (/\bfact\(\s*["']/.test(line)) count++;
    // Branding facts as a commit is the kernel's: `commitOf`, or a cast.
    if (/\bcommitOf\b|\bas Commit\b/.test(line)) count++;
    if (inlineFactRe.test(line)) count++;
  }
  if (count > 0) current.set(posix, count);
}

// ---------- Rule 52: the tracing library stands alone ----------

const TRACING_SRC = "packages/tracing/src/";
const TRACING_IMPORT_RE = /(?:from\s+|import\s*\()(["'])([^"']+)\1/g;

/** @param {string} posix @param {string[]} lines @param {Violation[]} violations */
function checkTracingBoundary(posix, lines, violations) {
  if (posix.startsWith(TRACING_SRC)) {
    lines.forEach((line, index) => {
      for (const match of line.matchAll(TRACING_IMPORT_RE)) {
        const specifier = match[2];
        const escapes =
          specifier.startsWith("#") ||
          (specifier.startsWith(".") &&
            !toPosix(
              relative(REPO_ROOT, resolve(dirname(join(REPO_ROOT, posix)), specifier)),
            ).startsWith(TRACING_SRC));
        if (escapes)
          violations.push({
            rule: 52,
            file: posix,
            line: index + 1,
            message:
              "Tracing library imports must stay inside the library or use an external package. Host integration belongs in the host.",
          });
      }
    });
  }
  if (!posix.startsWith("packages/eve/")) return;
  lines.forEach((line, index) => {
    const privateImport =
      /['"]#compiled\/@vercel\/agent-runs\/(?!(?:index|delegation|otel|ai-sdk)\.js['"])/.test(
        line,
      ) ||
      /(?:from\s+|import\s*\()['"]@vercel\/agent-runs(?:\/[^'"]*)?['"]/.test(line) ||
      [...line.matchAll(TRACING_IMPORT_RE)].some(
        (match) =>
          match[2].startsWith(".") &&
          toPosix(
            relative(REPO_ROOT, resolve(dirname(join(REPO_ROOT, posix)), match[2])),
          ).startsWith("packages/tracing/"),
      );
    if (privateImport)
      violations.push({
        rule: 52,
        file: posix,
        line: index + 1,
        message:
          "Import the tracing library from #compiled/@vercel/agent-runs/{index,delegation,otel,ai-sdk}.js, not the workspace package or its private modules.",
      });
  });
}

// ---------- Rules 53 and 54: the session event contract stands alone ----------

const CONTRACT_DIR = "packages/eve/src/protocol/session-events/";
const FOLD_DIR = "packages/eve/src/protocol/session-projection/";
const CONTRACT_IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/;
const CONTRACT_SPECIFIER_RE = /^(?:#protocol\/session-(?:events|projection)\/|\.\.?\/)/;
const SCHEMA_FILE_RE =
  /^packages\/eve\/src\/protocol\/session-events\/(?:common|schemas|families\/[^/]+)\.ts$/;
const SCHEMA_SPECIFIER_RE =
  /session-events\/(?:common|schemas|families\/[^"'/]+)\.js$|^\.\.?\/(?:common|schemas)\.js$|^\.\/families\//;
const READER_FILE_RE =
  /^packages\/eve\/src\/(?:protocol\/session-events\/(?:catalog|envelope|facts|guards|index)\.ts$|protocol\/session-projection\/|public\/events\/|client\/)/;
/** Legacy import is reachable only from workflow discovery and ingress. */
const LEGACY_INGRESS_FILES = new Set([
  "packages/eve/src/execution/session-inbox/resume.ts",
  "packages/eve/src/execution/connections/callback-route.ts",
  "packages/eve/src/eve-channel/index.ts",
]);
/** @param {string} posix @param {string[]} lines @param {Violation[]} violations */
function checkContractImports(posix, lines, violations) {
  if (TEST_FILE_RE.test(posix)) return;
  const inContract = posix.startsWith(CONTRACT_DIR) || posix.startsWith(FOLD_DIR);
  const isReader = READER_FILE_RE.test(posix);
  if (
    posix.includes("/execution/legacy-session/") ||
    posix.includes("/internal/testing/") ||
    LEGACY_INGRESS_FILES.has(posix)
  ) {
    // Ingress may import the legacy session; nothing else may.
  } else {
    lines.forEach((line, index) => {
      if (
        !/from ["'][^"']*legacy-session\//.test(line) &&
        !/import\(["'][^"']*legacy-session\//.test(line)
      )
        return;
      violations.push({
        rule: 53,
        file: posix,
        line: index + 1,
        message:
          "Legacy session import belongs at ingress; current execution must consume only normalized session state.",
      });
    });
  }
  if (!inContract && !isReader) return;
  // A multi-line `import type { … } from` names its specifier lines after the `type`.
  let statementTypeOnly = false;
  lines.forEach((line, idx) => {
    if (/^\s*(?:import|export)\b/.test(line))
      statementTypeOnly = /^\s*(?:import|export)\s+type\b/.test(line);
    const specifier = CONTRACT_IMPORT_RE.exec(line)?.[1];
    if (specifier === undefined) return;
    if (inContract) {
      const allowed =
        CONTRACT_SPECIFIER_RE.test(specifier) ||
        (specifier === "#compiled/zod/index.js" && SCHEMA_FILE_RE.test(posix));
      if (!allowed) {
        violations.push({
          rule: 53,
          file: posix,
          line: idx + 1,
          message: `imports "${specifier}". The session event contract and its fold stand alone, so runtime refactors can't change the wire.`,
        });
        return;
      }
    }
    if (isReader && !statementTypeOnly && SCHEMA_SPECIFIER_RE.test(specifier))
      violations.push({
        rule: 54,
        file: posix,
        line: idx + 1,
        message: `imports the schema module "${specifier}" by value, which loads Zod. Readers import its types with \`import type\`, and validate nothing.`,
      });
  });
}

// ---------- Rule 60: one writer for session history ----------

const HISTORY_OWNER = "packages/eve/src/harness/session-machine/history.ts";
/** Assembles a legacy snapshot from stored history; it changes nothing. */
const HISTORY_ASSEMBLY_FILES = new Set([
  "packages/eve/src/execution/legacy-session/completion-step.ts",
]);
// A spread of a session followed, in the same object, by its history: with other properties between,
// or the shorthand `{ ...session, history }`.
const SESSION_HISTORY_WRITE_RE = /\.\.\.\s*(?:[\w.]*\.)?session(?![\w.])[^{}]*?\bhistory\s*[:,}]/g;

/** @param {string} posix @param {string} content @param {Violation[]} violations */
function checkHistoryWriter(posix, content, violations) {
  if (
    !posix.startsWith(EVE_SRC) ||
    posix === HISTORY_OWNER ||
    HISTORY_ASSEMBLY_FILES.has(posix) ||
    posix.startsWith("packages/eve/src/internal/testing/") ||
    posix.endsWith(".test.ts")
  )
    return;
  for (const match of content.matchAll(SESSION_HISTORY_WRITE_RE)) {
    violations.push({
      rule: 60,
      file: posix,
      line: content.slice(0, match.index).split("\n").length,
      message:
        "writes session history directly. Change it with `changeHistory(session, { append | extend | repaired | rewrite })` from `#harness/session-machine/history.js`, or return `history` from a transition.",
    });
  }
}

// ---------- Rule 65: browser entries reach no Node builtin ----------

const BROWSER_ENTRIES = [
  "packages/eve/src/client/index.ts",
  "packages/eve/src/react/index.ts",
  "packages/eve/src/vue/index.ts",
  "packages/eve/src/svelte/index.ts",
  "packages/eve/src/solid/index.ts",
  "packages/eve/src/public/events/index.ts",
  "packages/eve/src/internal/legacy-events.ts",
];
const NODE_BUILTINS = new Set(require("node:module").builtinModules);

/** @param {any} source */
function valueImportSpecifiers(source) {
  /** @type {string[]} */
  const specifiers = [];
  const visit = (/** @type {any} */ node) => {
    if (
      (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(node) && !node.isTypeOnly)
    ) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

/**
 * The eve source file a specifier names, or undefined for external packages and
 * the vendored `#compiled/*` tree, which this rule doesn't follow.
 *
 * @param {string} specifier @param {string} from
 */
function resolveEveSource(specifier, from) {
  if (specifier.startsWith("#compiled/")) return undefined;
  if (specifier.startsWith("#"))
    return `packages/eve/src/${specifier.slice(1).replace(/\.js$/, ".ts")}`;
  if (specifier.startsWith("."))
    return toPosix(join(dirname(from), specifier)).replace(/\.js$/, ".ts");
  return undefined;
}

/** @returns {Promise<Violation[]>} */
async function checkBrowserEntries() {
  /** @type {Violation[]} */
  const violations = [];
  /** @type {Map<string, string | undefined>} file → the file that first imported it */
  const parents = new Map(BROWSER_ENTRIES.map((entry) => [entry, undefined]));
  const queue = [...BROWSER_ENTRIES];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.shift());
    const source = ts.createSourceFile(
      file,
      await readFile(join(REPO_ROOT, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const specifier of valueImportSpecifiers(source)) {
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

// ---------- Rule 66: the host-neutral core doesn't import Workflow ----------

const HOST_NEUTRAL_FILES = new Set([
  "packages/eve/src/execution/hosts.ts",
  "packages/eve/src/execution/tool-stub-host.ts",
  "packages/eve/src/execution/session/program.ts",
  "packages/eve/src/execution/session/turn.ts",
  "packages/eve/src/execution/session/active-turn.ts",
  "packages/eve/src/execution/session/state-cursor.ts",
  "packages/eve/src/execution/session/input-queue.ts",
  "packages/eve/src/execution/session/next-input.ts",
  "packages/eve/src/execution/session/turn-step.ts",
  "packages/eve/src/execution/session/owner-boot.ts",
  "packages/eve/src/execution/session/checkpoint.ts",
  "packages/eve/src/execution/session/step-state-delta.ts",
  "packages/eve/src/execution/session-inbox/inbox.ts",
]);
/** Workflow's side of a port that lives outside `execution/workflow-host/`. */
const WORKFLOW_PORT_MODULES = new Set([
  "#execution/session/workflow-host.js",
  "#execution/session-inbox/workflow-transport.js",
]);
/** Directories whose every file is host-neutral: the in-process test host runs sessions without Workflow. */
const HOST_NEUTRAL_DIRS = ["packages/eve/src/execution/in-process/"];
const WORKFLOW_RUNTIME_SPECIFIER_RE =
  /^(?:#compiled\/@workflow\/|#internal\/workflow(?:-bundle)?\/|@workflow\/|workflow(?:\/|$)|#runtime\/attributes\/emit\.js$)/;
/** Each import's specifier and line, static or lazy, wherever its quotes fall. */
const RULE66_IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;

/**
 * A relative specifier as the `#` alias that names the same module under `packages/eve/src/`
 * (`../workflow-runtime.js` from `execution/session/` is `#execution/workflow-runtime.js`), so
 * rule 66 checks both spellings alike. Other specifiers pass through unchanged.
 *
 * @param {string} file @param {string} specifier
 */
function aliasOfSpecifier(file, specifier) {
  if (!specifier.startsWith(".")) return specifier;
  const resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
  return resolved.startsWith(EVE_SRC) ? `#${resolved.slice(EVE_SRC.length)}` : resolved;
}

/** @param {string} posix @param {string[]} lines @param {Violation[]} violations */
function checkHostNeutralImports(posix, lines, violations) {
  if (posix.endsWith(".test.ts")) return;
  if (!HOST_NEUTRAL_FILES.has(posix) && !HOST_NEUTRAL_DIRS.some((dir) => posix.startsWith(dir)))
    return;
  const text = lines.join("\n");
  for (const match of text.matchAll(RULE66_IMPORT_RE)) {
    const specifier = aliasOfSpecifier(posix, match[1]);
    if (
      !WORKFLOW_RUNTIME_SPECIFIER_RE.test(specifier) &&
      specifier !== "#execution/workflow-runtime.js" &&
      !specifier.startsWith("#execution/workflow-host/") &&
      !WORKFLOW_PORT_MODULES.has(specifier)
    )
      continue;
    violations.push({
      rule: 66,
      file: posix,
      line: text.slice(0, match.index).split("\n").length,
      message:
        "imports Workflow into the host-neutral core. Reach Workflow through a host port or the host registry (`execution/hosts.ts`), and implement Workflow's side under `execution/workflow-host/`.",
    });
  }
}

// ---------- Rule 69: no workspace package resolved from npm in pnpm-lock.yaml ----------

/** @param {Set<string>} workspacePackageNames @returns {Promise<Violation[]>} */
async function checkWorkspacePackagesNotFromRegistry(workspacePackageNames) {
  /** @type {Violation[]} */
  const violations = [];
  const lines = (await readFile(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8")).split(/\r?\n/);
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
    if (!workspacePackageNames.has(name) || rawKey.slice(atIdx + 1).startsWith("file:")) continue;
    violations.push({
      rule: 69,
      file: "pnpm-lock.yaml",
      line: idx + 1,
      message: `workspace package "${name}" resolved from npm as "${rawKey}". Third-party peer dependencies that resolve to a published workspace version pass on main but break release PRs when \`pnpm update\` tries to fetch the unpublished next version. Map "${name}" to \`workspace:*\` under \`overrides\` in pnpm-workspace.yaml and regenerate pnpm-lock.yaml.`,
    });
  }
  return violations;
}

// ---------- Rule 45: which imports a provided tool may name ----------

const EVE_PACKAGE_EXPORTS = require(join(REPO_ROOT, "packages/eve/package.json")).exports;
/** The `#` specifier eve's own source uses for one exported module, such as `#public/tools/index.js`. */
const EVE_PUBLIC_ENTRY_SPECIFIERS = new Set(
  Object.values(EVE_PACKAGE_EXPORTS)
    .map((target) => {
      const types =
        typeof target === "object" && target !== null ? Reflect.get(target, "types") : undefined;
      const match = typeof types === "string" ? /^\.\/dist\/src\/(.+)\.d\.ts$/.exec(types) : null;
      return match === null ? undefined : `#${match[1]}.js`;
    })
    .filter((specifier) => specifier !== undefined),
);
/** What an authored body imports as `workflow`, plus the not-yet-public tool schema helper. */
const PROVIDED_TOOL_EXTRA_IMPORTS = new Set([
  "#compiled/@workflow/core/index.js",
  "#tools/schema.js",
]);

/** @param {string} line */
function importOf(line) {
  return /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/.exec(line)?.[1] ?? "";
}

/** @param {string} specifier */
function isProvidedToolImportAllowed(specifier) {
  return (
    EVE_PUBLIC_ENTRY_SPECIFIERS.has(specifier) ||
    PROVIDED_TOOL_EXTRA_IMPORTS.has(specifier) ||
    specifier.startsWith("#tools/provided/") ||
    specifier.startsWith("./")
  );
}

// ---------- Workspace packages ----------

/** @returns {Promise<Set<string>>} */
async function readWorkspacePackageNames() {
  const packageNames = new Set();
  for (const dir of await readWorkspacePackageDirs()) {
    const packageJson = await readJsonIfExists(join(REPO_ROOT, dir, "package.json"));
    if (packageJson?.name) packageNames.add(packageJson.name);
  }
  return packageNames;
}

/** @returns {Promise<string[]>} */
async function readWorkspacePackageDirs() {
  const workspace = loadYaml(await readFile(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"));
  const includeDirs = new Set();
  const excludeDirs = new Set();
  for (const rawPattern of workspace?.packages ?? []) {
    const excluded = rawPattern.startsWith("!");
    const pattern = (excluded ? rawPattern.slice(1) : rawPattern).replace(/\/+$/, "");
    const dirs = [];
    for await (const manifest of glob(`${pattern}/package.json`, { cwd: REPO_ROOT }))
      dirs.push(toPosix(dirname(manifest)));
    if (!excluded && dirs.length === 0)
      throw new Error(`Workspace package pattern "${rawPattern}" matched no package.json files.`);
    for (const dir of dirs) (excluded ? excludeDirs : includeDirs).add(dir);
  }
  excludeDirs.forEach((dir) => includeDirs.delete(dir));
  return [...includeDirs].sort();
}

/** @param {string} path */
async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

// ---------- Reporting ----------

/** The order violations print in: grouped by rule, in the order the rules are listed above. */
const RULE_ORDER = [
  9, 13, 19, 21, 23, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 37, 38, 43, 44, 45, 46, 47, 49, 50, 51,
  52, 53, 54, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 55, 67, 68, 69,
];

class RuleViolations {
  /** @type {Map<number, Violation[]>} */
  #byRule = new Map();

  /** @param {number} rule */
  list(rule) {
    if (!this.#byRule.has(rule)) this.#byRule.set(rule, []);
    return /** @type {Violation[]} */ (this.#byRule.get(rule));
  }

  /** @param {Violation} violation */
  add(violation) {
    this.list(violation.rule).push(violation);
  }

  /** @param {readonly Violation[]} violations */
  addAll(violations) {
    for (const violation of violations) this.add(violation);
  }

  ordered() {
    return RULE_ORDER.flatMap((rule) => this.#byRule.get(rule) ?? []);
  }
}

/**
 * Compares per-file counts against a baseline and returns the offending
 * entries. Files whose count exceeds the baseline (or are absent from it)
 * are reported as additions; baselines never increase.
 *
 * @param {Map<string, number>} current @param {CountBaseline} baseline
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

/** @param {readonly Violation[]} violations */
function printViolations(violations) {
  for (const v of violations)
    process.stderr.write(
      `  [rule ${v.rule}] ${v.line ? `${v.file}:${v.line}` : v.file}\n    ${v.message}\n`,
    );
}

// ---------- Entry point ----------

/**
 * Applies every per-line rule to one file, reporting the lines each matches.
 *
 * @param {readonly LineRule[]} rules @param {string} path @param {string[]} lines
 * @param {RuleViolations} found
 */
function applyLineRules(rules, path, lines, found) {
  for (const rule of rules) {
    if (rule.files !== undefined && !rule.files(path)) continue;
    if (rule.exclude?.(path) === true) continue;
    lines.forEach((line, index) => {
      if (rule.allow?.(line, path) === true) return;
      const match = typeof rule.pattern === "string" ? null : rule.pattern.exec(line);
      if (typeof rule.pattern === "string" ? !line.includes(rule.pattern) : match === null) return;
      found.add({
        rule: rule.id,
        file: path,
        line: index + 1,
        message:
          typeof rule.message === "function"
            ? rule.message(/** @type {RegExpExecArray} */ (match), path)
            : rule.message,
      });
    });
  }
}

/**
 * Walks the working copy once and feeds each TypeScript file through the
 * per-file rules, collecting the counts the baselined rules compare.
 *
 * @param {Record<string, any>} baseline @param {RuleViolations} found
 */
async function scanRepo(baseline, found) {
  const rules = lineRules(baseline);
  const inlineFactRe = await loadInlineFactRe();
  const rule25Allowlist = new Set(baseline.rule25_installRuntimeArtifactsAllowlist);
  const rule21Allowlist = new Set(baseline.rule21_authoredNameAllowlist ?? []);
  const scan = {
    symlinks: /** @type {string[]} */ ([]),
    rule13: /** @type {Map<string, number>} */ (new Map()),
    rule19: /** @type {Set<string>} */ (new Set()),
    rule19Lines: /** @type {Map<string, number>} */ (new Map()),
    rule23: /** @type {Map<string, number>} */ (new Map()),
    rule25: /** @type {Map<string, number>} */ (new Map()),
    rule51: /** @type {Map<string, number>} */ (new Map()),
  };

  for await (const { absPath, relPath, stat } of walkFiles(REPO_ROOT)) {
    const path = toPosix(relPath);
    if (stat.isSymbolicLink()) {
      scan.symlinks.push(path);
      continue;
    }
    if (!isTsLike(path)) continue;
    const content = await readFile(absPath, "utf8");
    const lines = content.split(/\r?\n/);

    applyLineRules(rules, path, lines, found);
    /** @type {Violation[]} */
    const fileViolations = [];
    checkAuthoredIdentity(path, lines, rule21Allowlist, fileViolations);
    checkScaffoldBoundary(path, lines, fileViolations);
    checkSandboxProviderDefinition(path, lines, fileViolations);
    checkInstrumentationBoundary(path, content, fileViolations);
    checkContractImports(path, lines, fileViolations);
    checkTracingBoundary(path, lines, fileViolations);
    checkHistoryWriter(path, content, fileViolations);
    checkHostNeutralImports(path, lines, fileViolations);
    checkFacts(path, content, lines, scan.rule51, inlineFactRe, fileViolations);
    found.addAll(fileViolations);

    const count = (/** @type {RegExp} */ pattern) =>
      lines.reduce((total, line) => total + (pattern.test(line) ? 1 : 0), 0);
    const spreadTernaries = count(/\.\.\.\([^()\n]*\?[^()\n]*:\s*\{/);
    if (spreadTernaries > 0) scan.rule13.set(path, spreadTernaries);
    const unknownCasts = count(/\bas\s+unknown\s+as\b/);
    if (unknownCasts > 0) scan.rule23.set(path, unknownCasts);
    const runtimeSessionCalls = count(
      /\b(installBundledCompiledArtifacts|resetBundledCompiledArtifacts|clearProcessDefaultRuntimeSession)\b/,
    );
    if (runtimeSessionCalls > 0 && !rule25Allowlist.has(path))
      scan.rule25.set(path, runtimeSessionCalls);
    lines.forEach((line, index) => {
      if (!/new\s+AsyncLocalStorage\s*[<(]/.test(line)) return;
      scan.rule19.add(path);
      if (!scan.rule19Lines.has(path)) scan.rule19Lines.set(path, index + 1);
    });
  }
  return scan;
}

/** @param {Record<string, any>} baseline @param {{ symlinks: string[]; rule13: Map<string, number>; rule19: Set<string>; rule19Lines: Map<string, number>; rule23: Map<string, number>; rule25: Map<string, number>; rule51: Map<string, number> }} scan @param {RuleViolations} found */
function reportCountBaselines(baseline, scan, found) {
  for (const file of scan.symlinks)
    found.add({
      rule: 9,
      file,
      message: `symlink detected. Symlinks are forbidden — they are too unpredictable for a framework to rely on. Replace it with a real file or a small loader that references the canonical location.`,
    });
  for (const { file, was, now } of diffCounts(scan.rule13, baseline.rule13_spreadTernaryByFile))
    found.add({
      rule: 13,
      file,
      message: `${now} spread-ternary object composition${now === 1 ? "" : "s"} detected (baseline: ${was}). Replace \`...(cond ? {} : { key: value })\` with explicit assignment: declare the object, then \`if (cond) obj.key = value;\` (or use the conditional form for the *value* not the spread).`,
    });
  for (const file of scan.rule19) {
    if (new Set(baseline.rule19_asyncLocalStorageAllowlist).has(file)) continue;
    found.add({
      rule: 19,
      file,
      line: scan.rule19Lines.get(file),
      message: `\`new AsyncLocalStorage()\` outside the allowlist. All ambient runtime state must flow through the unified EveContext (one AsyncLocalStorage). If you genuinely need a new ALS, justify it in code review and add this file to scripts/guard-invariants-baseline.json under "rule19_asyncLocalStorageAllowlist".`,
    });
  }
  for (const { file, was, now } of diffCounts(scan.rule23, baseline.rule23_unknownCastByFile))
    found.add({
      rule: 23,
      file,
      message: `${now} \`as unknown as T\` cast${now === 1 ? "" : "s"} detected (baseline: ${was}). Avoid double casts through \`unknown\` — they hide real type errors. Try a direct \`as T\`, fix the source type, or thread a properly typed parameter through. To lower the baseline after a cleanup, regenerate the baseline file. The baseline may shrink, never grow.`,
    });
  for (const [file, count] of scan.rule25)
    found.add({
      rule: 25,
      file,
      message: `${count} call${count === 1 ? "" : "s"} to install/reset/clear runtime-session helpers. Tests must scope runtime state through createTestRuntime().run(fn) / runAsSession(init, fn) / withRuntimeSession(...). Direct calls mutate the process-default RuntimeSession and leak state across tests.`,
    });
  const factBaseline = baseline.rule51_factBuildersByFile ?? {};
  for (const file of new Set([...scan.rule51.keys(), ...Object.keys(factBaseline)])) {
    const now = scan.rule51.get(file) ?? 0;
    const was = factBaseline[file] ?? 0;
    if (now === was) continue;
    found.add({
      rule: 51,
      file,
      message:
        now > was
          ? `builds session facts in ${now} place${now === 1 ? "" : "s"} (baseline: ${was}). Only the kernel (\`harness/session-machine/\`, \`harness/hitl/\`) builds facts: return them from a transition and commit what it returns. A relay payload uses \`relayEvent\`.`
          : `builds session facts in ${now} place${now === 1 ? "" : "s"}, fewer than its baseline (${was}). Lower \`rule51_factBuildersByFile\` in scripts/guard-invariants-baseline.json.`,
    });
  }
}

async function main() {
  const baseline = JSON.parse(await readFile(BASELINE_PATH, "utf8"));
  const found = new RuleViolations();
  const problems = await scanRepo(baseline, found);
  reportCountBaselines(baseline, problems, found);

  const workspacePackageNames = await readWorkspacePackageNames();
  found.addAll(await checkChangesetPackageNames(workspacePackageNames));
  found.addAll(await checkVendoredCompiledPackageJson());
  found.addAll(await checkRemovedCliReferences());
  found.addAll(await checkResearchFrontmatter());
  found.addAll(await checkPhaseBoundary());
  found.addAll(await checkNestedEveBuild());
  found.addAll(await checkFrameworkActionIdentity());
  found.addAll(await checkBrowserEntries());
  for (const issue of await checkPublicExports()) found.add({ rule: 55, ...issue });
  found.addAll(await checkComments());
  found.addAll(await checkWorkspacePackagesNotFromRegistry(workspacePackageNames));

  const violations = found.ordered();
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

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

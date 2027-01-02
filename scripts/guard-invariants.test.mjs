import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { collectComments } from "./comment-policy.mjs";
import { createSourceFileCache, createTsProgram, declarationsOf } from "./guard-ast.mjs";
import {
  checkRule103NitroHostRouteInvariants,
  checkRule93PackagingAndCiIntegrity,
} from "./guard-invariants.mjs";
import {
  checkAdapterBoundary,
  checkDomainImports,
  checkRule13,
  checkRule19,
  checkRule21,
  checkRule23,
  checkRule25,
  checkRule26,
  checkRule28,
  checkRule43,
  checkRule44,
  checkRule50,
  checkRule51,
  checkRule53,
  checkRule58,
  checkRule60,
  checkRule62,
  checkRule66,
  checkRule70,
  checkRule71,
  checkRule73,
  checkRule90,
  checkRule94,
  checkRule95,
  checkRule96WorkflowQuarantine,
  checkRule97NoFunctionToStringCacheKey,
  checkRule98NoHarnessLayerPrepareHooks,
  checkRule99NitroProductionOnly,
  checkRule101RuntimeValueSccs,
  checkRule102PhaseDag,
  collectRule101ValueImports,
  findRuntimeValueSccs,
  checkWorkflowBoundary,
  WORKFLOW_ENTRY_CALLERS,
  WORKFLOW_QUARANTINE_FILES,
} from "./guard-syntax-rules.mjs";

const api = new API();
after(() => api.close());

const makeFile = (posix, content) =>
  createSourceFileCache(api).createFile(posix, `/repo/${posix}`, content);

test("rule 13 detects parenthesized, unparenthesized, and multiline spread ternaries without false positives", () => {
  const state = { baseline: {}, current: new Map() };
  checkRule13(
    makeFile(
      "packages/eve/src/a.ts",
      `const x = {
        ...((cond ? {} : { a: 1 })),
        ...(cond
          ? { b: 2 }
          : { c: 3 }),
        a: 1, ...cond ? { d: 4 } : {},
        ...cond
          ? { e: 5 }
          : {},
        ...(cond ? obj : {}),
        // ...(cond ? {} : { ignored: true })
      };`,
    ),
    state,
  );
  assert.equal(state.current.get("packages/eve/src/a.ts"), 4);
});

test("rule 19 flags new AsyncLocalStorage(), value imports of async_hooks, and nodeBuiltin('node:async_hooks') while ignoring type imports, comments, and strings", () => {
  const state = { allowlist: new Set(), current: new Set(), lines: new Map() };
  checkRule19(
    makeFile(
      "packages/eve/src/a.ts",
      `// new AsyncLocalStorage()
       import type { AsyncLocalStorage } from "node:async_hooks";
       import type * as AsyncHooks from "node:async_hooks";
       const s = "new AsyncLocalStorage() node:async_hooks";`,
    ),
    state,
  );
  assert.equal(state.current.size, 0);

  checkRule19(
    makeFile("packages/eve/src/b.ts", `const als = new AsyncLocalStorage<string>();`),
    state,
  );
  assert.ok(state.current.has("packages/eve/src/b.ts"));

  checkRule19(
    makeFile(
      "packages/eve/src/c.ts",
      `import { AsyncLocalStorage } from "node:async_hooks";
       const snap = AsyncLocalStorage.snapshot();`,
    ),
    state,
  );
  assert.ok(state.current.has("packages/eve/src/c.ts"));

  checkRule19(makeFile("packages/eve/src/d.ts", `import * as ah from "async_hooks";`), state);
  assert.ok(state.current.has("packages/eve/src/d.ts"));

  checkRule19(
    makeFile("packages/eve/src/e.ts", `const mod = nodeBuiltin("node:async_hooks");`),
    state,
  );
  assert.ok(state.current.has("packages/eve/src/e.ts"));
});

test("rule 21 flags top-level authored name/id on define* calls and ignores nested keys", () => {
  const violations = [];
  checkRule21(
    makeFile(
      "apps/demo/agent/tools/search.ts",
      `export default defineTool({
        name: "search",
        inputSchema: { properties: { name: { type: "string" } } },
      });`,
    ),
    new Set(),
    violations,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0].line, 2);

  const ok = [];
  checkRule21(
    makeFile(
      "apps/demo/agent/tools/search.ts",
      `export default defineTool({
        description: "search",
        inputSchema: { properties: { name: { type: "string" } } },
      });`,
    ),
    new Set(),
    ok,
  );
  assert.equal(ok.length, 0);
});

test("rule 23 counts AST double casts through unknown including commented casts", () => {
  const state = { baseline: {}, current: new Map() };
  checkRule23(
    makeFile(
      "packages/eve/src/a.ts",
      `const s = "x as unknown as Foo";
       const a = (x as unknown) as Foo;
       const b = y as /* reason */ unknown as Bar;`,
    ),
    state,
  );
  assert.equal(state.current.get("packages/eve/src/a.ts"), 2);
});

test("rule 25 flags only actual call expressions, not strings or declarations", () => {
  const state = { allowlist: new Set(), new: new Map() };
  checkRule25(
    makeFile(
      "packages/eve/src/a.ts",
      `import { installBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
       const code = "installBundledCompiledArtifacts(x)";`,
    ),
    state,
  );
  assert.equal(state.new.size, 0);

  checkRule25(makeFile("packages/eve/src/b.ts", `installBundledCompiledArtifacts(bundle);`), state);
  assert.equal(state.new.get("packages/eve/src/b.ts"), 1);
});

test("rule 26 flags loadContext() as ContextContainer", () => {
  const violations = [];
  checkRule26(
    makeFile("packages/eve/src/a.ts", `const ctx = (loadContext()) as ContextContainer;`),
    violations,
  );
  assert.equal(violations.length, 1);
});

test("rule 28 checks real imports in scaffold files and ignores template strings", () => {
  const violations = [];
  checkRule28(
    makeFile(
      "packages/eve/src/setup/scaffold/template.ts",
      `import { readFile } from "node:fs/promises";
       const tpl = \`import React from "react";\`;`,
    ),
    violations,
  );
  assert.equal(violations.length, 0);

  checkRule28(
    makeFile(
      "packages/eve/src/setup/scaffold/bad.ts",
      `import { something } from "#execution/session/runtime-session.js";`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
});

test("rule 43 blocks subagent imports in generic session plumbing", () => {
  const violations = [];
  checkRule43(
    makeFile(
      "packages/eve/src/execution/session/input-queue.ts",
      `import { foo } from "../../subagents/run.js";`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
});

test("rule 50 keeps requests storage private with only the save and migration exceptions", () => {
  for (const file of [
    "packages/eve/src/execution/new-step.ts",
    "packages/eve/src/harness/other.ts",
  ]) {
    const violations = [];
    checkRule50(
      makeFile(file, 'import { writeHitlState as save } from "#harness/hitl/requests.js";'),
      violations,
    );
    assert.equal(violations.length, 1);
    assert.equal(violations[0].rule, 50);

    const readers = [];
    checkRule50(makeFile(file, 'import { readHitlState } from "#harness/hitl/index.js";'), readers);
    checkRule50(
      makeFile(file, 'import { holdsHitlRequests } from "#harness/hitl/view.js";'),
      readers,
    );
    assert.equal(readers.length, 0);
  }

  const relativeViolations = [];
  checkRule50(
    makeFile(
      "packages/eve/src/harness/other.ts",
      'import { writeHitlState } from "./hitl/requests.js";',
    ),
    relativeViolations,
  );
  assert.equal(relativeViolations.length, 1);

  for (const file of [
    "packages/eve/src/harness/session-machine/commit.ts",
    "packages/eve/src/backcompat/checkpoints/checkpoint-migrations.ts",
  ]) {
    const violations = [];
    checkRule50(
      makeFile(file, 'import * as requests from "#harness/hitl/requests.js";'),
      violations,
    );
    assert.equal(violations.length, 0);
  }
});

test("rule 51 counts fact builder imports, member commitOf calls, and inline fact objects", () => {
  const state = { current: new Map(), violations: [] };
  checkRule51(
    makeFile(
      "packages/eve/src/execution/bad.ts",
      `import { state } from "../harness/session-machine/state.js";
       import { buildCallStarted, usageOf } from "#harness/call-facts.js";
       const x = { "type": "call.started", id: "1" };
       c.commitOf([]);`,
    ),
    new Set(["call.started"]),
    state,
  );
  assert.equal(state.violations.length, 1);
  assert.equal(state.current.get("packages/eve/src/execution/bad.ts"), 3);
});

test("rule 53/54 allows statement-level import type and rejects inline type-only imports", () => {
  const ok = [];
  checkRule53(
    makeFile(
      "packages/eve/src/client/reader.ts",
      `import type {
         SomeSchema,
       } from "#protocol/session-events/schemas.js";`,
    ),
    ok,
  );
  assert.equal(ok.length, 0);

  const inlineType = [];
  checkRule53(
    makeFile(
      "packages/eve/src/client/reader.ts",
      `import { type SomeSchema } from "#protocol/session-events/schemas.js";`,
    ),
    inlineType,
  );
  assert.equal(inlineType.length, 1);
  assert.equal(inlineType[0].rule, 54);
});

test("rule 58 detects nitro.options assignments and array mutations", () => {
  const violations = [];
  checkRule58(
    makeFile(
      "packages/eve/src/internal/build/bad.ts",
      `nitro.options.externals = {};
       nitro.options.plugins.push("x");`,
    ),
    violations,
  );
  assert.equal(violations.length, 2);
});

test("rule 60 detects direct session history writes including computed keys", () => {
  const violations = [];
  checkRule60(
    makeFile(
      "packages/eve/src/execution/bad.ts",
      `const next = { ...state.session, ["history"]: [] };`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
});

test("rule 62 catches both bare and namespace-qualified mintClearance calls", () => {
  const violations = [];
  checkRule62(
    makeFile(
      "packages/eve/src/execution/bad.ts",
      `import * as gate from "#harness/clearance.js";
       gate.mintClearance("id");`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
});

test("rule 70 and 71 enforce kernel import allowlist and synchronicity including for await and await using", () => {
  const v70 = [];
  checkRule70(
    makeFile(
      "packages/eve/src/kernel/bad.ts",
      `import { x } from /* comment */ "../execution/foo.js";
       const mod = import(dynamicPath);`,
    ),
    v70,
  );
  assert.equal(v70.length, 2);

  const v71 = [];
  checkRule71(
    makeFile(
      "packages/eve/src/kernel/bad.ts",
      `async function run(xs: any) {
         for await (const x of xs) {}
         await using r = xs;
       }`,
    ),
    v71,
  );
  assert.equal(v71.length, 3);
});

test("rule 73 blocks #backcompat and eve/internal/legacy-events imports from kernel/harness/definitions/embed", () => {
  const violations = [];
  checkRule73(
    makeFile(
      "packages/eve/src/harness/bad.ts",
      `import { a } from "#backcompat/v26/legacy-events.js";
       import { b } from "eve/internal/legacy-events";
       import { c } from "../backcompat/v26/legacy-events.js";`,
    ),
    violations,
  );
  assert.equal(violations.length, 3);

  const allowed = [];
  checkRule73(
    makeFile("packages/eve/src/execution/ok.ts", `import { b } from "eve/internal/legacy-events";`),
    allowed,
  );
  assert.equal(allowed.length, 0);
});

test("collectComments handles contextual-keyword division, control-flow regexes, and U+2028/U+2029 line terminators", () => {
  const file = makeFile(
    "packages/eve/src/sample.ts",
    `const half = type / 2; // hidden-1
const h = x.default / 2; // hidden-2
if (cond) /a[//]b/.test(url);
if (cond) /a[/*]b/.test(url); // after-regex`,
  );
  const comments = collectComments(file.getAst()).map((c) => c.text);
  assert.deepEqual(comments, ["// hidden-1", "// hidden-2", "// after-regex"]);

  for (const sep of ["\u2028", "\u2029"]) {
    const unicodeFile = makeFile("packages/eve/src/unicode.ts", `// first${sep}// second`);
    assert.deepEqual(
      collectComments(unicodeFile.getAst()).map((c) => c.text),
      ["// first", "// second"],
    );
  }
});

test("createTsProgram isolates NodeNext and Bundler programs in one API session (combined vs standalone parity)", () => {
  const dir = mkdtempSync(join(tmpdir(), "eve-guard-ast-parity-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module" }));
    const globalPath = join(dir, "global.ts");
    const entryPath = join(dir, "index.ts");
    writeFileSync(globalPath, "/** Global doc. */\ninterface SharedGlobal { value: string; }\n");
    writeFileSync(
      entryPath,
      '/// <reference path="./global.ts" />\nexport interface PublicApi { shared: SharedGlobal; }\n',
    );

    const resolveSharedGlobal = (program) => {
      const { checker } = program.getProject();
      const entrySf = program.getSourceFile(entryPath);
      const moduleSym = checker.getSymbolAtLocation(entrySf);
      const apiSym = checker.getExportsOfModule(moduleSym).find((s) => s.name === "PublicApi");
      const [apiDecl] = declarationsOf(apiSym);
      const prop = apiDecl.members[0];
      const typeNode = prop.type;
      const refSym = checker.getSymbolAtLocation(typeNode.typeName);
      return {
        resolvedToGlobal: declarationsOf(refSym).some(
          (d) => d.getSourceFile().fileName === globalPath,
        ),
        isExternalModule: ts.isExternalModule(program.getSourceFile(globalPath)),
      };
    };

    const standaloneResult = (() => {
      using standaloneApi = new API();
      using standalone = createTsProgram(standaloneApi, [entryPath], { bundler: true });
      return resolveSharedGlobal(standalone);
    })();

    using nodeNext = createTsProgram(api, [entryPath, globalPath]);
    using combined = createTsProgram(api, [entryPath], { bundler: true });
    assert.equal(nodeNext.getSourceFile(globalPath)?.fileName, globalPath);
    const combinedResult = resolveSharedGlobal(combined);

    assert.equal(standaloneResult.resolvedToGlobal, true);
    assert.equal(standaloneResult.isExternalModule, false);
    assert.deepEqual(combinedResult, standaloneResult);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rules 74–79 reject upward and cross-domain imports without changing test access", () => {
  const cases = [
    ["protocol/example.ts", 'import type { T } from "#channel/types.js";', 74],
    ["protocol/example.ts", 'export * from "../internal/feature.js";', 74],
    ["protocol/example.ts", 'import("#execution/host.js");', 74],
    ["client/example.ts", 'import("#channel/session.js");', 75],
    ["client/example.ts", 'export * from "../internal/feature.js";', 75],
    ["client/example.ts", 'import("#execution/host.js");', 75],
    ["client/example.ts", 'type T = import("#cli/types.js").T;', 75],
    ["shared/example.ts", 'export * from "#public/index.js";', 76],
    ["shared/example.ts", 'import { x } from "#internal/feature.js";', 76],
    ["shared/example.ts", 'import { x } from "#context/container.js";', 76],
    ["shared/example.ts", 'import { x } from "#protocol/routes.js";', undefined],
    ["shared/example.ts", 'import type { T } from "#context/session-context.js";', undefined],
    ["internal/example.ts", 'import("../cli/dev/env.js");', 77],
    ["setup/example.ts", 'import("#cli/dev/env.js");', 77],
    ["evals/example.ts", 'import("#cli/dev/env.js");', 77],
    ["testing/example.ts", 'import("#cli/dev/env.js");', undefined],
    ["execution/example.ts", 'import("../testing/fixture.js");', 79],
    ["testing/example.ts", 'import("#testing/fixture.js");', undefined],
    ["execution/example.test.ts", 'import("#testing/fixture.js");', undefined],
    ["execution/example.ts", 'import("#computer-use/commands.js");', 78],
    ["public/internal/git.ts", 'export * from "#extensions/git/extension/lib/tooling.js";', 78],
    ["public/internal/git.ts", 'export * from "#shared/github-tooling.js";', undefined],
    ["public/internal/git.ts", 'export * from "#extensions/new-extension/index.js";', 78],
    ["client/example.ts", 'import("#evals/runner/run-evals.js");', 78],
    ["cli/run.ts", 'import("#evals/runner/run-evals.js");', undefined],
    ["evals/cli/eval-client.ts", 'import("#evals/mock.js");', undefined],
    ["execution/example.ts", 'import("#self-modification/setup.js");', 78],
    ["setup/example.ts", 'import("#self-modification/setup.js");', undefined],
    ["client/example.test.ts", 'import("#internal/example.js");', undefined],
    ["client/example.ts", 'const template = `import("#internal/example.js");`;', undefined],
    ["harness/example.ts", 'import { x } from "#execution/host.js";', 83],
    ["harness/example.ts", 'import { x } from "#internal/helper.js";', 83],
    ["harness/example.ts", 'import { x } from "#hosts/local/runtime.js";', 83],
    ["harness/example.ts", 'import type { T } from "#execution/core-host.js";', undefined],
    ["hosts/workflow/example.ts", 'import("#hosts/local/workflow-shim.js");', 84],
    ["hosts/workflow/example.ts", 'import("#hosts/fenced/storage.js");', 84],
    ["hosts/fenced/example.ts", 'import("#hosts/workflow/runtime.js");', 84],
    ["hosts/fenced/example.ts", 'import("#hosts/local/runtime.js");', 84],
    ["hosts/fenced/example.ts", 'import("#embed/core-agent.js");', 84],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkDomainImports(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      expected === undefined ? [] : [expected],
      `${file}: ${code}`,
    );
  }
});

test("rule 80 contains Workflow SDK imports and directives, leaving only exact entry points", () => {
  const cases = [
    ["execution/tool.ts", 'import("@workflow/core");', true],
    ["execution/tool.ts", 'type World = import("@workflow/world").World;', true],
    ["execution/tool.ts", 'export * from "workflow/runtime";', true],
    ["execution/tool.ts", 'import "@workflow/core/runtime";', true],
    ["execution/tool.ts", 'export async function work() { "use workflow"; }', true],
    ["execution/tool.ts", 'export async function step() { "use step"; }', true],
    ["execution/tool.ts", 'const snippet = `"use step";`;', false],
    ["execution/tool.test.ts", 'import("#hosts/workflow/tools/run.js");', false],
    ["hosts/local/new.ts", 'import("#hosts/workflow/tools/run.js");', true],
    ["backcompat/v26/example.ts", 'import "#hosts/workflow/runtime/start.js";', false],
    ["testing/example.ts", 'import "#hosts/workflow/runtime/start.js";', false],
    ["hosts/workflow/runtime/start.ts", 'export * from "workflow/runtime";', false],
    [
      "hosts/runtime/workflow-tool-stubs.ts",
      'import("#hosts/workflow/tool-stub-submission.js"); import("#hosts/workflow/world.js");',
      false,
    ],
    [
      "hosts/runtime/workflow-tool-stubs.ts",
      'import("#hosts/workflow/tool-stub-submission.js"); import("#hosts/workflow/world.js"); import("#hosts/workflow/runtime/workflow-runtime.js");',
      true,
    ],
    ["internal/build/host/other.ts", 'import("#hosts/workflow/flow-route.js");', true],
    ["internal/workflow-build/workflow-core-shim.ts", 'import("@workflow/errors");', false],
    [
      "internal/workflow-build/workflow-core-shim.ts",
      'import("#hosts/workflow/runtime/workflow-runtime.js");',
      true,
    ],
  ];
  for (const [file, code, blocked] of cases) {
    const violations = [];
    checkWorkflowBoundary(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      blocked ? [80] : [],
      `${file}: ${code}`,
    );
  }
});

test("rules 81–82 keep built-in adapters out of runtime and public entries thin", () => {
  const cases = [
    ["hosts/workflow/test-runtime.ts", 'import("../../channels/slack/index.js");', 81],
    ["embed/client.ts", 'export * from "eve/channels/slack";', 81],
    ["channel/surface.ts", 'import("#channels/reply.js");', 81],
    ["internal/example.ts", 'import("#channels/auth.js");', 81],
    [
      "public/experimental/channels/github.ts",
      'export * from "#channels/github/subscriptions.js";',
      undefined,
    ],
    ["execution/runtime.ts", 'import("#channel/adapter.js");', undefined],
    ["public/channels/slack/index.ts", 'export * from "#channels/slack/index.js";', undefined],
    ["public/channels/index.ts", 'export type { Adapter } from "#channel/adapter.js";', undefined],
    ["public/channels/index.ts", "export const implementedHere = () => true;", 82],
    ["public/channels/index.ts", 'export * from "#internal/channel.js";', 82],
    ["public/memory/index.ts", "export const implementedHere = () => true;", 82],
    ["public/memory/index.ts", 'export * from "#memory/index.js";', undefined],
    ["execution/example.ts", 'import("#public/memory/index.js");', 82],
    ["sandbox/providers/docker.ts", 'import("#public/sandbox/provider.js");', 82],
    [
      "sandbox/runtime/bindings/vercel-errors.ts",
      'import("#public/workflow/index.js");',
      undefined,
    ],
    ["tools/provided/sleep.ts", 'import("#public/tools/index.js");', undefined],
    ["public/react/index.ts", 'export * from "#client/frameworks/react/index.js";', undefined],
    ["public/react/index.ts", 'export * from "#client/frameworks/vue/index.js";', 82],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkAdapterBoundary(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      expected === undefined ? [] : [expected],
      `${file}: ${code}`,
    );
  }
});

test("guard allowlists and baselines reference only existing source files", () => {
  const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");
  const eveSrc = join(repoRoot, "packages/eve/src");
  const missing = [];

  for (const [caller, targets] of WORKFLOW_ENTRY_CALLERS.entries()) {
    if (!existsSync(join(eveSrc, caller))) missing.push(`WORKFLOW_ENTRY_CALLERS caller: ${caller}`);
    for (const target of targets) {
      const targetPath = join(eveSrc, "hosts/workflow", target.replace(/\.js$/, ".ts"));
      if (!existsSync(targetPath)) {
        missing.push(`WORKFLOW_ENTRY_CALLERS target: hosts/workflow/${target}`);
      }
    }
  }

  const baseline = JSON.parse(
    readFileSync(join(repoRoot, "scripts/guard-invariants-baseline.json"), "utf8"),
  );
  for (const [key, value] of Object.entries(baseline)) {
    if (key.startsWith("_")) continue;
    if (key === "rule101_runtimeValueSccs") {
      for (const scc of value) {
        for (const rel of scc) {
          if (!existsSync(join(eveSrc, rel))) missing.push(`${key}: ${rel}`);
        }
      }
      continue;
    }
    const paths = Array.isArray(value) ? value : Object.keys(value);
    for (const rel of paths) {
      if (!existsSync(join(repoRoot, rel))) missing.push(`${key}: ${rel}`);
    }
  }

  assert.deepEqual(missing, []);
});

test("rule 44 blocks sandbox orchestration imports inside sandbox bindings and providers", () => {
  const cases = [
    ["sandbox/runtime/bindings/docker.ts", 'import "#sandbox/ensure.js";', [44]],
    ["sandbox/runtime/bindings/docker.ts", 'import "#sandbox/prewarm.js";', [44]],
    [
      "sandbox/providers/docker.ts",
      'import "#sandbox/ensure.js"; export const p = defineSandboxProvider({});',
      [44],
    ],
    [
      "sandbox/providers/default.ts",
      'import "#sandbox/state.js"; export const p = defineSandboxProvider({});',
      [],
    ],
    ["sandbox/runtime/bindings/docker.ts", 'import "#sandbox/contracts/provider.js";', []],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkRule44(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      expected,
      `${file}: ${code}`,
    );
  }
});

test("rule 66 counts #hosts/workflow/* imports in host-neutral/local files and still rejects workflow ports", () => {
  const state = { current: new Map() };
  const violations = [];
  checkRule66(
    makeFile(
      "packages/eve/src/execution/session/state-cursor.ts",
      'import "#hosts/workflow/session/emit-data-step.js";\nimport "#hosts/workflow/session/handoff.js";',
    ),
    violations,
    state,
  );
  assert.deepEqual(violations, []);
  assert.equal(state.current.get("packages/eve/src/execution/session/state-cursor.ts"), 2);

  checkRule66(
    makeFile(
      "packages/eve/src/hosts/local/runs.ts",
      'import "#hosts/workflow/session/workflow-host.js";',
    ),
    violations,
    state,
  );
  assert.deepEqual(
    violations.map(({ rule }) => rule),
    [66],
  );
  assert.equal(state.current.get("packages/eve/src/hosts/local/runs.ts"), 1);
});

test("rules 86–89 and 92 enforce context, extended leaves, compiler DAG, execution/core, and client allowlist", () => {
  const cases = [
    // Rule 86: context/ core purity
    ["context/example.ts", 'import { x } from "#internal/secret.js";', 86],
    ["context/example.ts", 'import { x } from "#channel/registry.js";', 86],
    ["context/example.ts", 'import { x } from "#hosts/workflow/world.js";', 86],
    ["context/example.ts", 'import type { T } from "#internal/session-history.js";', undefined],
    ["context/example.ts", 'import { x } from "#shared/json.js";', undefined],
    ["context/example.ts", 'import { x } from "#execution/session/session-agent.js";', 86],
    ["context/example.ts", 'import { x } from "#execution/core/step-session.js";', 86],
    ["context/example.ts", 'import { x } from "#definitions/harness/stack.js";', 86],
    ["context/example.ts", 'import { x } from "#protocol/session-event.js";', undefined],
    ["context/example.ts", 'import { z } from "zod";', undefined],
    ["context/example.ts", 'import { generateText } from "ai";', undefined],
    // Rule 87: extended leaf domains (acp, source-change, setup, memory, framework)
    ["execution/example.ts", 'import "#acp/server.js";', 87],
    ["cli/acp/command.ts", 'import "#acp/server.js";', undefined],
    ["execution/example.ts", 'import "#source-change/apply-model-selection.js";', 87],
    ["setup/flows/model.ts", 'import "#source-change/apply-model-selection.js";', undefined],
    ["execution/example.ts", 'import "#setup/prompter.js";', 87],
    ["public/internal/scaffold.ts", 'import "#setup/scaffold/create/project.js";', undefined],
    [
      "internal/application/optional-package-install.ts",
      'import "#setup/primitives/pm/pnpm-build-policy.js";',
      undefined,
    ],
    ["execution/example.ts", 'import "#memory/index.js";', 87],
    ["runtime-stack/compiled-stack.ts", 'import "#memory/definition.js";', undefined],
    ["public/memory/index.ts", 'import "#memory/index.js";', undefined],
    ["execution/example.ts", 'import "#framework/host-inventory.js";', 87],
    ["compiler/channel-route-plan.ts", 'import "#framework/host-inventory.js";', undefined],
    [
      "internal/build/host/build-application.ts",
      'import "#framework/adapters/vercel/vercel-services-config.js";',
      undefined,
    ],
    // Rule 88: discover -> compiler DAG
    ["discover/example.ts", 'import "#compiler/build-agent-graph.js";', 88],
    // Rule 89: execution/core/ directional guard
    ["execution/core/example.ts", 'import { x } from "#hosts/workflow/world.js";', 89],
    ["execution/core/example.ts", 'import { x } from "#internal/helper.js";', 89],
    ["execution/core/example.ts", 'import { x } from "#channels/slack/index.js";', 89],
    ["execution/core/example.ts", 'import { x } from "#sandbox/state.js";', 89],
    ["execution/core/example.ts", 'import { x } from "#execution/session/program.js";', 89],
    [
      "execution/core/example.ts",
      'import type { T } from "#internal/session-history.js";',
      undefined,
    ],
    ["execution/core/example.ts", 'import { x } from "#kernel/turn.js";', undefined],
    // Rule 92 (and Rule 75): client/ allowlist
    ["client/example.ts", 'import { x } from "#models/resolve-model.js";', 92],
    ["client/example.ts", 'import { x } from "#harness/types.js";', 92],
    ["client/example.ts", 'import { x } from "#hosts/local/runtime.js";', 92],
    ["client/example.ts", 'import { x } from "#internal/helper.js";', 75],
    ["client/example.ts", 'import { x } from "#client/types.js";', undefined],
    ["client/example.ts", 'import { x } from "#protocol/events.js";', undefined],
    ["client/example.ts", 'import { x } from "#shared/json.js";', undefined],
    ["client/example.ts", 'import { x } from "zod";', undefined],
    ["client/example.ts", 'import { x } from "#backcompat/events.js";', undefined],
    ["client/example.ts", 'import { useState } from "react";', undefined],
    // Rule 99: execution/compaction/strategies/ cannot import #execution/core/*
    [
      "execution/compaction/strategies/default.ts",
      'import { x } from "#execution/core/default-harness.js";',
      99,
    ],
    [
      "execution/compaction/strategies/default.ts",
      'import { x } from "#execution/compaction/strategies/budget.js";',
      undefined,
    ],
    // Rule 100: definitions/harness/* cannot import #definitions/harness/stack.js
    [
      "definitions/harness/model-stage.ts",
      'import { runOnion } from "#definitions/harness/stack.js";',
      100,
    ],
    ["definitions/harness/context.ts", 'import type { ToolTable } from "./stack.js";', 100],
    [
      "definitions/harness/call-stage.ts",
      'import { runOnion } from "#definitions/harness/stack-model.js";',
      undefined,
    ],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkDomainImports(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      expected === undefined ? [] : [expected],
      `${file}: ${code}`,
    );
  }
});

test("rule 90 counts internal inbound by domain and tui outbound", () => {
  const r90 = {
    internalInboundByDomain: new Map(),
    tuiOutboundByFile: new Map(),
    tuiSetupCliOutboundByFile: new Map(),
  };
  checkRule90(
    makeFile(
      "packages/eve/src/execution/a.ts",
      'import "#internal/a.js";\nimport "#internal/b.js";',
    ),
    r90,
  );
  checkRule90(makeFile("packages/eve/src/internal/b.ts", 'import "#internal/a.js";'), r90);
  checkRule90(makeFile("packages/eve/src/testing/c.ts", 'import "#internal/a.js";'), r90);
  checkRule90(
    makeFile(
      "packages/eve/src/cli/dev/tui/example.ts",
      [
        'import "#setup/flows/login.js";',
        'import "#setup/prompter.js";',
        'import "#internal/user-agent.js";',
        'import "#cli/commands/info.js";',
        'import "#cli/dev/environment.js";',
        'import "#cli/dev/tui/traces/trace-store.js";',
        'import "#cli/format.js";',
      ].join("\n"),
    ),
    r90,
  );
  assert.equal(r90.internalInboundByDomain.get("packages/eve/src/execution"), 1);
  assert.equal(r90.internalInboundByDomain.get("packages/eve/src/cli"), 1);
  assert.equal(r90.internalInboundByDomain.has("packages/eve/src/internal"), false);
  assert.equal(r90.internalInboundByDomain.has("packages/eve/src/testing"), false);
  assert.equal(r90.tuiOutboundByFile.get("packages/eve/src/cli/dev/tui/example.ts"), 2);
  assert.equal(r90.tuiSetupCliOutboundByFile.get("packages/eve/src/cli/dev/tui/example.ts"), 3);
});

test("rule 93 validates public exports, build excludes, and CI extension cache paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eve-rule93-"));
  try {
    mkdirSync(join(dir, "packages/eve/src/public"), { recursive: true });
    mkdirSync(join(dir, "packages/eve/scripts"), { recursive: true });
    mkdirSync(join(dir, "packages/eve-code/extension"), { recursive: true });
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });

    writeFileSync(join(dir, "packages/eve/src/public/index.ts"), 'export * from "./sub.js";\n');
    writeFileSync(join(dir, "packages/eve/src/public/sub.ts"), "export const x = 1;\n");
    writeFileSync(
      join(dir, "packages/eve/package.json"),
      JSON.stringify({
        exports: {
          ".": {
            types: "./dist/src/public/index.d.ts",
            default: "./dist/src/public/index.js",
          },
        },
        eve: {
          builtInExtensions: {
            "./extensions/code": { dist: "./dist/src/extensions/code/extension" },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/eve/tsconfig.build.json"),
      JSON.stringify({ exclude: ["src/testing/**/*.ts", "src/**/*.fixtures.ts"] }),
    );
    writeFileSync(
      join(dir, "packages/eve/scripts/build-rolldown.mjs"),
      'const EXCLUDED_DIRECTORIES = new Set(["testing"]);\nconst re = /\\.fixtures\\.ts$/;\n',
    );
    writeFileSync(
      join(dir, ".github/workflows/bundle-analysis.yml"),
      [
        "on:",
        "  push:",
        "    paths:",
        '      - "packages/eve-code/extension/**"',
        "  pull_request:",
        "    paths:",
        '      - "packages/eve-code/extension/**"',
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - name: Restore synced extensions",
        "        uses: actions/cache/restore@v4",
        "        with:",
        "          path: |",
        "            packages/eve/src/extensions/code/extension",
        "          key: eve-extensions-${{ hashFiles('packages/eve-code/extension/**') }}",
        "      - name: Save synced extensions",
        "        uses: actions/cache/save@v4",
        "        with:",
        "          path: |",
        "            packages/eve/src/extensions/code/extension",
        "          key: ${{ steps.extensions-cache.outputs.cache-primary-key }}",
        "",
      ].join("\n"),
    );

    assert.deepEqual(await checkRule93PackagingAndCiIntegrity(new Set(), dir), []);

    // A second cache block missing the extension must be caught even when the first has it
    writeFileSync(
      join(dir, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - name: Restore synced extensions",
        "        uses: actions/cache/restore@v4",
        "        with:",
        "          path: |",
        "            packages/eve/src/extensions/code/extension",
        "          key: eve-extensions-${{ hashFiles('packages/eve-code/extension/**') }}",
        "  b:",
        "    steps:",
        "      - name: Restore synced extensions B",
        "        uses: actions/cache/restore@v4",
        "        with:",
        "          path: |",
        "            packages/eve/src/extensions/other/extension",
        "          key: eve-extensions-${{ hashFiles('pnpm-lock.yaml') }}",
        "",
      ].join("\n"),
    );
    const partialViolations = await checkRule93PackagingAndCiIntegrity(new Set(), dir);
    assert.equal(partialViolations.length, 2);
    assert.ok(
      partialViolations.every(
        (v) => v.rule === 93 && v.message.includes("Restore synced extensions B"),
      ),
    );

    // Break every invariant and verify all are caught under rule 93
    writeFileSync(join(dir, "packages/eve/src/public/orphan.ts"), "export const y = 2;\n");
    writeFileSync(join(dir, "packages/eve/tsconfig.build.json"), JSON.stringify({ exclude: [] }));
    writeFileSync(
      join(dir, "packages/eve/scripts/build-rolldown.mjs"),
      "const EXCLUDED_DIRECTORIES = new Set([]);\n",
    );
    writeFileSync(
      join(dir, ".github/workflows/bundle-analysis.yml"),
      "on:\n  push:\n    paths: []\n  pull_request:\n    paths: []\n",
    );
    writeFileSync(
      join(dir, ".github/workflows/ci.yml"),
      "jobs:\n  a:\n    steps:\n      - name: Bad\n        uses: actions/cache/restore@v4\n        with:\n          path: |\n            packages/eve/.generated/compiled\n            packages/eve/src/extensions/computer-use/extension\n          key: eve-${{ hashFiles('pnpm-lock.yaml') }}\n",
    );

    const violations = await checkRule93PackagingAndCiIntegrity(new Set(), dir);
    assert.ok(violations.every((v) => v.rule === 93));
    assert.equal(violations.length, 11);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rule 94 counts ambient ALS calls and ignores comments, strings, tests, and allowlisted boundary files", () => {
  const state = { ambientContextByFile: new Map() };
  checkRule94(
    makeFile(
      "packages/eve/src/execution/sample.ts",
      `// loadContext() contextStorage.getStore() activeAlsContext()
       const s = "withContextScopeValue(k, v, fn) contextScopeValue(k) readActiveContextKey(k)";
       const a = loadContext();
       const b = contextStorage.getStore();
       const c = withContextScopeValue(k, v, () => contextScopeValue(k));
       const d = activeAlsContext();
       const e = readActiveContextKey(k);
       updateActiveVirtualContext(k, (cur) => cur);
       other.getStore();`,
    ),
    state,
  );
  assert.equal(state.ambientContextByFile.get("packages/eve/src/execution/sample.ts"), 7);

  checkRule94(
    makeFile(
      "packages/eve/src/execution/sample.test.ts",
      `loadContext(); contextStorage.getStore();`,
    ),
    state,
  );
  checkRule94(
    makeFile("packages/eve/src/context/container.ts", `loadContext(); contextStorage.getStore();`),
    state,
  );
  checkRule94(makeFile("packages/eve/src/definitions/authoring/state.ts", `loadContext();`), state);
  checkRule94(
    makeFile("packages/eve/src/context/workflow-step.ts", `contextScopeValue(k);`),
    state,
  );
  checkRule94(makeFile("packages/eve/src/testing/helper.ts", `contextStorage.getStore();`), state);
  assert.equal(state.ambientContextByFile.size, 1);
});

test("rule 95 flags wall-clock upper bounds in tests and stays quiet everywhere else", () => {
  const violations = [];
  checkRule95(
    makeFile(
      "packages/eve/src/cli/commands/init.integration.test.ts",
      `it("chat", async () => {
        const startedAt = Date.now();
        expect(performance.now() - started).toBeLessThan(200);
        expect(elapsed).toBeLessThan(1_000);
        expect(exit.durationMs).toBeLessThan(1_000);
        expect(performance.now() - startedAt <= 500).toBe(true);
        assert.ok(Date.now() - sentAt < 1_000);
      });`,
    ),
    violations,
  );
  assert.deepEqual(
    violations.map((violation) => violation.rule),
    [95, 95, 95, 95, 95],
  );
  assert.equal(violations[0].file, "packages/eve/src/cli/commands/init.integration.test.ts");
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [3, 4, 5, 6, 7],
  );
});

test("rule 95 ignores lower bounds, non-literal bounds, and bounded-wait guard loops", () => {
  const violations = [];
  checkRule95(
    makeFile(
      "packages/eve/src/cli/commands/wait.integration.test.ts",
      `while (Date.now() < deadline) { await tick(); }
       expect(elapsed).toBeGreaterThan(0);
       expect(performance.now() - start).toBeGreaterThan(10);
       expect(exit.durationMs).toBeLessThan(deadlineMs);
       expect(bytes).toBeLessThan(1_000);
       expect(view.count).toBeLessThan(1_000);
       expect(tasks).toHaveLength(3_000);`,
    ),
    violations,
  );
  assert.deepEqual(violations, []);
});

test("rule 95 honors the @timing-ok directive on the assertion or the statement above it", () => {
  const violations = [];
  checkRule95(
    makeFile(
      "packages/eve/src/channel/context-block.test.ts",
      `const start = performance.now();
       neutralizer.block(adversarialWhitespace);
       // @timing-ok: linear-time guard: quadratic scanning takes minutes on 50k openers
       expect(performance.now() - start).toBeLessThan(200);
       expect(performance.now() - start).toBeLessThan(200); // @timing-ok: deep ref chain expands exponentially
       expect(performance.now() - start).toBeLessThan(200);`,
    ),
    violations,
  );
  assert.deepEqual(
    violations.map((violation) => violation.rule),
    [95],
  );
  assert.equal(violations[0].line, 6);
});

test("rule 95 never reads fixture strings, source files, or non-test scaffolding", () => {
  const violations = [];
  checkRule95(
    makeFile(
      "packages/eve/test/scenarios/packed-public-types.scenario.test.ts",
      `const files = {
         "agent/tool.ts": "const a = performance.now(); expect(performance.now() - a).toBeLessThan(100);",
       };`,
    ),
    violations,
  );
  checkRule95(
    makeFile(
      "packages/eve/src/tools/signature.ts",
      `const started = performance.now();
       if (performance.now() - started > 1_000) throw new Error("too slow");`,
    ),
    violations,
  );
  assert.deepEqual(violations, []);
});

test("rule 96 blocks #hosts/workflow/* and #hosts/world/* outside the quarantine allowlist", () => {
  const violations = [];
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/channels/mcp/index.ts",
      `import { getWorld } from "#hosts/workflow/world.js";
       const world = await import("#hosts/world/world-port.js");`,
    ),
    violations,
  );
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/tools/provided/sleep.ts",
      `import { executeSleepTool } from "#hosts/workflow/tools/provided/sleep-workflow.js";`,
    ),
    violations,
  );
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/hosts/runtime/workflow-host.ts",
      `import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
       import("#hosts/world/world-runtime.js");`,
    ),
    violations,
  );
  assert.deepEqual(
    violations.map((violation) => [violation.rule, violation.file]),
    [
      [96, "packages/eve/src/channels/mcp/index.ts"],
      [96, "packages/eve/src/channels/mcp/index.ts"],
      [96, "packages/eve/src/tools/provided/sleep.ts"],
      [96, "packages/eve/src/hosts/runtime/workflow-host.ts"],
      [96, "packages/eve/src/hosts/runtime/workflow-host.ts"],
    ],
  );
});

test("rule 96 permits allowlisted quarantine files and dynamic-only imports in the workflow-host bridge", () => {
  const violations = [];
  const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");
  const eveSrc = join(repoRoot, "packages/eve/src");
  for (const file of WORKFLOW_QUARANTINE_FILES) {
    assert.ok(existsSync(join(eveSrc, file)), `missing WORKFLOW_QUARANTINE_FILES entry: ${file}`);
  }
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/hosts/runtime/workflow-host.ts",
      `export const load = () => import("#hosts/workflow/runtime.js");`,
    ),
    violations,
  );
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/routes/runtime-stack.ts",
      `import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";`,
    ),
    violations,
  );
  checkRule96WorkflowQuarantine(
    makeFile(
      "packages/eve/src/channels/mcp/mcp.test.ts",
      `import { getWorld } from "#hosts/workflow/world.js";`,
    ),
    violations,
  );
  assert.deepEqual(violations, []);
});

test("rule 97 bans prepare.toString() cache keys in sandbox and hosts", () => {
  const violations = [];
  checkRule97NoFunctionToStringCacheKey(
    makeFile(
      "packages/eve/src/hosts/runtime/inline-sandbox.ts",
      `export const key = (p: { prepare?: () => void }) => p.prepare?.toString() ?? "";`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 97);

  const clean = [];
  checkRule97NoFunctionToStringCacheKey(
    makeFile(
      "packages/eve/src/hosts/runtime/inline-sandbox.ts",
      `export const key = (rev: string) => \`inline:\${rev}\`;`,
    ),
    clean,
  );
  assert.deepEqual(clean, []);
});

test("rule 98 bans prepare* hooks on HarnessLayer", () => {
  const violations = [];
  checkRule98NoHarnessLayerPrepareHooks(
    makeFile(
      "packages/eve/src/definitions/harness/stack.ts",
      `export type HarnessLayer = {
        readonly label: string;
        readonly prepareTurnContext?: () => void;
        readonly prepareTools?: () => Promise<void>;
      };`,
    ),
    violations,
  );
  assert.equal(violations.length, 2);
  assert.deepEqual(
    violations.map((v) => v.rule),
    [98, 98],
  );

  const clean = [];
  checkRule98NoHarnessLayerPrepareHooks(
    makeFile(
      "packages/eve/src/definitions/harness/stack.ts",
      `export type HarnessLayer = {
        readonly label: string;
        readonly resolveTools?: () => Promise<void>;
      };`,
    ),
    clean,
  );
  assert.deepEqual(clean, []);
});

test("rule 96 enforces dynamic-only workflow imports on new runtime bridge leaves", () => {
  for (const bridge of [
    "hosts/runtime/subagent-adapter.ts",
    "hosts/runtime/workflow-callbacks.ts",
    "hosts/runtime/workflow-run-reader.ts",
  ]) {
    const staticViolations = [];
    checkRule96WorkflowQuarantine(
      makeFile(`packages/eve/src/${bridge}`, `import { x } from "#hosts/workflow/runtime.js";`),
      staticViolations,
    );
    assert.equal(staticViolations.length, 1);
    assert.equal(staticViolations[0].rule, 96);

    const dynamicViolations = [];
    checkRule96WorkflowQuarantine(
      makeFile(
        `packages/eve/src/${bridge}`,
        `export const load = () => import("#hosts/workflow/runtime.js");`,
      ),
      dynamicViolations,
    );
    assert.deepEqual(dynamicViolations, []);
  }
});

test("rule 101 detects runtime value-import SCCs, ignores type-only imports, and enforces shrink-only baseline", () => {
  const state = { edgesByFile: new Map() };
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/a.ts",
      `import { b } from "#b.js"; export type T = import("#c.js").C; export const a = b;`,
    ),
    state,
  );
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/b.ts",
      `import { a } from "#a.js"; import type { C } from "#c.js"; export const b = a;`,
    ),
    state,
  );
  collectRule101ValueImports(
    makeFile("packages/eve/src/c.ts", `import { a } from "#a.js"; export type C = typeof a;`),
    state,
  );
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/extensions/custom-skills/extension/a.ts",
      `import { b } from "#extensions/custom-skills/extension/b.js"; export const a = b;`,
    ),
    state,
  );
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/extensions/custom-skills/extension/b.ts",
      `import { a } from "#extensions/custom-skills/extension/a.js"; export const b = a;`,
    ),
    state,
  );
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/computer-use/extension/a.ts",
      `import { b } from "#computer-use/extension/b.js"; export const a = b;`,
    ),
    state,
  );
  collectRule101ValueImports(
    makeFile(
      "packages/eve/src/computer-use/extension/b.ts",
      `import { a } from "#computer-use/extension/a.js"; export const b = a;`,
    ),
    state,
  );

  assert.deepEqual(findRuntimeValueSccs(state.edgesByFile), [["a.ts", "b.ts"]]);

  const unbaselined = [];
  checkRule101RuntimeValueSccs(state.edgesByFile, [], unbaselined);
  assert.equal(unbaselined.length, 1);
  assert.equal(unbaselined[0].rule, 101);

  const baselined = [];
  checkRule101RuntimeValueSccs(state.edgesByFile, [["a.ts", "b.ts"]], baselined);
  assert.deepEqual(baselined, []);

  const grown = [];
  checkRule101RuntimeValueSccs(state.edgesByFile, [["a.ts"]], grown);
  assert.equal(grown.length, 1);
  assert.equal(grown[0].rule, 101);

  const inlineState = { edgesByFile: new Map() };
  collectRule101ValueImports(
    makeFile("packages/eve/src/x.ts", `import { type Y } from "#y.js"; export type X = Y;`),
    inlineState,
  );
  collectRule101ValueImports(
    makeFile("packages/eve/src/y.ts", `export { type X } from "#x.js"; export type Y = string;`),
    inlineState,
  );
  assert.deepEqual(findRuntimeValueSccs(inlineState.edgesByFile), [["x.ts", "y.ts"]]);

  const erasedState = { edgesByFile: new Map() };
  collectRule101ValueImports(
    makeFile("packages/eve/src/x.ts", `import type { Y } from "#y.js"; export type X = Y;`),
    erasedState,
  );
  collectRule101ValueImports(
    makeFile("packages/eve/src/y.ts", `export type { X } from "#x.js"; export type Y = string;`),
    erasedState,
  );
  assert.deepEqual(findRuntimeValueSccs(erasedState.edgesByFile), []);
});

test("rule 102 enforces compilation and lowering phase DAG boundaries", () => {
  const cases = [
    ["agent-config/example.ts", 'import { x } from "#internal/helper.js";', 102],
    ["agent-config/example.ts", 'import type { T } from "#compiler/types.js";', 102],
    ["agent-config/example.ts", 'import { x } from "#hosts/runtime/blueprint.js";', 102],
    ["agent-config/example.ts", 'import { x } from "#models/definition.js";', 102],
    ["agent-config/example.ts", 'import { type DefinedModel } from "#models/definition.js";', 102],
    [
      "agent-config/example.ts",
      'import type { DefinedModel } from "#models/definition.js";',
      undefined,
    ],
    ["agent-config/example.ts", 'import { x } from "#shared/objects.js";', undefined],
    ["compiler/example.ts", 'import { x } from "#lowering/lower-agent-config.js";', 102],
    ["compiler/example.ts", 'import { x } from "#runtime-stack/tools.js";', 102],
    ["compiler/example.ts", 'import { x } from "#sandbox/skill-package.js";', 102],
    ["compiler/example.ts", 'import { x } from "#agent-config/channels.js";', undefined],
    ["lowering/example.ts", 'import { x } from "#compiler/build-manifest.js";', 102],
    ["lowering/example.ts", 'import { x } from "#internal/helper.js";', 102],
    ["lowering/example.ts", 'import { x } from "#hosts/local/runtime.js";', 102],
    ["lowering/example.ts", 'import "#hosts/register-eve-host.js";', undefined],
    ["lowering/example.ts", 'import { x } from "#runtime-stack/tools.js";', undefined],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkRule102PhaseDag(makeFile(`packages/eve/src/${file}`, code), violations);
    if (expected === undefined) {
      assert.deepEqual(violations, [], `expected no violation for ${file}: ${code}`);
    } else {
      assert.equal(violations.length, 1, `expected rule ${expected} for ${file}: ${code}`);
      assert.equal(violations[0].rule, expected);
    }
  }
});

test("rule 103 enforces Nitro host route auth classification and private Vercel function guards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eve-rule103-"));
  const hostDir = join(dir, "packages/eve/src/internal/build/host");
  const routesDir = join(dir, "packages/eve/src/routes");
  mkdirSync(hostDir, { recursive: true });
  mkdirSync(routesDir, { recursive: true });
  const write = (hostRoutes, routeHandlers) => {
    writeFileSync(join(routesDir, "host-route-table.ts"), hostRoutes);
    writeFileSync(join(hostDir, "route-handlers.ts"), routeHandlers);
  };
  const validHandlers = `
    function renderPrivateFunctionGuard(privateVercelFunction: string | undefined) {
      if (privateVercelFunction === undefined) return { imports: [], statement: [] };
      return {
        imports: ['import { rejectUnlessPrivateFunction } from "guard";'],
        statement: ['const rejected = rejectUnlessPrivateFunction("q"); if (rejected) return rejected;'],
      };
    }
    export function renderHostHandler(input: { readonly privateVercelFunction?: string }) {
      const guard = renderPrivateFunctionGuard(input.privateVercelFunction);
      return [...guard.imports, ...guard.statement].join("\\n");
    }
  `;
  const validRoutes = `
    type HostRoute =
      | { readonly kind: "channel"; readonly path: string }
      | { readonly kind: "workflow"; readonly path: string; readonly vercelFunction: "workflow-queue"; readonly privateVercelFunction?: "workflow-queue" };
    export const HOST_ROUTE_AUTH_CLASSIFICATION = {
      channel: "channel-auth",
      workflow: "private-vercel-function",
    } as const;
    export function build(vercel: boolean) {
      return [{ kind: "workflow", path: "/w", vercelFunction: "workflow-queue", ...(vercel && { privateVercelFunction: "workflow-queue" }) }];
    }
    export function renderHostRoutes(table: { routes: HostRoute[] }) {
      for (const route of table.routes) {
        switch (route.kind) {
          case "channel":
            break;
          case "workflow":
            writeWorkflowFileHandler(route);
            break;
        }
      }
    }
    function writeWorkflowFileHandler(route: Extract<HostRoute, { kind: "workflow" }>) {
      return renderWorkflowFileHandler({
        privateVercelFunction: route.privateVercelFunction,
      });
    }
  `;
  try {
    write(validRoutes, validHandlers);
    assert.deepEqual(
      await checkRule103NitroHostRouteInvariants(createSourceFileCache(api), dir),
      [],
    );

    write(
      `
        type HostRoute =
          | { readonly kind: "channel"; readonly path: string }
          | { readonly kind: "unclassified"; readonly path: string }
          | { readonly kind: "unguarded"; readonly path: string; readonly vercelFunction: "workflow-queue" };
        export const HOST_ROUTE_AUTH_CLASSIFICATION = {
          channel: "channel-auth",
        } as const;
        export function build() {
          return [{ kind: "unguarded", path: "/u", vercelFunction: "workflow-queue" }];
        }
      `,
      `
        function renderPrivateFunctionGuard(privateVercelFunction: string | undefined) {
          return { imports: [], statement: [] };
        }
        export function renderHostHandler(input: { readonly privateVercelFunction?: string }) {
          return "export default () => new Response()";
        }
      `,
    );
    const violations = await checkRule103NitroHostRouteInvariants(createSourceFileCache(api), dir);
    assert.ok(violations.length >= 5);
    assert.ok(violations.every((v) => v.rule === 103));
    assert.ok(
      violations.some((v) =>
        v.message.includes('missing an auth classification for `HostRoute["kind"]` "unclassified"'),
      ),
    );
    assert.ok(
      violations.some((v) =>
        v.message.includes("declares `vercelFunction` without `privateVercelFunction`"),
      ),
    );
    assert.ok(
      violations.some((v) =>
        v.message.includes(
          "Route object literal sets `vercelFunction` without wiring `privateVercelFunction`",
        ),
      ),
    );
    assert.ok(
      violations.some((v) =>
        v.message.includes("must emit a `rejectUnlessPrivateFunction(...)` guard"),
      ),
    );
    assert.ok(
      violations.some((v) =>
        v.message.includes("`renderHostHandler` accepts `privateVercelFunction`"),
      ),
    );

    write(
      `
        type HostRoute =
          | { readonly kind: "schedule-consumer"; readonly path: string; readonly vercelFunction: "schedule-queue"; readonly privateVercelFunction: "schedule-queue" }
          | { readonly kind: "workflow"; readonly path: string; readonly vercelFunction: "workflow-queue"; readonly privateVercelFunction?: "workflow-queue" };
        export const HOST_ROUTE_AUTH_CLASSIFICATION = {
          "schedule-consumer": "private-vercel-function",
          workflow: "private-vercel-function",
        } as const;
        export function build() {
          return [
            { kind: "schedule-consumer", path: "/s", vercelFunction: "schedule-queue", privateVercelFunction: "schedule-queue" },
            { kind: "workflow", path: "/w", vercelFunction: "workflow-queue", privateVercelFunction: undefined },
          ];
        }
        export function renderHostRoutes(table: { routes: HostRoute[] }) {
          for (const route of table.routes) {
            switch (route.kind) {
              case "schedule-consumer":
                renderHostHandler({ handlerExport: "h", modulePath: "m" });
                break;
              case "workflow":
                renderWorkflowFileHandler({ privateVercelFunction: undefined });
                break;
            }
          }
        }
      `,
      `
        type NamedHandlerInput = { readonly privateVercelFunction?: string; readonly direct?: boolean };
        function renderPrivateFunctionGuard(privateVercelFunction: string | undefined) {
          if (privateVercelFunction === undefined) return { imports: [], statement: [] };
          return {
            imports: ['import { rejectUnlessPrivateFunction } from "guard";'],
            statement: ['const rejected = rejectUnlessPrivateFunction("q"); if (rejected) return rejected;'],
          };
        }
        export function renderTwoBranch(input: NamedHandlerInput) {
          const guard = renderPrivateFunctionGuard(input.privateVercelFunction);
          if (input.direct) {
            return [...guard.imports, ...guard.statement, ...guard.statement].join("\\n");
          }
          return [...guard.imports, "export default () => new Response()"].join("\\n");
        }
        export const renderArrow = (input: NamedHandlerInput) => {
          return "export default () => new Response()";
        };
      `,
    );
    const blindSpotViolations = await checkRule103NitroHostRouteInvariants(
      createSourceFileCache(api),
      dir,
    );
    assert.ok(
      blindSpotViolations.some((v) =>
        v.message.includes(
          '`renderHostHandler` call for Vercel-function route "schedule-consumer" does not forward `privateVercelFunction`',
        ),
      ),
    );
    assert.ok(
      blindSpotViolations.some((v) =>
        v.message.includes(
          '`renderWorkflowFileHandler` call for Vercel-function route "workflow" does not forward `privateVercelFunction`',
        ),
      ),
    );
    assert.ok(
      blindSpotViolations.some((v) =>
        v.message.includes(
          "Route object literal sets `vercelFunction` without wiring `privateVercelFunction`",
        ),
      ),
    );
    assert.ok(
      blindSpotViolations.some((v) =>
        v.message.includes("`renderTwoBranch` accepts `privateVercelFunction`"),
      ),
    );
    assert.ok(
      blindSpotViolations.some((v) =>
        v.message.includes("`renderArrow` accepts `privateVercelFunction`"),
      ),
    );

    write(
      `
        type ExtraRoute = { readonly kind: "extra"; readonly path: string; readonly vercelFunction: "workflow-queue" };
        type HostRoute = { readonly kind: "channel"; readonly path: string } | ExtraRoute;
        export const HOST_ROUTE_AUTH_CLASSIFICATION = { channel: "channel-auth" } as const;
      `,
      validHandlers,
    );
    const nonLiteralViolations = await checkRule103NitroHostRouteInvariants(
      createSourceFileCache(api),
      dir,
    );
    assert.ok(
      nonLiteralViolations.some((v) =>
        v.message.includes("`HostRoute` union variants must be inline object type literals"),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rule 99 keeps production build host production-only", () => {
  const cases = [
    ["hosts/dev-server/in-process-http.ts", 'import "#internal/build/host/types.js";', [99]],
    ["cli/dev/command.ts", 'import "#internal/build/host.js";', [99]],
    ["routes/channel-dispatch.ts", 'import "#internal/build/host/render-host-routes.js";', [99]],
    ["hosts/dev-server/in-process-http.ts", 'import "#routes/host-route-table.js";', []],
    ["cli/commands/build.ts", 'import "#internal/build/host.js";', []],
  ];
  for (const [file, code, expected] of cases) {
    const violations = [];
    checkRule99NitroProductionOnly(makeFile(`packages/eve/src/${file}`, code), violations);
    assert.deepEqual(
      violations.map(({ rule }) => rule),
      expected,
      `${file}: ${code}`,
    );
  }
});

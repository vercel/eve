import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { collectComments } from "./comment-policy.mjs";
import { createSourceFileCache, createTsProgram, ts } from "./guard-ast.mjs";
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
  checkRule50,
  checkRule51,
  checkRule53,
  checkRule58,
  checkRule60,
  checkRule62,
  checkRule70,
  checkRule71,
  checkRule73,
  checkWorkflowBoundary,
  WORKFLOW_ENTRY_CALLERS,
} from "./guard-syntax-rules.mjs";

const makeFile = (posix, content) =>
  createSourceFileCache().createFile(posix, `/repo/${posix}`, content);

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

test("rule 19 flags new AsyncLocalStorage() and ignores comments/strings", () => {
  const state = { allowlist: new Set(), current: new Set(), lines: new Map() };
  checkRule19(
    makeFile(
      "packages/eve/src/a.ts",
      `// new AsyncLocalStorage()
       const s = "new AsyncLocalStorage()";`,
    ),
    state,
  );
  assert.equal(state.current.size, 0);

  checkRule19(
    makeFile("packages/eve/src/b.ts", `const als = new AsyncLocalStorage<string>();`),
    state,
  );
  assert.ok(state.current.has("packages/eve/src/b.ts"));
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
      `import { installBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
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
      `import { something } from "#runtime/index.js";`,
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
      "packages/eve/src/internal/nitro/bad.ts",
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

test("createSourceFileCache isolates NodeNext and Bundler CompilerHost programs (combined vs standalone parity)", () => {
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
      const checker = program.getTypeChecker();
      const entrySf = program.getSourceFile(entryPath);
      const moduleSym = checker.getSymbolAtLocation(entrySf);
      const apiSym = checker.getExportsOfModule(moduleSym).find((s) => s.name === "PublicApi");
      const apiDecl = apiSym.declarations[0];
      const prop = apiDecl.members[0];
      const typeNode = prop.type;
      const refSym = checker.getSymbolAtLocation(typeNode.typeName);
      return {
        resolvedToGlobal:
          refSym?.declarations?.some((d) => d.getSourceFile().fileName === globalPath) ?? false,
        isExternalModule: ts.isExternalModule(program.getSourceFile(globalPath)),
      };
    };

    const standalone = createTsProgram([entryPath], { bundler: true });
    const standaloneResult = resolveSharedGlobal(standalone);

    const sharedCache = createSourceFileCache();
    createTsProgram([entryPath, globalPath], { sourceFileCache: sharedCache, bundler: false });
    const combined = createTsProgram([entryPath], { sourceFileCache: sharedCache, bundler: true });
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
    [
      "public/internal/git.ts",
      'export * from "#extensions/git/extension/lib/tooling.js";',
      undefined,
    ],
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
    ["harness/example.ts", 'import { x } from "#runtime/registry.js";', 83],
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
    ["execution/tool.ts", 'import("#compiled/@workflow/core/index.js");', true],
    ["execution/tool.ts", 'type World = import("@workflow/world").World;', true],
    ["execution/tool.ts", 'export * from "workflow/runtime";', true],
    ["execution/tool.ts", 'import "#compiled/workflow-runtime.js";', true],
    ["execution/tool.ts", 'export async function work() { "use workflow"; }', true],
    ["execution/tool.ts", 'export async function step() { "use step"; }', true],
    ["execution/tool.ts", 'const snippet = `"use step";`;', false],
    ["execution/tool.test.ts", 'import("#hosts/workflow/tools/run.js");', false],
    ["hosts/local/new.ts", 'import("#hosts/workflow/tools/run.js");', true],
    ["hosts/local/runs.ts", 'import("../workflow/tools/run.js");', false],
    ["hosts/workflow/runtime/start.ts", 'export * from "workflow/runtime";', false],
    ["internal/nitro/host/host-routes.ts", 'import("#hosts/workflow/flow-route.js");', false],
    [
      "internal/nitro/host/host-routes.ts",
      'import("#hosts/workflow/runtime/workflow-runtime.js");',
      true,
    ],
    ["internal/nitro/host/other.ts", 'import("#hosts/workflow/flow-route.js");', true],
    [
      "internal/workflow-build/workflow-core-shim.ts",
      'import("#compiled/@workflow/errors/index.js");',
      false,
    ],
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
    ["runtime/example.ts", 'import("#public/memory/index.js");', 82],
    ["sandbox/providers/docker.ts", 'import("#public/sandbox/provider.js");', undefined],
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
    const paths = Array.isArray(value) ? value : Object.keys(value);
    for (const rel of paths) {
      if (!existsSync(join(repoRoot, rel))) missing.push(`${key}: ${rel}`);
    }
  }

  assert.deepEqual(missing, []);
});

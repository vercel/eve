import assert from "node:assert/strict";
import test from "node:test";
import { createSourceFileCache } from "./guard-ast.mjs";
import {
  checkRule13,
  checkRule19,
  checkRule21,
  checkRule23,
  checkRule25,
  checkRule26,
  checkRule28,
  checkRule43,
  checkRule51,
  checkRule53,
  checkRule58,
  checkRule60,
  checkRule70,
  checkRule71,
} from "./guard-syntax-rules.mjs";

function makeFile(posix, content) {
  const cache = createSourceFileCache();
  let ast;
  return {
    posix,
    absPath: `/repo/${posix}`,
    content,
    getAst() {
      if (ast === undefined) ast = cache.getOrParse(`/repo/${posix}`, content);
      return ast;
    },
    getImports() {
      return cache.getImports(this.getAst());
    },
  };
}

test("rule 13 detects nested parens and multiline spread ternaries without false positives", () => {
  const state = { baseline: {}, current: new Map() };
  checkRule13(
    makeFile(
      "packages/eve/src/a.ts",
      `const x = {
        ...((cond ? {} : { a: 1 })),
        ...(cond
          ? { b: 2 }
          : { c: 3 }),
        ...(cond ? obj : {}),
        // ...(cond ? {} : { ignored: true })
      };`,
    ),
    state,
  );
  assert.equal(state.current.get("packages/eve/src/a.ts"), 2);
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

test("rule 23 counts AST double casts through unknown and ignores strings/comments", () => {
  const state = { baseline: {}, current: new Map() };
  checkRule23(
    makeFile(
      "packages/eve/src/a.ts",
      `const s = "x as unknown as Foo";
       const a = (x as unknown) as Foo;
       const b = y as unknown as Bar;`,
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

test("rule 51 counts fact builder imports, commitOf, and inline fact objects", () => {
  const state = { current: new Map(), violations: [] };
  checkRule51(
    makeFile(
      "packages/eve/src/execution/bad.ts",
      `import { state } from "../harness/session-machine/state.js";
       import { buildCallStarted, usageOf } from "#harness/call-facts.js";
       const x = { type: "call.started", id: "1" };`,
    ),
    new Set(["call.started"]),
    state,
  );
  assert.equal(state.violations.length, 1);
  assert.equal(state.current.get("packages/eve/src/execution/bad.ts"), 2);
});

test("rule 53/54 distinguishes multiline type-only imports from value imports", () => {
  const violations = [];
  checkRule53(
    makeFile(
      "packages/eve/src/client/reader.ts",
      `import {
         type SomeSchema,
       } from "#protocol/session-events/schemas.js";`,
    ),
    violations,
  );
  assert.equal(violations.length, 0);

  checkRule53(
    makeFile(
      "packages/eve/src/client/reader.ts",
      `import { SomeSchema } from "#protocol/session-events/schemas.js";`,
    ),
    violations,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 54);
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

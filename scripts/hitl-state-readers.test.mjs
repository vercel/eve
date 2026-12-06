import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createSourceFileCache } from "./guard-ast.mjs";
import { checkRule50 } from "./guard-syntax-rules.mjs";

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

test("rule 50 keeps requests storage private with only the save and migration exceptions", async () => {
  const source = await readFile(new URL("./guard-invariants.mjs", import.meta.url), "utf8");
  for (const retired of [
    "hitlStateAccessors",
    "hitl-state-readers.mjs",
    "HitlStateAccessorsByFile",
  ]) {
    assert.ok(!source.includes(retired), retired);
  }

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

    const relativeViolations = [];
    checkRule50(
      makeFile(
        "packages/eve/src/harness/other.ts",
        'import { writeHitlState } from "./hitl/requests.js";',
      ),
      relativeViolations,
    );
    assert.equal(relativeViolations.length, 1);

    const readers = [];
    checkRule50(makeFile(file, 'import { readHitlState } from "#harness/hitl/index.js";'), readers);
    checkRule50(
      makeFile(file, 'import { holdsHitlRequests } from "#harness/hitl/view.js";'),
      readers,
    );
    assert.equal(readers.length, 0);
  }

  for (const file of [
    "packages/eve/src/harness/session-machine/commit.ts",
    "packages/eve/src/execution/session/checkpoint-migrations.ts",
  ]) {
    const violations = [];
    checkRule50(
      makeFile(file, 'import * as requests from "#harness/hitl/requests.js";'),
      violations,
    );
    assert.equal(violations.length, 0);
  }
});

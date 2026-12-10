import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyMutationRun,
  defaultConcurrency,
  parseConcurrency,
  runWithConcurrency,
  selectSpecs,
  validateCatalog,
} from "./guard-safety-mutations.mjs";

const SOURCE = "packages/eve/src/kernel/gate.ts";
const FILES = new Map([
  [SOURCE, "if (locked) return refuse();\nif (locked) return refuse();\nreturn open();\n"],
  ["packages/eve/src/kernel/gate.test.ts", "test"],
]);
const readFile = (file) => FILES.get(file);

function entry(id, overrides = {}) {
  const spec = {
    id,
    invariant: "A locked gate never opens.",
    file: SOURCE,
    find: "return open();",
    replace: "return refuse();",
    test: "src/kernel/gate.test.ts",
    filter: "keeps a locked gate closed",
    ...overrides,
  };
  return { name: `${id}.json`, text: JSON.stringify(spec) };
}

function errorsOf(...entries) {
  return validateCatalog(entries, readFile).errors;
}

test("accepts a spec whose find occurs exactly once and returns it in catalog order", () => {
  const { errors, specs } = validateCatalog([entry("01-gate"), entry("02-gate")], readFile);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    specs.map((spec) => spec.id),
    ["01-gate", "02-gate"],
  );
});

test("rejects a find that is missing or ambiguous in the current source", () => {
  assert.match(errorsOf(entry("01-gate", { find: "return shut();" }))[0], /occurs 0 times/);
  assert.match(
    errorsOf(entry("01-gate", { find: "if (locked) return refuse();" }))[0],
    /01-gate\.json: "find" must occur exactly once .* occurs 2 times/,
  );
});

test("rejects duplicate ids, an id that differs from the file name, and a no-op replace", () => {
  const [mismatch, duplicate] = errorsOf(entry("01-gate"), {
    ...entry("01-gate"),
    name: "02-gate.json",
  });
  assert.match(mismatch, /^02-gate\.json: "id" is "01-gate" but must equal .* "02-gate"/);
  assert.match(duplicate, /^02-gate\.json: duplicate id "01-gate"/);
  assert.match(errorsOf(entry("01-gate", { replace: "return open();" }))[0], /changes nothing/);
});

test("rejects targets outside packages/eve/src, missing files, and non-unit tests", () => {
  for (const file of ["scripts/dev.mjs", "packages/eve/src/../package.json", `${SOURCE}x`]) {
    assert.equal(errorsOf(entry("01-gate", { file })).length, 1, file);
  }
  assert.match(errorsOf(entry("01-gate", { file: "/etc/passwd" }))[0], /production module/);
  for (const path of ["src/kernel/missing.test.ts", "src/kernel/gate.integration.test.ts"]) {
    assert.equal(errorsOf(entry("01-gate", { test: path })).length, 1, path);
  }
});

test("rejects malformed specs with the field that is wrong", () => {
  assert.match(errorsOf({ name: "01-gate.json", text: "{" })[0], /not valid JSON/);
  assert.match(errorsOf(entry("01-gate", { filter: "" }))[0], /"filter" must be a non-empty/);
  assert.match(errorsOf(entry("01-gate", { note: "x" }))[0], /unknown field "note"/);
  assert.match(errorsOf(entry("01-gate", { filter: "(" }))[0], /not a valid test-name pattern/);
});

test("selects one mutation by id or unique prefix and lists the ids otherwise", () => {
  const specs = [{ id: "01-gate" }, { id: "02-gate" }, { id: "02-gate-latch" }];
  assert.deepEqual(selectSpecs(specs, undefined), specs);
  assert.deepEqual(selectSpecs(specs, "01"), [specs[0]]);
  assert.deepEqual(selectSpecs(specs, "02-gate"), [specs[1]]);
  assert.throws(() => selectSpecs(specs, "02-"), /is ambiguous\. Valid ids:\n {2}01-gate\n/);
  assert.throws(() => selectSpecs(specs, "09"), /matches no mutation\. Valid ids:/);
});

const failed = {
  message: "expected open to be refused",
  name: "gate stays closed",
  status: "failed",
};
const passed = { message: "", name: "gate stays closed", status: "passed" };
const skipped = { message: "", name: "gate opens", status: "skipped" };
const run = (exitCode, tests, extra = {}) => ({
  applied: true,
  exitCode,
  report: { errors: [], tests },
  timedOut: false,
  ...extra,
});

test("reports a mutation as caught only when a targeted test that passes unmutated fails", () => {
  const baseline = new Set(["gate stays closed"]);
  assert.equal(classifyMutationRun(run(1, [failed, skipped]), baseline).result, "caught");
  assert.equal(classifyMutationRun(run(1, [failed]), undefined).result, "caught");
  assert.equal(classifyMutationRun(run(1, [failed]), new Set()).result, "error");
});

test("reports a mutation whose targeted tests still pass as SURVIVED", () => {
  assert.equal(classifyMutationRun(run(0, [passed, skipped])).result, "SURVIVED");
});

test("never counts a run that proves nothing as caught or survived", () => {
  const collection = { errors: ["SyntaxError: Unexpected token"], tests: [] };
  const cases = [
    [run(1, [failed], { timedOut: true }), /timed out/],
    [run(1, [failed], { report: undefined }), /wrote no report/],
    [run(1, [failed], { applied: false }), /never loaded/],
    [run(0, [passed], { applied: false }), /never loaded/],
    [run(0, [skipped]), /selected no test/],
    [run(1, [], { report: collection }), /SyntaxError/],
    [run(1, [passed]), /without a failing test/],
  ];
  for (const [outcome, reason] of cases) {
    const classified = classifyMutationRun(outcome);
    assert.equal(classified.result, "error");
    assert.match(classified.reason, reason);
  }
});

test("bounds default concurrency and validates --concurrency values", () => {
  assert.equal(defaultConcurrency(16), 6);
  assert.equal(defaultConcurrency(4), 4);
  assert.equal(defaultConcurrency(1), 1);
  assert.equal(parseConcurrency("3"), 3);
  for (const invalid of [undefined, "", "0", "-2", "abc", "1.5"]) {
    assert.throws(() => parseConcurrency(invalid), /positive integer/);
  }
});

test("runs workers concurrently up to the requested limit while preserving result order", async () => {
  let active = 0;
  let peak = 0;
  const results = await runWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, (6 - item) * 5));
    active -= 1;
    return item * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results, [10, 20, 30, 40, 50]);
});

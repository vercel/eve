import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const datasetDir = new URL("../datasets/mem2act-unichat/", import.meta.url);

/** Returns why an expected call can never be produced from the replay and the tool schema. */
function ungradableReasons(expected) {
  const reasons = [];
  const given = { ...expected.arguments, ...expected.optionalArguments };
  for (const [key, value] of Object.entries(given)) {
    if (value === null) reasons.push(`${key} is null`);
    if (!expected.schemaParameters.includes(key)) reasons.push(`${key} is not in the tool schema`);
  }
  return reasons;
}

test("an expected call with null arguments is ungradable", () => {
  const reasons = ungradableReasons({
    tool: "Calculate Distance",
    arguments: { lat1: null, lon1: null, lat2: null, lon2: null },
    optionalArguments: { unit: "km" },
    schemaParameters: ["lat1", "lat2", "lon1", "lon2", "unit"],
  });
  assert.deepEqual(reasons, ["lat1 is null", "lon1 is null", "lat2 is null", "lon2 is null"]);
});

test("every Mem2Act task expects a call that the conversation and tool schema can ground", () => {
  const taskDirs = readdirSync(datasetDir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && entry.name.startsWith("mem2act-qa-"),
  );
  for (const { name } of taskDirs) {
    const expected = JSON.parse(
      readFileSync(new URL(`${name}/tests/expected.json`, datasetDir), "utf8"),
    );
    assert.deepEqual(ungradableReasons(expected), [], name);
  }
  assert.equal(taskDirs.length, 30);
});

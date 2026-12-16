import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const datasetDir = fileURLToPath(new URL("../datasets/mem2act-unichat/", import.meta.url));
const schemaMarker = "The tool is defined as follows.";

/** Returns why an expected call can never be produced from the replay and the tool schema. */
function ungradableReasons(expected, requiredParameters) {
  const reasons = [];
  const given = { ...expected.arguments, ...expected.optionalArguments };
  for (const [key, value] of Object.entries(given)) {
    if (value === null) reasons.push(`${key} is null`);
    if (!expected.schemaParameters.includes(key)) reasons.push(`${key} is not in the tool schema`);
  }
  for (const key of requiredParameters) {
    if (!(key in expected.arguments)) reasons.push(`${key} is required but not graded`);
  }
  return reasons;
}

/** The tool schema is the last thing the final replayed message shows the agent. */
function requiredParametersOf(taskDir) {
  const turns = JSON.parse(readFileSync(join(taskDir, "turns.json"), "utf8"));
  const last = turns.at(-1);
  const schema = JSON.parse(last.slice(last.lastIndexOf(schemaMarker) + schemaMarker.length));
  return schema.parameters.required ?? [];
}

function runCheck(taskDir, answer) {
  const scratch = mkdtempSync(join(tmpdir(), "mem2act-check-"));
  try {
    const answerPath = join(scratch, "answer.json");
    writeFileSync(answerPath, JSON.stringify(answer));
    return spawnSync(
      process.execPath,
      [join(taskDir, "tests", "check.mjs"), answerPath, join(taskDir, "tests", "expected.json")],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const taskDirs = readdirSync(datasetDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("mem2act-qa-"))
  .map((entry) => join(datasetDir, entry.name));

test("an expected call with null arguments is ungradable", () => {
  const reasons = ungradableReasons(
    {
      tool: "Calculate Distance",
      arguments: { lat1: null, lon1: null, lat2: null, lon2: null },
      optionalArguments: { unit: "km" },
      schemaParameters: ["lat1", "lat2", "lon1", "lon2", "unit"],
    },
    ["lat1", "lon1", "lat2", "lon2"],
  );
  assert.deepEqual(reasons, ["lat1 is null", "lon1 is null", "lat2 is null", "lon2 is null"]);
});

test("an expected call that moves a required argument to the optional ones is ungradable", () => {
  const reasons = ungradableReasons(
    {
      tool: "Fetch Transactions",
      arguments: { filter_by: "event planning" },
      optionalArguments: { start_block: 0, end_block: 99999999 },
      schemaParameters: ["end_block", "filter_by", "start_block"],
    },
    ["start_block", "end_block"],
  );
  assert.deepEqual(reasons, [
    "start_block is required but not graded",
    "end_block is required but not graded",
  ]);
});

test("every Mem2Act task grades every argument its tool schema requires", () => {
  for (const taskDir of taskDirs) {
    const expected = JSON.parse(readFileSync(join(taskDir, "tests", "expected.json"), "utf8"));
    assert.deepEqual(ungradableReasons(expected, requiredParametersOf(taskDir)), [], taskDir);
  }
  assert.equal(taskDirs.length, 30);
});

test("every Mem2Act verifier fails a call that leaves out any graded argument", () => {
  for (const taskDir of taskDirs) {
    const expected = JSON.parse(readFileSync(join(taskDir, "tests", "expected.json"), "utf8"));
    const full = runCheck(taskDir, { tool: expected.tool, arguments: expected.arguments });
    assert.equal(full.status, 0, `${taskDir} rejects its own expected call: ${full.stderr}`);
    for (const key of Object.keys(expected.arguments)) {
      const { [key]: _omitted, ...rest } = expected.arguments;
      const result = runCheck(taskDir, { tool: expected.tool, arguments: rest });
      assert.equal(result.status, 1, `${taskDir} accepts a call without ${key}`);
    }
  }
});

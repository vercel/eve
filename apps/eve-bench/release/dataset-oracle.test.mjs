import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { planOracleTrials } from "./dataset-oracle.mjs";

const locks = [
  {
    file: "datasets/remote.json",
    name: "remote",
    sources: [
      {
        kind: "git",
        tasks: ["tasks/alpha", "tasks/beta"],
        corrections: [
          {
            task: "alpha",
            files: { "task.toml": { replacement: "release/verifiers/remote/alpha/task.toml" } },
          },
        ],
      },
    ],
  },
  {
    file: "datasets/local.json",
    name: "local",
    sources: [{ kind: "path", dir: "datasets/local", tasks: ["gamma"] }],
  },
  {
    file: "datasets/owned.json",
    name: "owned",
    sources: [{ kind: "agent", dir: "evals", tasks: ["delta"] }],
  },
];

test("a changed lock, task package, or correction plans every task of its dataset by task name", () => {
  const all = [
    { dataset: "remote", task: "alpha" },
    { dataset: "remote", task: "beta" },
  ];
  assert.deepEqual(planOracleTrials(locks, ["datasets/remote.json"]), all);
  assert.deepEqual(planOracleTrials(locks, ["release/verifiers/remote/alpha/task.toml"]), all);
  assert.deepEqual(planOracleTrials(locks, ["datasets/local/gamma/tests/test.sh"]), [
    { dataset: "local", task: "gamma" },
  ]);
});

test("unrelated changes and sibling directories outside source.tasks plan nothing", () => {
  assert.deepEqual(
    planOracleTrials(locks, [
      "src/core/trial.ts",
      "datasets/localized/x",
      "datasets/local/unused/tests/test.sh",
      "README.md",
    ]),
    [],
  );
  assert.deepEqual(planOracleTrials(locks, ["datasets/owned.json"]), []);
});

test("the CLI plans one named dataset from the checked-in locks", () => {
  const output = execFileSync(
    process.execPath,
    [new URL("./dataset-oracle.mjs", import.meta.url).pathname],
    {
      env: { ...process.env, DATASET: "deepswe-lean" },
      encoding: "utf8",
    },
  );
  const trials = JSON.parse(output.replace(/^trials=/u, ""));
  assert.equal(trials.length, 35);
  assert.ok(trials.every((trial) => trial.dataset === "deepswe-lean" && !trial.task.includes("/")));
});

test("the compaction datasets ship reference solutions, so every task is planned", () => {
  for (const [dataset, count] of [
    ["loca-compaction", 14],
    ["mem2act-unichat", 30],
  ]) {
    const output = execFileSync(
      process.execPath,
      [new URL("./dataset-oracle.mjs", import.meta.url).pathname],
      { env: { ...process.env, DATASET: dataset }, encoding: "utf8" },
    );
    const trials = JSON.parse(output.replace(/^trials=/u, ""));
    assert.equal(trials.length, count, dataset);
    assert.ok(trials.every((trial) => trial.dataset === dataset));
  }
});

test("path-backed datasets without solution/solve.sh are skipped only for explicitly exempt datasets", () => {
  const output = execFileSync(
    process.execPath,
    [new URL("./dataset-oracle.mjs", import.meta.url).pathname],
    {
      env: { ...process.env, DATASET: "authoring" },
      encoding: "utf8",
    },
  );
  const trials = JSON.parse(output.replace(/^trials=/u, ""));
  assert.deepEqual(trials, []);
  assert.deepEqual(
    planOracleTrials(locks, ["datasets/local/gamma/tests/test.sh"], { root: "/nonexistent" }),
    [{ dataset: "local", task: "gamma" }],
  );
});

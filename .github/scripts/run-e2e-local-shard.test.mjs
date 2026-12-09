import assert from "node:assert/strict";
import test from "node:test";

import { buildLegEvalCommands, legLabel, runShardLegs } from "./run-e2e-local-shard.mjs";

test("buildLegEvalCommands constructs real-model, all, mock, and sharded eval invocations", () => {
  assert.deepEqual(
    buildLegEvalCommands(
      {
        name: "mixed",
        dir: "e2e/fixtures/mixed",
        model_name: "openai-sol",
        model_id: "openai/gpt-6.1-sol",
        model_evals: "real-model",
        mock_evals: true,
        shard: "s1",
        eval_ids: ["a/one"],
        mock_eval_ids: ["b/two"],
      },
      "/tmp/junit",
    ),
    [
      {
        command: "pnpm",
        args: [
          "exec",
          "eve",
          "eval",
          "a/one",
          "--tag",
          "real-model",
          "--strict",
          "--verbose",
          "--junit",
          "/tmp/junit/mixed-openai-sol-s1.xml",
        ],
        env: { EVE_E2E_MODEL: "openai/gpt-6.1-sol" },
      },
      {
        command: "pnpm",
        args: [
          "exec",
          "eve",
          "eval",
          "b/two",
          "--exclude-tag",
          "real-model",
          "--strict",
          "--verbose",
          "--junit",
          "/tmp/junit/mixed-mock-s1.xml",
        ],
        env: { EVE_E2E_MODEL: "mock" },
      },
    ],
  );

  assert.deepEqual(
    buildLegEvalCommands(
      {
        name: "all-models",
        dir: "e2e/fixtures/all-models",
        model_name: "anthropic-opus",
        model_id: "anthropic/claude-opus-5.5",
        model_evals: "all",
        mock_evals: false,
      },
      "/tmp/junit",
    ),
    [
      {
        command: "pnpm",
        args: [
          "exec",
          "eve",
          "eval",
          "--strict",
          "--verbose",
          "--junit",
          "/tmp/junit/all-models-anthropic-opus.xml",
        ],
        env: { EVE_E2E_MODEL: "anthropic/claude-opus-5.5" },
      },
    ],
  );
});

test("runShardLegs runs every leg even when one fails, skips evals after prepare failure, and records unique failed dirs", () => {
  const calls = [];
  const logs = [];
  const legs = [
    {
      name: "prep-fail",
      dir: "e2e/fixtures/prep-fail",
      model_name: "mock",
      model_id: "mock",
      model_evals: "none",
      mock_evals: true,
    },
    {
      name: "mixed-fail",
      dir: "e2e/fixtures/mixed-fail",
      model_name: "openai-sol",
      model_id: "openai/gpt-6.1-sol",
      model_evals: "real-model",
      mock_evals: true,
    },
    {
      name: "mixed-fail",
      dir: "e2e/fixtures/mixed-fail",
      model_name: "anthropic-opus",
      model_id: "anthropic/claude-opus-5.5",
      model_evals: "real-model",
      mock_evals: false,
    },
    {
      name: "passing",
      dir: "e2e/fixtures/passing",
      model_name: "mock",
      model_id: "mock",
      model_evals: "none",
      mock_evals: true,
    },
  ];

  const result = runShardLegs(legs, {
    junitDir: "/tmp/junit",
    log: (line) => logs.push(line),
    runCommand: (command, args, opts) => {
      calls.push({ command, args, cwd: opts.cwd, env: opts.env });
      if (opts.cwd === "e2e/fixtures/prep-fail" && args.includes("e2e:prepare")) return 1;
      if (opts.cwd === "e2e/fixtures/mixed-fail" && args.includes("eval")) return 1;
      return 0;
    },
  });

  assert.equal(legLabel(legs[1]), "mixed-fail, openai-sol");
  assert.deepEqual(result.failedLegs, [
    "prep-fail, mock",
    "mixed-fail, openai-sol",
    "mixed-fail, anthropic-opus",
  ]);
  assert.deepEqual(result.failedFixtures, [
    { name: "prep-fail", dir: "e2e/fixtures/prep-fail" },
    { name: "mixed-fail", dir: "e2e/fixtures/mixed-fail" },
  ]);
  assert.equal(
    calls.some((c) => c.cwd === "e2e/fixtures/prep-fail" && c.args.includes("eval")),
    false,
  );
  assert.equal(
    calls.filter((c) => c.cwd === "e2e/fixtures/mixed-fail" && c.args.includes("eval")).length,
    3,
  );
  assert.equal(
    calls.some((c) => c.cwd === "e2e/fixtures/passing" && c.args.includes("eval")),
    true,
  );
  assert.ok(logs.some((line) => line.startsWith("::error::e2e-local (prep-fail, mock)")));
});

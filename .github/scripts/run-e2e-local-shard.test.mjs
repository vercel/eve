import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildLegEvalCommands,
  parseShardConcurrency,
  runShardLegs,
} from "./run-e2e-local-shard.mjs";

test("the shard CLI fails rather than passing without any eval legs", () => {
  const runner = fileURLToPath(new URL("./run-e2e-local-shard.mjs", import.meta.url));
  for (const payload of [undefined, "[]", "null", "{"]) {
    const result = spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      env: {
        ...process.env,
        SHARD_LEGS_JSON: payload,
        EVE_EVAL_JUNIT_DIR: process.cwd(),
        FAILED_DIRS_FILE: "",
      },
    });
    assert.equal(result.status, 1, `payload: ${payload}`);
  }
});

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

test("runShardLegs runs every leg even when one fails, skips evals after prepare failure, and records unique failed dirs", async () => {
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

  const result = await runShardLegs(legs, {
    concurrency: 1,
    junitDir: "/tmp/junit",
    log: (line) => logs.push(line),
    runCommand: (command, args, opts) => {
      calls.push({ command, args, cwd: opts.cwd, env: opts.env });
      if (opts.cwd === "e2e/fixtures/prep-fail" && args.includes("e2e:prepare")) return 1;
      if (opts.cwd === "e2e/fixtures/mixed-fail" && args.includes("eval")) return 1;
      return 0;
    },
  });

  assert.deepEqual(
    calls.filter((c) => c.args.includes("e2e:prepare")).map((c) => c.env.EVE_E2E_MODEL),
    legs.map((leg) => leg.model_id),
  );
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
    5,
  );
  assert.equal(
    calls.some((c) => c.cwd === "e2e/fixtures/passing" && c.args.includes("eval")),
    true,
  );
  assert.ok(logs.some((line) => line.startsWith("::error::e2e-local (prep-fail, mock)")));
});

test("runShardLegs runs distinct fixture dirs concurrently while serializing legs in the same dir", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const activeDirs = new Set();
  let sameDirOverlap = false;

  const legs = [
    {
      name: "alpha",
      dir: "e2e/fixtures/alpha",
      model_name: "openai-sol",
      model_id: "openai/gpt-6.1-sol",
      model_evals: "real-model",
      mock_evals: false,
    },
    {
      name: "alpha",
      dir: "e2e/fixtures/alpha",
      model_name: "anthropic-opus",
      model_id: "anthropic/claude-opus-5.5",
      model_evals: "real-model",
      mock_evals: false,
    },
    {
      name: "beta",
      dir: "e2e/fixtures/beta",
      model_name: "mock",
      model_id: "mock",
      model_evals: "none",
      mock_evals: true,
    },
  ];

  const result = await runShardLegs(legs, {
    concurrency: 3,
    junitDir: "/tmp/junit",
    log: () => {},
    runCommand: async (_command, _args, opts) => {
      if (activeDirs.has(opts.cwd)) sameDirOverlap = true;
      activeDirs.add(opts.cwd);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      activeDirs.delete(opts.cwd);
      return { status: 0, output: `ok:${opts.cwd}\n` };
    },
  });

  assert.deepEqual(result.failedLegs, []);
  assert.equal(sameDirOverlap, false);
  assert.equal(maxInFlight, 2);
});

test("parseShardConcurrency defaults to 5 and rejects invalid values", () => {
  assert.equal(parseShardConcurrency(undefined), 5);
  assert.equal(parseShardConcurrency(""), 5);
  assert.equal(parseShardConcurrency("2"), 2);
  for (const invalid of ["0", "-1", "1.5", "abc"]) {
    assert.throws(
      () => parseShardConcurrency(invalid),
      /EVE_E2E_SHARD_CONCURRENCY must be a positive integer/u,
    );
  }
});

test("runShardLegs runs up to 5 distinct fixture dirs concurrently by default", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const legs = ["a", "b", "c", "d", "e", "f"].map((name) => ({
    name,
    dir: `e2e/fixtures/${name}`,
    model_name: "mock",
    model_id: "mock",
    model_evals: "none",
    mock_evals: true,
  }));

  const result = await runShardLegs(legs, {
    junitDir: "/tmp/junit",
    log: () => {},
    runCommand: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return { status: 0, output: "ok\n" };
    },
  });

  assert.deepEqual(result.failedLegs, []);
  assert.equal(maxInFlight, 5);
});

test("runShardLegs retries a failing live-model eval once and never retries mock evals", async () => {
  const attempts = new Map();
  const legs = [
    {
      name: "live-flake",
      dir: "e2e/fixtures/live-flake",
      model_name: "openai-sol",
      model_id: "openai/gpt-6.1-sol",
      model_evals: "real-model",
      mock_evals: false,
    },
    {
      name: "mock-fail",
      dir: "e2e/fixtures/mock-fail",
      model_name: "mock",
      model_id: "mock",
      model_evals: "none",
      mock_evals: true,
    },
  ];

  const result = await runShardLegs(legs, {
    junitDir: "/tmp/junit",
    log: () => {},
    runCommand: async (_cmd, args, opts) => {
      if (args.includes("e2e:prepare")) return { status: 0, output: "" };
      const key = `${opts.cwd}:${opts.env.EVE_E2E_MODEL}`;
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);
      if (opts.env.EVE_E2E_MODEL === "mock") return { status: 1, output: "mock failed\n" };
      return { status: count === 1 ? 1 : 0, output: `attempt ${count}\n` };
    },
  });

  assert.equal(attempts.get("e2e/fixtures/live-flake:openai/gpt-6.1-sol"), 2);
  assert.equal(attempts.get("e2e/fixtures/mock-fail:mock"), 1);
  assert.deepEqual(result.failedLegs, ["mock-fail, mock"]);
});

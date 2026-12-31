import assert from "node:assert/strict";
import test from "node:test";

import { discoverE2eFixtures, isRealModelEval, isRedeployEval } from "./discover-e2e-fixtures.mjs";

const registry = {
  models: [{ name: "model-a", id: "provider/model-a" }],
  worlds: [{ name: "vercel" }, { name: "postgres", package: "world-postgres" }],
};

// A fixture without explicit evals gets one untagged eval, so the world suites run it.
// Explicit evals are tagged `real-model` unless the fixture says otherwise.
function withEvals(fixture) {
  const evals = fixture.evals ?? ["world"];
  return { ...fixture, evals, realModelEvals: fixture.realModelEvals ?? fixture.evals ?? [] };
}

function discover(
  packageJson,
  additionalFixtures = [],
  evals,
  selectedRegistry = registry,
  realModelEvals,
) {
  return discoverE2eFixtures({
    registry: selectedRegistry,
    fixtures: [
      withEvals({
        name: "fixture",
        dir: "fixtures/fixture",
        packageJson: { name: "fixture-package", ...packageJson },
        evals,
        realModelEvals,
      }),
      ...additionalFixtures.map((fixture) =>
        withEvals({
          ...fixture,
          packageJson: { name: `${fixture.name}-package`, ...fixture.packageJson },
        }),
      ),
    ],
  });
}

function worldMatrix(result, world) {
  return JSON.parse(result.lines.match(new RegExp(`world_matrix_${world}=(.*)`))[1]);
}

test("omitted e2e.worlds selects every registered world", () => {
  const result = discover({});

  assert.deepEqual(worldMatrix(result, "vercel"), [
    { name: "fixture", package: "fixture-package", dir: "fixtures/fixture" },
  ]);
  assert.deepEqual(worldMatrix(result, "postgres"), [
    {
      name: "fixture",
      package: "fixture-package",
      dir: "fixtures/fixture",
      world_package: "world-postgres",
    },
  ]);
});

test("a registered world must retain at least one fixture", () => {
  assert.throws(
    () => discover({ e2e: { worlds: [] } }),
    /No e2e fixtures select the registered world "vercel"/u,
  );
});

test("fixtures need a valid package name for Turbo filtering", () => {
  for (const packageJson of [{}, { name: "fixture$(invalid)" }, { name: "fixture...deps" }]) {
    assert.throws(
      () =>
        discoverE2eFixtures({
          registry,
          fixtures: [{ name: "fixture", dir: "fixtures/fixture", packageJson }],
        }),
      /every e2e fixture needs a valid package name/u,
    );
  }
});

test("a valid e2e.worlds subset selects only that world", () => {
  const result = discover({ e2e: { worlds: ["postgres"] } }, [
    {
      name: "vercel-fixture",
      dir: "fixtures/vercel-fixture",
      packageJson: { e2e: { worlds: ["vercel"] } },
    },
  ]);

  assert.deepEqual(worldMatrix(result, "vercel"), [
    {
      name: "vercel-fixture",
      package: "vercel-fixture-package",
      dir: "fixtures/vercel-fixture",
    },
  ]);
  assert.deepEqual(worldMatrix(result, "postgres"), [
    {
      name: "fixture",
      package: "fixture-package",
      dir: "fixtures/fixture",
      world_package: "world-postgres",
    },
  ]);
});

test("an unknown e2e.worlds entry is rejected", () => {
  assert.throws(() => discover({ e2e: { worlds: ["missing"] } }), /unknown e2e world "missing"/u);
});

test("model shards expand across selected models without multiplying world legs", () => {
  // "world" is untagged, so the fixture also runs in its world suite.
  const evals = ["nested/one", "nested/two", "three", "world"];
  const result = discover(
    {
      e2e: {
        worlds: ["postgres"],
        modelMatrix: "full",
        modelShards: [
          { name: "shard-1", evals: ["nested/one", "nested/two"] },
          { name: "shard-2", evals: ["three", "world"] },
        ],
      },
    },
    [
      {
        name: "vercel-fixture",
        dir: "fixtures/vercel-fixture",
        packageJson: { e2e: { worlds: ["vercel"] } },
      },
    ],
    evals,
    {
      ...registry,
      models: [...registry.models, { name: "model-b", id: "provider/model-b" }],
    },
    ["nested/one", "nested/two", "three"],
  );

  assert.deepEqual(
    result.modelMatrix
      .filter(({ name }) => name === "fixture")
      .map(({ model_name, shard, eval_ids }) => ({ model_name, shard, eval_ids })),
    [
      { model_name: "model-a", shard: "shard-1", eval_ids: ["nested/one", "nested/two"] },
      { model_name: "model-a", shard: "shard-2", eval_ids: ["three"] },
      { model_name: "model-b", shard: "shard-1", eval_ids: ["nested/one", "nested/two"] },
      { model_name: "model-b", shard: "shard-2", eval_ids: ["three"] },
    ],
  );
  assert.deepEqual(worldMatrix(result, "vercel"), [
    {
      name: "vercel-fixture",
      package: "vercel-fixture-package",
      dir: "fixtures/vercel-fixture",
    },
  ]);
  assert.deepEqual(worldMatrix(result, "postgres"), [
    {
      name: "fixture",
      package: "fixture-package",
      dir: "fixtures/fixture",
      world_package: "world-postgres",
    },
  ]);
});

test("unsharded fixtures keep one model entry with all evals implicit", () => {
  const worlds = { name: "world-fixture", dir: "fixtures/world-fixture" };
  const result = discover({}, [worlds], ["nested/one", "two"]);
  assert.deepEqual(
    result.modelMatrix.filter(({ name }) => name === "fixture"),
    [
      {
        name: "fixture",
        package: "fixture-package",
        dir: "fixtures/fixture",
        model_name: "model-a",
        model_id: "provider/model-a",
        optional: false,
        model_evals: "real-model",
        mock_evals: false,
      },
    ],
  );
});

test("model shards reject empty shard lists, names, and eval lists", () => {
  for (const modelShards of [
    [],
    [{ name: "", evals: ["one"] }],
    [{ name: "shard-1", evals: [] }],
  ]) {
    assert.throws(() => discover({ e2e: { modelShards } }, [], ["one"]), /e2e.modelShards/u);
  }
});

test("model shards reject duplicate shard names", () => {
  assert.throws(
    () =>
      discover(
        {
          e2e: {
            modelShards: [
              { name: "same", evals: ["one"] },
              { name: "same", evals: ["two"] },
            ],
          },
        },
        [],
        ["one", "two"],
      ),
    /duplicate shard name "same"/u,
  );
});

test("model shards reject duplicate and unknown eval assignments", () => {
  assert.throws(
    () =>
      discover({ e2e: { modelShards: [{ name: "shard-1", evals: ["one", "one"] }] } }, [], ["one"]),
    /assigns eval "one" more than once/u,
  );
  assert.throws(
    () =>
      discover({ e2e: { modelShards: [{ name: "shard-1", evals: ["missing"] }] } }, [], ["one"]),
    /references unknown eval "missing"/u,
  );
});

test("model shards reject discovered evals that are unassigned", () => {
  assert.throws(
    () =>
      discover({ e2e: { modelShards: [{ name: "shard-1", evals: ["one"] }] } }, [], ["one", "two"]),
    /does not assign discovered eval: two/u,
  );
});

function discoverTagged(packageJson, evals, realModelEvals) {
  return discoverE2eFixtures({
    registry,
    fixtures: [
      {
        name: "fixture",
        dir: "fixtures/fixture",
        packageJson: { name: "fixture-package", ...packageJson },
        evals,
        realModelEvals,
      },
    ],
  });
}

test("a fixture without real-model evals gets one mock-only leg and keeps its world legs", () => {
  const result = discoverTagged({}, ["one", "two"], []);
  assert.deepEqual(
    result.modelMatrix.map(({ model_name, model_id, model_evals, mock_evals }) => ({
      model_name,
      model_id,
      model_evals,
      mock_evals,
    })),
    [{ model_name: "mock", model_id: "mock", model_evals: "none", mock_evals: true }],
  );
  assert.equal(worldMatrix(result, "vercel").length, 1);
  assert.equal(worldMatrix(result, "postgres").length, 1);
});

test("only the default model's leg runs a mixed fixture's other evals with the mock", () => {
  const result = discoverE2eFixtures({
    registry: { ...registry, models: [...registry.models, { name: "model-b", id: "provider/b" }] },
    fixtures: [
      {
        name: "fixture",
        dir: "fixtures/fixture",
        packageJson: { name: "fixture-package", e2e: { modelMatrix: "full" } },
        evals: ["one", "two"],
        realModelEvals: ["one"],
      },
    ],
  });
  assert.deepEqual(
    result.modelMatrix.map(({ model_name, model_evals, mock_evals }) => ({
      model_name,
      model_evals,
      mock_evals,
    })),
    [
      { model_name: "model-a", model_evals: "real-model", mock_evals: true },
      { model_name: "model-b", model_evals: "real-model", mock_evals: false },
    ],
  );
});

test("model shards split their evals between the real-model and mock passes", () => {
  const result = discoverTagged(
    {
      e2e: {
        modelShards: [
          { name: "mixed", evals: ["one", "two"] },
          { name: "untagged", evals: ["three"] },
        ],
      },
    },
    ["one", "two", "three"],
    ["two"],
  );
  assert.deepEqual(
    result.modelMatrix.map(({ shard, model_name, eval_ids, mock_eval_ids }) => ({
      shard,
      model_name,
      eval_ids,
      mock_eval_ids,
    })),
    [
      { shard: "untagged", model_name: "mock", eval_ids: undefined, mock_eval_ids: ["three"] },
      { shard: "mixed", model_name: "model-a", eval_ids: ["two"], mock_eval_ids: ["one"] },
    ],
  );
});

test('e2e.modelSuiteEvals "all" runs every eval on the real model and none with the mock', () => {
  const result = discoverTagged({ e2e: { modelSuiteEvals: "all" } }, ["one"], []);
  assert.deepEqual(
    result.modelMatrix.map(({ model_name, model_evals, mock_evals }) => ({
      model_name,
      model_evals,
      mock_evals,
    })),
    [{ model_name: "model-a", model_evals: "all", mock_evals: false }],
  );
});

test("e2e.modelSuiteEvals rejects unknown values", () => {
  assert.throws(
    () => discoverTagged({ e2e: { modelSuiteEvals: "some" } }, ["one"], ["one"]),
    /e2e.modelSuiteEvals must be "real-model" or "all"/u,
  );
});

test("isRealModelEval finds the literal tag among others", () => {
  assert.equal(isRealModelEval('defineEval({ tags: ["real-model"], test() {} })'), true);
  assert.equal(isRealModelEval("defineEval({ tags: ['hitl', 'real-model'] })"), true);
  assert.equal(isRealModelEval('defineEval({ tags: ["hitl"] }) // real-model'), false);
  assert.equal(isRealModelEval("defineEval({ description: 'no tags' })"), false);
});

test("a fixture whose evals are all real-model gets no world legs", () => {
  const result = discover({}, [{ name: "world-fixture", dir: "fixtures/world-fixture" }], ["one"]);
  for (const world of ["vercel", "postgres"]) {
    assert.deepEqual(
      worldMatrix(result, world).map(({ name }) => name),
      ["world-fixture"],
    );
  }
  assert.deepEqual(
    result.modelMatrix
      .filter(({ name }) => name === "fixture")
      .map(({ model_evals }) => model_evals),
    ["real-model"],
  );
});

test("a world with a fixtures list runs only those fixtures", () => {
  const listed = {
    ...registry,
    worlds: [{ name: "vercel", fixtures: ["listed"] }, { name: "postgres" }],
  };
  const result = discover({}, [{ name: "listed", dir: "fixtures/listed" }], undefined, listed);
  assert.deepEqual(
    worldMatrix(result, "vercel").map(({ name }) => name),
    ["listed"],
  );
  assert.deepEqual(
    worldMatrix(result, "postgres").map(({ name }) => name),
    ["fixture", "listed"],
  );
});

test("a world's fixtures list rejects unknown fixtures", () => {
  const listed = { ...registry, worlds: [{ name: "vercel", fixtures: ["missing"] }] };
  assert.throws(
    () => discover({}, [], undefined, listed),
    /world "vercel" lists unknown fixture "missing"/u,
  );
});

test("a world task must be defined by exactly the fixtures that world runs", () => {
  const tasked = {
    ...registry,
    worlds: [{ name: "vercel" }, { name: "postgres", package: "world-postgres", task: "e2e:pg" }],
  };
  const withTask = { scripts: { "e2e:pg": "node run.mjs" } };
  assert.equal(worldMatrix(discover(withTask, [], undefined, tasked), "postgres").length, 1);
  assert.throws(
    () => discover({}, [], undefined, tasked),
    /fixtures\/fixture\/package\.json needs a "e2e:pg" script/u,
  );
  assert.throws(
    () =>
      discover(
        withTask,
        [{ name: "other", dir: "fixtures/other", packageJson: withTask }],
        undefined,
        {
          ...tasked,
          worlds: [{ name: "vercel" }, { ...tasked.worlds[1], fixtures: ["fixture"] }],
        },
      ),
    /fixtures\/other\/package\.json defines "e2e:pg", but the "postgres" world does not run this fixture/u,
  );
});

test("packModelSuiteShards conserves every leg, isolates optional legs, and omits empty shards", () => {
  const twoModels = {
    ...registry,
    models: [...registry.models, { name: "model-b", id: "provider/model-b" }],
  };
  const result = discover(
    { e2e: { modelMatrix: "full", optionalModels: ["model-b"] } },
    [
      {
        name: "second",
        dir: "fixtures/second",
        packageJson: { e2e: { modelMatrix: "full", optionalModels: ["model-b"] } },
        evals: ["one", "two"],
        realModelEvals: ["one", "two"],
      },
      {
        name: "mock-only",
        dir: "fixtures/mock-only",
        evals: ["m1", "m2"],
        realModelEvals: [],
      },
    ],
    ["a", "b"],
    twoModels,
    ["a"],
  );

  const shards = JSON.parse(result.lines.match(/^model_shards=(.*)$/m)[1]);
  const requiredShards = JSON.parse(result.lines.match(/^model_shards_required=(.*)$/m)[1]);
  const optionalShards = JSON.parse(result.lines.match(/^model_shards_optional=(.*)$/m)[1]);
  assert.equal(optionalShards.length, 1);
  assert.ok(requiredShards.every((shard) => !shard.optional));
  assert.ok(optionalShards.every((shard) => shard.optional));
  assert.deepEqual([...requiredShards, ...optionalShards], shards);
  for (const shard of shards) {
    assert.ok(shard.legs.length > 0);
    assert.ok(shard.legs.every((leg) => leg.optional === shard.optional));
  }

  const key = (leg) => `${leg.name}:${leg.model_name}:${leg.shard ?? ""}`;
  const legs = JSON.parse(result.lines.match(/^model_matrix=(.*)$/m)[1]);
  assert.deepEqual(
    shards
      .flatMap((shard) => shard.legs)
      .map(key)
      .sort(),
    legs.map(key).sort(),
  );
});

test("packModelSuiteShards gives the repair eval a dedicated shard and separates fixture directories", () => {
  const selfModShards = [
    { name: "repair", evals: ["e1"] },
    { name: "edit-order-total", evals: ["e2"] },
    { name: "edit-identity", evals: ["e3"] },
    { name: "registry-browser", evals: ["e4"] },
    { name: "registry-slack", evals: ["e5"] },
    { name: "create-shipping", evals: ["e6"] },
    { name: "create-triage", evals: ["e7"] },
  ];
  const twoModels = {
    ...registry,
    models: [...registry.models, { name: "model-b", id: "provider/model-b" }],
  };
  const result = discover(
    {},
    [
      {
        name: "agent-self-modification",
        dir: "e2e/fixtures/agent-self-modification",
        packageJson: { e2e: { worlds: [], modelShards: selfModShards } },
        evals: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
        realModelEvals: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
      },
      {
        name: "agent-tasks",
        dir: "e2e/fixtures/agent-tasks",
        packageJson: { e2e: { worlds: [], modelMatrix: "full" } },
        evals: ["t1", "t2", "t3"],
        realModelEvals: ["t1", "t2", "t3"],
      },
      {
        name: "agent-compaction-regressions",
        dir: "e2e/fixtures/agent-compaction-regressions",
        packageJson: { e2e: { worlds: [], modelMatrix: "full" } },
        evals: ["c1", "c2", "c3"],
        realModelEvals: ["c1", "c2", "c3"],
      },
      {
        name: "agent-prompt-cache",
        dir: "e2e/fixtures/agent-prompt-cache",
        packageJson: { e2e: { worlds: [] } },
        evals: ["p1", "p2"],
        realModelEvals: ["p1", "p2"],
      },
      {
        name: "agent-subagents",
        dir: "e2e/fixtures/agent-subagents",
        packageJson: { e2e: { worlds: [], modelMatrix: "full" } },
        evals: ["s1", "s2", "s3", "s4"],
        realModelEvals: ["s1", "s2", "s3", "s4"],
      },
      ...Array.from({ length: 60 }, (_, index) => ({
        name: `light-fixture-${index}`,
        dir: `e2e/fixtures/light-fixture-${index}`,
        packageJson: { e2e: { worlds: [] } },
        evals: ["short"],
      })),
    ],
    undefined,
    twoModels,
  );

  const requiredShards = JSON.parse(result.lines.match(/^model_shards_required=(.*)$/m)[1]);
  assert.equal(requiredShards.length, 12);
  const repairShard = requiredShards.find((shard) =>
    shard.legs.some((leg) => leg.name === "agent-self-modification" && leg.shard === "repair"),
  );
  assert.equal(repairShard?.legs.length, 1);
  for (const shard of requiredShards) {
    const dirs = shard.legs.map((leg) => leg.dir);
    assert.equal(
      new Set(dirs).size,
      dirs.length,
      `shard ${shard.shard_id} has duplicate leg.dir: ${dirs.join(", ")}`,
    );
  }
});

test("packModelSuiteShards co-locates extension-build fixtures onto one shard", () => {
  const result = discover({}, [
    {
      name: "extensions",
      dir: "e2e/fixtures/extensions",
      packageJson: { e2e: { worlds: [] } },
      evals: ["e1"],
      realModelEvals: [],
    },
    {
      name: "dist-extensions",
      dir: "e2e/fixtures/dist-extensions",
      packageJson: { e2e: { worlds: [] } },
      evals: ["d1"],
      realModelEvals: [],
    },
    {
      name: "world-canary-extensions-bundling",
      dir: "e2e/fixtures/world-canary-extensions-bundling",
      packageJson: { e2e: { worlds: [] } },
      evals: ["w1"],
      realModelEvals: [],
    },
    {
      name: "agent-self-modification",
      dir: "e2e/fixtures/agent-self-modification",
      packageJson: { e2e: { worlds: [] } },
      evals: ["s1"],
      realModelEvals: ["s1"],
    },
    {
      name: "agent-tasks",
      dir: "e2e/fixtures/agent-tasks",
      packageJson: { e2e: { worlds: [] } },
      evals: ["t1"],
      realModelEvals: ["t1"],
    },
  ]);

  const requiredShards = JSON.parse(result.lines.match(/^model_shards_required=(.*)$/m)[1]);
  const extensionNames = new Set([
    "extensions",
    "dist-extensions",
    "world-canary-extensions-bundling",
  ]);
  const extensionShards = requiredShards.filter((shard) =>
    shard.legs.some((leg) => extensionNames.has(leg.name)),
  );
  assert.equal(extensionShards.length, 1);
  assert.deepEqual(
    extensionShards[0].legs.map((leg) => leg.name),
    ["dist-extensions", "extensions", "world-canary-extensions-bundling"],
  );
});

test("e2e.paths gates fixtures on pull_request and includes them on schedule or absent diff", () => {
  const baseFixtures = [
    withEvals({
      name: "always-on",
      dir: "e2e/fixtures/always-on",
      packageJson: { name: "always-on" },
    }),
    withEvals({
      name: "gated",
      dir: "e2e/fixtures/gated",
      packageJson: {
        name: "gated",
        e2e: {
          worlds: [],
          paths: ["packages/eve/src/self-modification/", "apps/docs/registry.json"],
        },
      },
      evals: ["one"],
      realModelEvals: ["one"],
    }),
  ];

  const nonMatchingPr = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "pull_request",
    changedFiles: ["packages/eve/src/kernel/decide.ts", "apps/docs/registry.json.bak"],
  });
  assert.deepEqual(
    nonMatchingPr.modelMatrix.map((leg) => leg.name),
    ["always-on"],
  );

  const reviewed = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "pull_request_review",
    changedFiles: ["packages/eve/src/kernel/decide.ts", "apps/docs/registry.json.bak"],
  });
  assert.deepEqual(reviewed.modelMatrix, nonMatchingPr.modelMatrix);

  const matchingDirPr = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "pull_request",
    changedFiles: ["packages/eve/src/self-modification/index.ts"],
  });
  assert.deepEqual(
    matchingDirPr.modelMatrix.map((leg) => leg.name),
    ["always-on", "gated"],
  );

  const matchingExactFilePr = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "pull_request",
    changedFiles: ["apps/docs/registry.json"],
  });
  assert.deepEqual(
    matchingExactFilePr.modelMatrix.map((leg) => leg.name),
    ["always-on", "gated"],
  );

  const nightly = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "schedule",
    changedFiles: ["packages/eve/src/kernel/decide.ts"],
  });
  assert.deepEqual(
    nightly.modelMatrix.map((leg) => leg.name),
    ["always-on", "gated"],
  );

  const missingDiffPr = discoverE2eFixtures({
    registry,
    fixtures: baseFixtures,
    eventName: "pull_request",
    changedFiles: undefined,
  });
  assert.deepEqual(
    missingDiffPr.modelMatrix.map((leg) => leg.name),
    ["always-on", "gated"],
  );

  assert.throws(() => discover({ e2e: { paths: [] } }), /e2e\.paths must be a non-empty array/u);
});

test("path-scoped fixtures with optionalModels skip unrelated PRs, isolate optional legs on matching PRs, and run in full on schedule", () => {
  const twoModels = {
    ...registry,
    models: [...registry.models, { name: "model-b", id: "provider/model-b" }],
  };
  const fixtures = [
    withEvals({
      name: "always-on",
      dir: "e2e/fixtures/always-on",
      packageJson: { name: "always-on" },
    }),
    withEvals({
      name: "agent-provider-quirks",
      dir: "e2e/fixtures/agent-provider-quirks",
      packageJson: {
        name: "agent-provider-quirks",
        e2e: {
          worlds: [],
          modelMatrix: "full",
          additionalModels: [{ name: "gemini-4-neon", id: "google/gemini-4-neon" }],
          optionalModels: ["gemini-4-neon"],
          paths: [
            "packages/eve/src/execution/model-port/",
            "e2e/fixtures/e2e-config/",
            "e2e/fixtures/agent-provider-quirks/",
          ],
        },
      },
      evals: ["quirk-1"],
      realModelEvals: ["quirk-1"],
    }),
  ];

  const unrelatedPr = discoverE2eFixtures({
    registry: twoModels,
    fixtures,
    eventName: "pull_request",
    changedFiles: ["packages/eve/src/channels/slack/adapter.ts"],
  });
  assert.deepEqual(
    unrelatedPr.modelMatrix.map((leg) => leg.name),
    ["always-on"],
  );
  assert.deepEqual(unrelatedPr.modelShardsOptional, []);

  const matchingPr = discoverE2eFixtures({
    registry: twoModels,
    fixtures,
    eventName: "pull_request",
    changedFiles: ["packages/eve/src/execution/model-port/call/attempt-helpers.ts"],
  });
  const requiredQuirks = matchingPr.modelShardsRequired
    .flatMap((shard) => shard.legs)
    .filter((leg) => leg.name === "agent-provider-quirks");
  const optionalQuirks = matchingPr.modelShardsOptional
    .flatMap((shard) => shard.legs)
    .filter((leg) => leg.name === "agent-provider-quirks");
  assert.deepEqual(
    requiredQuirks.map((leg) => leg.model_name),
    ["model-a", "model-b"],
  );
  assert.deepEqual(
    optionalQuirks.map((leg) => leg.model_name),
    ["gemini-4-neon"],
  );

  const nightly = discoverE2eFixtures({
    registry: twoModels,
    fixtures,
    eventName: "schedule",
    changedFiles: ["packages/eve/src/channels/slack/adapter.ts"],
  });
  assert.deepEqual(
    nightly.modelMatrix
      .filter((leg) => leg.name === "agent-provider-quirks")
      .map((leg) => ({ model: leg.model_name, optional: leg.optional })),
    [
      { model: "model-a", optional: false },
      { model: "model-b", optional: false },
      { model: "gemini-4-neon", optional: true },
    ],
  );
});

test("e2e.ci false excludes a fixture from model and world suites and rejects world tasks", () => {
  const tasked = {
    ...registry,
    worlds: [{ name: "vercel" }, { name: "postgres", package: "world-postgres", task: "e2e:pg" }],
  };
  const result = discover(
    { scripts: { "e2e:pg": "node run.mjs" } },
    [
      {
        name: "manual-only",
        dir: "apps/fixtures/manual-only",
        packageJson: { e2e: { ci: false } },
      },
    ],
    undefined,
    tasked,
  );
  assert.deepEqual(
    result.modelMatrix.map((leg) => leg.name),
    ["fixture"],
  );
  assert.deepEqual(
    worldMatrix(result, "postgres").map((leg) => leg.name),
    ["fixture"],
  );
  assert.deepEqual(
    worldMatrix(result, "vercel").map((leg) => leg.name),
    ["fixture"],
  );
  assert.throws(
    () =>
      discover(
        { scripts: { "e2e:pg": "node run.mjs" } },
        [
          {
            name: "manual-only",
            dir: "apps/fixtures/manual-only",
            packageJson: { e2e: { ci: false }, scripts: { "e2e:pg": "node run.mjs" } },
          },
        ],
        undefined,
        tasked,
      ),
    /defines "e2e:pg", but the "postgres" world does not run this fixture/u,
  );
});

test("the Vercel matrix keeps stress standalone, weights redeploys, emits has_redeploy, and emits unique artifact IDs", () => {
  const result = discover({}, [
    { name: "agent-workflow-stress", dir: "fixtures/stress" },
    { name: "shard-01", dir: "fixtures/shard-01", redeployEvals: ["world"] },
    ...["a", "b", "c", "d", "x", "y"].map((name) => ({ name, dir: `fixtures/${name}` })),
  ]);
  const shards = JSON.parse(result.lines.match(/^world_shards_vercel=(.*)$/m)[1]);
  const requiredShards = JSON.parse(result.lines.match(/^world_shards_required_vercel=(.*)$/m)[1]);
  const stressShards = JSON.parse(result.lines.match(/^world_shards_stress_vercel=(.*)$/m)[1]);
  const stressShard = shards.find((shard) => shard.is_stress);
  assert.deepEqual(
    stressShard?.fixtures.map((fixture) => fixture.name),
    ["agent-workflow-stress"],
  );
  assert.deepEqual(stressShards, [stressShard]);
  assert.deepEqual(
    requiredShards,
    shards.filter((shard) => !shard.is_stress),
  );
  assert.ok(requiredShards.every((shard) => !shard.is_stress));
  assert.ok(shards.some((shard) => shard.shard_id === "shard-01" && shard.fixtures.length > 1));
  const redeployShard = shards.find((shard) => shard.label === "shard-01");
  assert.deepEqual(
    redeployShard?.fixtures.map((fixture) => ({
      name: fixture.name,
      has_redeploy: fixture.has_redeploy,
    })),
    [{ name: "shard-01", has_redeploy: true }],
  );
  const nonRedeployFixtures = shards
    .flatMap((shard) => shard.fixtures)
    .filter((fixture) => fixture.name !== "shard-01");
  assert.ok(nonRedeployFixtures.length > 0);
  assert.ok(nonRedeployFixtures.every((fixture) => fixture.has_redeploy === false));
  assert.equal(new Set(shards.map((shard) => shard.shard_id)).size, shards.length);

  const allPackedNames = shards.flatMap((shard) => shard.fixtures.map((fixture) => fixture.name));
  assert.deepEqual(
    allPackedNames.sort(),
    worldMatrix(result, "vercel")
      .map((leg) => leg.name)
      .sort(),
  );
  assert.equal(isRedeployEval('defineEval({ tags: ["redeploy"] })'), true);
  assert.equal(isRedeployEval('defineEval({ tags: ["real-model"] })'), false);
});

test("the Vercel matrix packs both stress fixtures as independent standalone stress shards", () => {
  const result = discover({}, [
    { name: "agent-workflow-stress", dir: "e2e/fixtures/agent-workflow-stress" },
    { name: "agent-production-stress", dir: "e2e/fixtures/agent-production-stress" },
    ...["a", "b", "c"].map((name) => ({ name, dir: `fixtures/${name}` })),
  ]);
  const shards = JSON.parse(result.lines.match(/^world_shards_vercel=(.*)$/m)[1]);
  const requiredShards = JSON.parse(result.lines.match(/^world_shards_required_vercel=(.*)$/m)[1]);
  const stressShards = JSON.parse(result.lines.match(/^world_shards_stress_vercel=(.*)$/m)[1]);

  assert.equal(stressShards.length, 2);
  assert.deepEqual(
    stressShards.map((shard) => ({
      fixtures: shard.fixtures.map((fixture) => fixture.name),
      is_stress: shard.is_stress,
      label: shard.label,
      shard_id: shard.shard_id,
    })),
    [
      {
        fixtures: ["agent-workflow-stress"],
        is_stress: true,
        label: "agent-workflow-stress",
        shard_id: "fixture-agent-workflow-stress",
      },
      {
        fixtures: ["agent-production-stress"],
        is_stress: true,
        label: "agent-production-stress",
        shard_id: "fixture-agent-production-stress",
      },
    ],
  );
  assert.ok(requiredShards.every((shard) => !shard.is_stress));
  assert.equal(shards.length, requiredShards.length + stressShards.length);
});

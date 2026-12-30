// Discover e2e fixture directories for the CI matrices.
//
// Models and worlds live in e2e/matrix.json — edit that file to add either.
//
// Discovers fixtures with an `evals/` directory and emits GitHub Actions outputs:
//   model_matrix           Flat model-suite legs, one per fixture, model, and eval partition.
//   model_shards           Packed model-suite legs for e2e-local; optional legs are isolated.
//   model_shards_required  Required packed model-suite shards for e2e-local.
//   model_shards_optional  Optional packed model-suite shards for e2e-local.
//   world_matrix_<world>          Flat mock-model legs, one per fixture that runs in the world.
//   world_shards_<world>          Packed fixture legs for worlds that do not use a Turbo task.
//   world_shards_required_<world> Non-stress packed fixture legs for worlds without a Turbo task.
//   world_shards_stress_<world>   Standalone stress shard(s) for worlds without a Turbo task.
//
// See e2e/README.md for fixture selection and packing rules.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** The tag that marks evals needing a live model; the world suites exclude it. */
const REAL_MODEL_TAG = "real-model";
/** The tag that marks evals rebuilding and redeploying a fixture via alias. */
const REDEPLOY_TAG = "redeploy";
const LOCAL_REQUIRED_SHARDS = 12;
const LOCAL_OPTIONAL_SHARDS = 1;
const VERCEL_PACKED_SHARDS = 6;
const VERCEL_STRESS_FIXTURES = new Set(["agent-workflow-stress", "agent-production-stress"]);
const LOCAL_EXTENSION_BUILD_FIXTURES = new Set([
  "extensions",
  "dist-extensions",
  "world-canary-extensions-bundling",
]);
const LOCAL_NEED_TYPES_FIXTURES = new Set([
  ...LOCAL_EXTENSION_BUILD_FIXTURES,
  "agent-self-modification",
]);
const LOCAL_NEED_TYPES_BUILD_PENALTY = 50;
const LOCAL_FIXTURE_MIN_WEIGHT = {
  "agent-self-modification": 110,
  "agent-tasks": 105,
  "agent-subagents": 105,
  "agent-compaction-regressions": 95,
  "agent-prompt-cache": 95,
  "agent-workflow-stress": 85,
  "agent-production-stress": 45,
};

export function discoverE2eFixtures({ registry, fixtures, eventName, changedFiles }) {
  const models = validateNamedEntries(registry.models, "models", ["id"]);
  const worlds = validateNamedEntries(registry.worlds, "worlds", []);
  const normalizedFixtures = fixtures.map((fixture) => normalizeFixture(fixture, worlds));
  if (normalizedFixtures.length === 0) {
    throw new Error("No e2e fixtures with an evals/ directory were found.");
  }

  const activeChangedFiles =
    isPullRequest(eventName) && Array.isArray(changedFiles) ? changedFiles : undefined;
  const fixturesByName = new Map(normalizedFixtures.map((fixture) => [fixture.name, fixture]));
  const modelMatrix = normalizedFixtures
    .filter((fixture) => fixture.ci && matchesChangedPaths(fixture.paths, activeChangedFiles))
    .flatMap((fixture) => modelSuiteLegs(fixture, models));
  const packedModelShards = packModelSuiteShards(modelMatrix, fixturesByName);

  const outputs = [
    `model_matrix=${JSON.stringify(modelMatrix)}`,
    `model_shards=${JSON.stringify(packedModelShards.all)}`,
    `model_shards_required=${JSON.stringify(packedModelShards.required)}`,
    `model_shards_optional=${JSON.stringify(packedModelShards.optional)}`,
  ];
  for (const world of worlds) {
    // A world with a `fixtures` list runs only those; every fixture costs a deployment there.
    for (const name of world.fixtures ?? []) {
      const target = fixturesByName.get(name);
      if (target === undefined) {
        throw new Error(`e2e/matrix.json: world "${world.name}" lists unknown fixture "${name}".`);
      }
      if (!target.ci) {
        throw new Error(
          `e2e/matrix.json: world "${world.name}" lists fixture "${name}", which sets e2e.ci to false.`,
        );
      }
    }
    const legs = normalizedFixtures
      .filter(
        ({ ci, name, selectedWorlds, modelSuiteEvals }) =>
          ci &&
          selectedWorlds.includes(world.name) &&
          (world.fixtures === undefined || world.fixtures.includes(name)) &&
          runsInWorldSuites(modelSuiteEvals),
      )
      .map(({ name, packageName, dir }) => {
        const fixture = { name, package: packageName, dir };
        return world.package === undefined ? fixture : { ...fixture, world_package: world.package };
      });
    if (legs.length === 0) {
      throw new Error(`No e2e fixtures select the registered world "${world.name}".`);
    }
    // A world with a `task` also runs on Vercel CI as that Turbo task, which
    // exactly the fixtures this world runs must define.
    if (world.task !== undefined) {
      const selected = new Set(legs.map((leg) => leg.name));
      for (const fixture of normalizedFixtures) {
        const defined = Object.hasOwn(fixture.scripts, world.task);
        if (defined && !selected.has(fixture.name)) {
          throw new Error(
            `${fixture.dir}/package.json defines "${world.task}", but the "${world.name}" world does not run this fixture. Remove the script.`,
          );
        }
        if (!defined && selected.has(fixture.name)) {
          throw new Error(
            `${fixture.dir}/package.json needs a "${world.task}" script, because the "${world.name}" world runs this fixture on Vercel CI. Copy it from another fixture in that world.`,
          );
        }
      }
    }
    outputs.push(`world_matrix_${world.name}=${JSON.stringify(legs)}`);
    if (world.task === undefined) {
      const packed = packWorldSuiteShards(legs, fixturesByName);
      const requiredShards = packed.filter((shard) => !shard.is_stress);
      const stressShards = packed.filter((shard) => shard.is_stress);
      outputs.push(`world_shards_${world.name}=${JSON.stringify(packed)}`);
      outputs.push(`world_shards_required_${world.name}=${JSON.stringify(requiredShards)}`);
      outputs.push(`world_shards_stress_${world.name}=${JSON.stringify(stressShards)}`);
    }
  }
  return {
    lines: `${outputs.join("\n")}\n`,
    modelMatrix,
    modelShards: packedModelShards.all,
    modelShardsRequired: packedModelShards.required,
    modelShardsOptional: packedModelShards.optional,
    worlds,
    fixtures: normalizedFixtures,
  };
}

/**
 * Bin-packs model-suite legs into balanced CI shards while isolating optional
 * legs so `continue-on-error` keeps exact merge-blocking semantics and keeping
 * legs from the same fixture directory in separate shards whenever possible.
 */
function packModelSuiteShards(modelMatrix, fixturesByName) {
  const required = modelMatrix.filter((leg) => !leg.optional);
  const optional = modelMatrix.filter((leg) => leg.optional);
  const weightOf = (leg) => estimateLocalLegWeight(leg, fixturesByName.get(leg.name));
  const keyOf = (leg) =>
    `${leg.name}:${leg.model_name}${leg.shard === undefined ? "" : `:${leg.shard}`}`;
  const groupOf = (leg) => leg.dir;

  const toShards = (legs, targetCount, prefix, isOptional) => {
    const dedicated = isOptional
      ? []
      : legs
          .filter((leg) => leg.name === "agent-self-modification" && leg.shard === "repair")
          .slice(0, targetCount - 1);
    const sharedLegs = legs.filter((leg) => !dedicated.includes(leg));
    const sharedCount = targetCount - dedicated.length;
    let bins;
    if (!isOptional && sharedCount > 1) {
      const extensionLegs = sharedLegs.filter((leg) =>
        LOCAL_EXTENSION_BUILD_FIXTURES.has(leg.name),
      );
      const otherLegs = sharedLegs.filter((leg) => !LOCAL_EXTENSION_BUILD_FIXTURES.has(leg.name));
      const distinctExtensionDirs = new Set(extensionLegs.map((leg) => leg.dir)).size;
      if (
        extensionLegs.length > 0 &&
        otherLegs.length > 0 &&
        distinctExtensionDirs === extensionLegs.length
      ) {
        const sortedExtensionBin = [...extensionLegs].sort((a, b) =>
          keyOf(a).localeCompare(keyOf(b)),
        );
        bins = [
          sortedExtensionBin,
          ...packByWeight(otherLegs, sharedCount - 1, weightOf, keyOf, groupOf),
        ];
      }
    }
    bins ??= packByWeight(sharedLegs, sharedCount, weightOf, keyOf, groupOf);
    bins.push(...dedicated.map((leg) => [leg]));
    bins.sort((a, b) => keyOf(a[0]).localeCompare(keyOf(b[0])));
    const total = String(bins.length).padStart(2, "0");
    return bins.map((items, index) => {
      const num = String(index + 1).padStart(2, "0");
      return {
        shard_id: `${prefix}-${num}`,
        label: `${prefix} ${num}/${total}`,
        optional: isOptional,
        packages: [...new Set(items.map((leg) => leg.package))].sort(),
        legs: items,
      };
    });
  };

  const requiredShards = toShards(required, LOCAL_REQUIRED_SHARDS, "shard", false);
  const optionalShards = toShards(optional, LOCAL_OPTIONAL_SHARDS, "optional", true);
  return {
    required: requiredShards,
    optional: optionalShards,
    all: [...requiredShards, ...optionalShards],
  };
}

/**
 * Bin-packs world-suite legs into balanced CI shards while keeping fixtures
 * with dedicated workflow steps (such as stress perf reporting) standalone.
 */
function packWorldSuiteShards(worldLegs, fixturesByName) {
  const isStress = (leg) => VERCEL_STRESS_FIXTURES.has(leg.name);
  const bins = [
    ...worldLegs.filter(isStress).map((leg) => [leg]),
    ...packByWeight(
      worldLegs.filter((leg) => !isStress(leg)),
      VERCEL_PACKED_SHARDS,
      (leg) => estimateWorldLegWeight(fixturesByName.get(leg.name)),
      (leg) => leg.name,
    ),
  ];
  const totalMulti = String(bins.filter((items) => items.length > 1).length).padStart(2, "0");
  let multiIndex = 0;
  return bins.map((fixtures) => {
    const packed = fixtures.length > 1;
    const num = packed ? String(++multiIndex).padStart(2, "0") : "";
    const name = fixtures[0].name;
    return {
      shard_id: packed ? `shard-${num}` : `fixture-${name}`,
      label: packed ? `shard ${num}/${totalMulti}` : name,
      is_stress: !packed && isStress(fixtures[0]),
      packages: [...new Set(fixtures.map((leg) => leg.package))].sort(),
      fixtures: fixtures.map((leg) => ({
        ...leg,
        has_redeploy: Boolean(fixturesByName.get(leg.name)?.hasRedeployEval),
      })),
    };
  });
}

function packByWeight(items, maxBins, weightOf, keyOf, groupOf) {
  const binCount = Math.min(maxBins, items.length);
  if (binCount === 0) return [];
  const bins = Array.from({ length: binCount }, (_, index) => ({
    index,
    weight: 0,
    items: [],
    groupCounts: new Map(),
  }));
  const sorted = [...items].sort(
    (a, b) => weightOf(b) - weightOf(a) || keyOf(a).localeCompare(keyOf(b)),
  );
  for (const item of sorted) {
    const group = groupOf?.(item);
    bins.sort((a, b) => {
      if (group !== undefined) {
        const groupDiff = (a.groupCounts.get(group) ?? 0) - (b.groupCounts.get(group) ?? 0);
        if (groupDiff !== 0) return groupDiff;
      }
      return a.weight - b.weight || a.index - b.index;
    });
    bins[0].weight += weightOf(item);
    bins[0].items.push(item);
    if (group !== undefined) {
      bins[0].groupCounts.set(group, (bins[0].groupCounts.get(group) ?? 0) + 1);
    }
  }
  return bins
    .filter((bin) => bin.items.length > 0)
    .sort((a, b) => keyOf(a.items[0]).localeCompare(keyOf(b.items[0])))
    .map((bin) => bin.items);
}

function estimateLocalLegWeight(leg, fixture) {
  const totalIds = fixture?.modelSuiteEvals.ids.length ?? 1;
  const taggedIds = fixture?.modelSuiteEvals.tagged.length ?? 0;
  let realCount = 0;
  if (leg.model_evals !== "none") {
    if (Array.isArray(leg.eval_ids)) realCount = leg.eval_ids.length;
    else if (leg.model_evals === "all") realCount = totalIds;
    else realCount = taggedIds;
  }
  let mockCount = 0;
  if (leg.mock_evals === true) {
    mockCount = Array.isArray(leg.mock_eval_ids)
      ? leg.mock_eval_ids.length
      : Math.max(0, totalIds - taggedIds);
  }
  const shardPenalty = leg.shard === undefined ? 0 : 20;
  const needTypesPenalty = LOCAL_NEED_TYPES_FIXTURES.has(leg.name)
    ? LOCAL_NEED_TYPES_BUILD_PENALTY
    : 0;
  const estimated = Math.min(realCount, 6) * 14 + Math.min(mockCount, 30) * 1.5 + shardPenalty + 5;
  return Math.max(estimated, LOCAL_FIXTURE_MIN_WEIGHT[leg.name] ?? 0) + needTypesPenalty;
}

function estimateWorldLegWeight(fixture) {
  const totalIds = fixture?.modelSuiteEvals.ids.length ?? 1;
  const taggedIds = fixture?.modelSuiteEvals.tagged.length ?? 0;
  const mockCount = Math.max(0, totalIds - taggedIds);
  const redeployPenalty = fixture?.hasRedeployEval ? 60 : 0;
  return 18 + Math.min(mockCount, 35) * 0.8 + redeployPenalty;
}

/**
 * The model-suite legs of one fixture. Its `real-model` evals run on every
 * model it selects; its other evals run once, on the default model's leg, in a
 * second pass with the mock model, so they keep running against the local
 * world and its dev routes. A fixture without `real-model` evals gets one
 * mock-only leg.
 */
function modelSuiteLegs(fixture, models) {
  const { name, packageName, dir, modelMatrix, additionalModels, optionalModels } = fixture;
  const { modelShards, modelSuiteEvals } = fixture;
  const fixtureModels = uniqueModels([
    ...(modelMatrix === "full" ? models : models.slice(0, 1)),
    ...additionalModels,
  ]);
  const selectedNames = new Set(fixtureModels.map((model) => model.name));
  for (const optionalModel of optionalModels) {
    if (!selectedNames.has(optionalModel)) {
      throw new Error(
        `${dir}/package.json: optional model "${optionalModel}" is not selected by this fixture.`,
      );
    }
  }
  const base = { name, package: packageName, dir };
  // Each partition is a shard, or the whole fixture when it isn't sharded.
  const partitions = (modelShards ?? [{ evals: modelSuiteEvals.ids }]).map((shard) => ({
    shard,
    real: modelSuiteEvals.all
      ? shard.evals
      : shard.evals.filter((evalId) => modelSuiteEvals.tagged.includes(evalId)),
    mock: modelSuiteEvals.all
      ? []
      : shard.evals.filter((evalId) => !modelSuiteEvals.tagged.includes(evalId)),
  }));
  const ids = (shard, key, evalIds) => (shard.name === undefined ? {} : { [key]: evalIds });
  const legs = [];
  for (const { shard, real, mock } of partitions) {
    const shardFields = shard.name === undefined ? {} : { shard: shard.name };
    if (real.length === 0) {
      if (mock.length > 0) {
        legs.push({
          ...base,
          model_name: "mock",
          model_id: "mock",
          optional: false,
          model_evals: "none",
          mock_evals: true,
          ...shardFields,
          ...ids(shard, "mock_eval_ids", mock),
        });
      }
      continue;
    }
    for (const [index, model] of fixtureModels.entries()) {
      const withMock = index === 0 && mock.length > 0;
      legs.push({
        ...base,
        model_name: model.name,
        model_id: model.id,
        optional: optionalModels.includes(model.name),
        model_evals: modelSuiteEvals.all ? "all" : REAL_MODEL_TAG,
        mock_evals: withMock,
        ...shardFields,
        ...ids(shard, "eval_ids", real),
        ...(withMock ? ids(shard, "mock_eval_ids", mock) : {}),
      });
    }
  }
  // Keep model-major order: every partition of the first model, then the next.
  return legs.sort(
    (a, b) =>
      fixtureModels.findIndex((model) => model.name === a.model_name) -
      fixtureModels.findIndex((model) => model.name === b.model_name),
  );
}

/**
 * Whether a fixture has an eval the world suites run. They use the mock model and skip
 * `real-model` evals, so a fixture whose evals all carry the tag would only build and boot.
 */
function runsInWorldSuites(modelSuiteEvals) {
  return modelSuiteEvals.ids.some((evalId) => !modelSuiteEvals.tagged.includes(evalId));
}

function normalizeFixture(
  { name, dir, packageJson, evals = [], realModelEvals = evals, redeployEvals = [] },
  worlds,
) {
  const pkg = packageJson ?? {};
  const packageJsonPath = join(dir, "package.json");
  const packageName = validateE2ePackageName(pkg.name, packageJsonPath);
  const selectedWorlds = validateNames(
    pkg.e2e?.worlds ?? worlds.map((world) => world.name),
    `${packageJsonPath}: e2e.worlds`,
  );
  for (const selectedWorld of selectedWorlds) {
    if (!worlds.some((world) => world.name === selectedWorld)) {
      throw new Error(`${packageJsonPath}: unknown e2e world "${selectedWorld}".`);
    }
  }
  const ci = pkg.e2e?.ci ?? true;
  if (typeof ci !== "boolean") {
    throw new Error(`${packageJsonPath}: e2e.ci must be a boolean.`);
  }
  const paths =
    pkg.e2e?.paths === undefined
      ? undefined
      : validatePaths(pkg.e2e.paths, `${packageJsonPath}: e2e.paths`);
  const modelMatrix = pkg.e2e?.modelMatrix ?? "default";
  if (modelMatrix !== "default" && modelMatrix !== "full") {
    throw new Error(`${packageJsonPath}: e2e.modelMatrix must be "default" or "full".`);
  }
  const modelShards =
    pkg.e2e?.modelShards === undefined
      ? undefined
      : validateModelShards(pkg.e2e.modelShards, `${packageJsonPath}: e2e.modelShards`, evals);
  const modelSuiteEvals = pkg.e2e?.modelSuiteEvals ?? REAL_MODEL_TAG;
  if (modelSuiteEvals !== REAL_MODEL_TAG && modelSuiteEvals !== "all") {
    throw new Error(
      `${packageJsonPath}: e2e.modelSuiteEvals must be "${REAL_MODEL_TAG}" or "all".`,
    );
  }
  return {
    name,
    packageName,
    dir,
    ci,
    paths,
    scripts: pkg.scripts ?? {},
    modelMatrix,
    modelShards,
    modelSuiteEvals: {
      all: modelSuiteEvals === "all",
      ids: evals,
      tagged: evals.filter((evalId) => realModelEvals.includes(evalId)),
    },
    additionalModels: validateNamedEntries(
      pkg.e2e?.additionalModels ?? [],
      `${packageJsonPath}: e2e.additionalModels`,
      ["id"],
      { allowEmpty: true },
    ),
    optionalModels: validateNames(
      pkg.e2e?.optionalModels ?? [],
      `${packageJsonPath}: e2e.optionalModels`,
    ),
    selectedWorlds,
    hasRedeployEval: redeployEvals.length > 0,
  };
}

function matchesChangedPaths(paths, changedFiles) {
  if (paths === undefined || changedFiles === undefined) return true;
  return changedFiles.some((file) => paths.some((prefix) => matchesPathPrefix(file, prefix)));
}

function matchesPathPrefix(file, prefix) {
  const normalizedFile = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  const normalizedPrefix = prefix.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (normalizedPrefix.endsWith("/")) {
    return normalizedFile.startsWith(normalizedPrefix);
  }
  return normalizedFile === normalizedPrefix || normalizedFile.startsWith(`${normalizedPrefix}/`);
}

function validatePaths(entries, key) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${key} must be a non-empty array of path prefixes.`);
  }
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`${key} entries must be non-empty strings.`);
    }
  }
  return entries;
}

function isPullRequest(eventName) {
  return eventName === "pull_request" || eventName === "pull_request_review";
}

function resolveChangedFiles(eventName) {
  if (!isPullRequest(eventName)) return undefined;
  if (process.env.CHANGED_FILES !== undefined) {
    const parsed = process.env.CHANGED_FILES.split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    return parsed.length > 0 ? parsed : undefined;
  }
  const diff = spawnSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" });
  if (diff.status !== 0) return undefined;
  const parsed = diff.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : undefined;
}

function discoverFromDisk() {
  const roots = ["e2e/fixtures", "apps/fixtures"];
  const registry = JSON.parse(readFileSync("e2e/matrix.json", "utf8"));
  const fixtures = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort()) {
      const dir = join(root, name);
      if (!statSync(dir).isDirectory() || !existsSync(join(dir, "evals"))) continue;
      const packageJsonPath = join(dir, "package.json");
      fixtures.push({
        name,
        dir,
        evals: discoverEvalIds(join(dir, "evals")),
        realModelEvals: discoverEvalIds(join(dir, "evals"), isRealModelEval),
        redeployEvals: discoverEvalIds(join(dir, "evals"), isRedeployEval),
        packageJson: existsSync(packageJsonPath)
          ? JSON.parse(readFileSync(packageJsonPath, "utf8"))
          : undefined,
      });
    }
  }
  return { registry, fixtures };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const changedFiles = resolveChangedFiles(eventName);
  const result = discoverE2eFixtures({ ...discoverFromDisk(), eventName, changedFiles });
  console.error(
    `Discovered ${result.fixtures.length} fixtures (${result.modelMatrix.length} model-suite legs in ${result.modelShardsRequired.length} required + ${result.modelShardsOptional.length} optional shards, ${result.worlds.length} worlds).`,
  );
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, result.lines);
  else process.stdout.write(result.lines);
}

export function validateE2ePackageName(packageName, packageJsonPath) {
  if (
    typeof packageName !== "string" ||
    packageName.includes("...") ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(packageName)
  ) {
    throw new Error(`${packageJsonPath}: every e2e fixture needs a valid package name.`);
  }
  return packageName;
}

function isTaggedEval(source, tag) {
  return new RegExp(`\\btags:\\s*\\[[^\\]]*["']${tag}["']`, "u").test(source);
}

/** Whether an eval file declares the `real-model` tag, which evals write as a literal. */
export function isRealModelEval(source) {
  return isTaggedEval(source, REAL_MODEL_TAG);
}

/** Whether an eval file declares the `redeploy` tag, which evals write as a literal. */
export function isRedeployEval(source) {
  return isTaggedEval(source, REDEPLOY_TAG);
}

export function discoverEvalIds(root, include = () => true) {
  const evalIds = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (
        entry.isFile() &&
        entry.name.endsWith(".eval.ts") &&
        include(readFileSync(path, "utf8"))
      ) {
        evalIds.push(path.slice(root.length + 1, -".eval.ts".length).replaceAll("\\", "/"));
      }
    }
  };
  visit(root);
  return evalIds;
}

function validateModelShards(shards, key, discoveredEvalIds) {
  if (!Array.isArray(shards) || shards.length === 0) {
    throw new Error(`${key} must be a non-empty array.`);
  }
  const discovered = new Set(discoveredEvalIds);
  const assigned = new Set();
  const names = new Set();
  for (const shard of shards) {
    if (typeof shard?.name !== "string" || !/^[a-z0-9-]+$/.test(shard.name)) {
      throw new Error(`${key} shard names must be non-empty lowercase alphanumerics and dashes.`);
    }
    if (names.has(shard.name))
      throw new Error(`${key} contains duplicate shard name "${shard.name}".`);
    names.add(shard.name);
    if (!Array.isArray(shard.evals) || shard.evals.length === 0) {
      throw new Error(`${key} shard "${shard.name}" must have a non-empty eval list.`);
    }
    for (const evalId of shard.evals) {
      if (typeof evalId !== "string" || evalId.length === 0) {
        throw new Error(`${key} shard "${shard.name}" eval IDs must be non-empty strings.`);
      }
      if (assigned.has(evalId)) throw new Error(`${key} assigns eval "${evalId}" more than once.`);
      assigned.add(evalId);
      if (!discovered.has(evalId)) throw new Error(`${key} references unknown eval "${evalId}".`);
    }
  }
  const unassigned = discoveredEvalIds.filter((evalId) => !assigned.has(evalId));
  if (unassigned.length > 0) {
    throw new Error(
      `${key} does not assign discovered eval${unassigned.length === 1 ? "" : "s"}: ${unassigned.join(", ")}.`,
    );
  }
  return shards;
}

function validateNamedEntries(entries, key, requiredFields, options = {}) {
  if (!Array.isArray(entries) || (entries.length === 0 && options.allowEmpty !== true)) {
    throw new Error(`e2e/matrix.json: "${key}" must be a non-empty array.`);
  }
  const names = new Set();
  for (const entry of entries) {
    for (const field of ["name", ...requiredFields]) {
      if (typeof entry[field] !== "string" || entry[field].length === 0) {
        throw new Error(`e2e/matrix.json: every "${key}" entry needs a non-empty "${field}".`);
      }
    }
    if (!/^[a-z0-9-]+$/.test(entry.name)) {
      throw new Error(
        `e2e/matrix.json: "${key}" name "${entry.name}" must be lowercase alphanumerics and dashes.`,
      );
    }
    if (names.has(entry.name)) {
      throw new Error(`e2e/matrix.json: duplicate "${key}" name "${entry.name}".`);
    }
    names.add(entry.name);
  }
  return entries;
}

function validateNames(entries, key) {
  if (!Array.isArray(entries)) {
    throw new Error(`${key} must be an array.`);
  }
  const names = new Set();
  for (const entry of entries) {
    if (typeof entry !== "string" || !/^[a-z0-9-]+$/.test(entry)) {
      throw new Error(`${key} entries must be lowercase alphanumerics and dashes.`);
    }
    if (names.has(entry)) {
      throw new Error(`${key} contains duplicate model "${entry}".`);
    }
    names.add(entry);
  }
  return entries;
}

function uniqueModels(entries) {
  const ids = new Set();
  const names = new Set();
  return entries.filter((entry) => {
    if (ids.has(entry.id) || names.has(entry.name)) return false;
    ids.add(entry.id);
    names.add(entry.name);
    return true;
  });
}

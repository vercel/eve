// Plan from the harness's registry and probes, but the checkout under test's fixtures and matrix.
// Release backfills skip hosted worlds and date the run at the release's npm publish time.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverEvalIds,
  validateE2ePackageName,
} from "../../.github/scripts/discover-e2e-fixtures.mjs";
import { readJsonSync, writeJsonSync } from "../lib/reports.mjs";
import { resolveModelReleases } from "./catalog.mjs";
import { fixtureDigest, gitObjectId } from "./digest.mjs";
import { evalFlags, releasePublishedAt, releaseTag } from "./release.mjs";

export const PLAN_SCHEMA_VERSION = 1;
const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE_ROOTS = ["e2e/fixtures", "apps/fixtures"];
const STARTUP_SUBJECTS = { minimal: { tools: 0 } };
const validName = (name) => typeof name === "string" && /^[a-z0-9-]+$/.test(name);
const entryNames = (entries) => entries.map(({ name }) => name);
const duplicates = (entries) => new Set(entries).size !== entries.length;

function invalid(message) {
  throw new Error(`e2e/benchmark.json: ${message}`);
}

function integer(value, label, max = 10) {
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`${label} must be an integer from 1 to ${max}.`);
  return value;
}

function setting(value, key, max) {
  return integer(value, `e2e/benchmark.json: "${key}"`, max);
}

function requireArray(entries, key, allowEmpty = false) {
  if (!Array.isArray(entries) || (!allowEmpty && entries.length === 0))
    invalid(`"${key}" must be a non-empty array.`);
}

function names(entries, key, allowEmpty) {
  requireArray(entries, key, allowEmpty);
  if (entries.some((name) => !validName(name)))
    invalid(`"${key}" entries must be lowercase alphanumerics and dashes.`);
  if (duplicates(entries)) invalid(`"${key}" contains duplicates.`);
  return entries;
}

function readModels(entries) {
  requireArray(entries, "models");
  const seen = new Set();
  for (const entry of entries) {
    if (!validName(entry?.name)) invalid('every "models" entry needs a lowercase-dashed "name".');
    const { name, id } = entry;
    if (typeof id !== "string" || !id.length)
      invalid(`"models" entry "${name}" needs a gateway "id".`);
    if (seen.has(name) || seen.has(id)) invalid(`duplicate "models" entry "${name}".`);
    seen.add(name).add(id);
  }
  return entries.map(({ name, id }) => ({ name, id }));
}

function readProbe(registry, key) {
  const value = registry[key];
  if (value === undefined) return null;
  const runs = setting(value?.runs, `${key}.runs`);
  if (key !== "devStartup") return { runs };
  if (runs < 2) invalid('"devStartup.runs" must include a warm run after the cold one.');
  const subjects = names(value.subjects, "devStartup.subjects");
  const unknown = subjects.filter((name) => !Object.hasOwn(STARTUP_SUBJECTS, name));
  if (unknown.length)
    invalid(
      `unknown "devStartup.subjects" ${unknown.join(", ")}; choose from ${Object.keys(STARTUP_SUBJECTS).join(", ")}.`,
    );
  return { runs, subjects: subjects.map((name) => ({ name, ...STARTUP_SUBJECTS[name] })) };
}

function readMockWorlds(entries, matrix, mockFixtures) {
  if (!Array.isArray(entries)) invalid('"mockWorlds" must be an array.');
  const matrixWorlds = new Map((matrix?.worlds ?? []).map((world) => [world.name, world]));
  const worlds = entries.map((entry) => {
    const { name, fixtures } = typeof entry === "string" ? { name: entry } : (entry ?? {});
    if (!validName(name)) invalid('every "mockWorlds" entry needs a lowercase-dashed name.');
    if (name !== "local" && !matrixWorlds.has(name))
      invalid(
        `mock world "${name}" must be "local" or a world in e2e/matrix.json (${[...matrixWorlds.keys()].join(", ")}).`,
      );
    if (fixtures !== undefined) {
      const unknown = names(fixtures, `mockWorlds.${name}.fixtures`).filter(
        (fixture) => !mockFixtures.includes(fixture),
      );
      if (unknown.length)
        invalid(`mock world "${name}" fixtures must be mock fixtures (${unknown.join(", ")}).`);
    }
    const pkg = matrixWorlds.get(name)?.package;
    return { name, package: pkg, hosted: name !== "local" && pkg === undefined, fixtures };
  });
  if (duplicates(entryNames(worlds))) invalid('"mockWorlds" contains duplicates.');
  return worlds;
}

function narrowNames(entries, input, label) {
  if (input === undefined || input.trim() === "") return entries;
  const requested = input
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (requested.length === 1 && requested[0] === "none") return [];
  if (duplicates(requested))
    throw new Error(`Benchmark ${label} input "${input}" contains duplicates.`);
  const known = new Map(entries.map((entry) => [entry.name, entry]));
  const unknown = requested.filter((name) => !known.has(name));
  if (unknown.length)
    throw new Error(
      `Unknown benchmark ${label}${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}; choose from ${[...known.keys()].join(", ")} (or "none").`,
    );
  return requested.map((name) => known.get(name));
}

/**
 * Validate the whole registry before dispatch narrowing. Backfills may predate fixtures.
 * @param {{ registry: any, matrix: any,
 *   findFixture: (name: string) => { dir: string, evalIds: string[], packageJson?: any } | undefined,
 *   narrow?: { models?: string, fixtures?: string, attempts?: string }, backfill?: boolean }} input
 */
export function selectBenchmark({ registry, matrix, findFixture, narrow = {}, backfill = false }) {
  const models = readModels(registry?.models);
  const attempts = setting(registry.attempts, "attempts");
  const mockAttempts = setting(registry.mockAttempts, "mockAttempts");
  const devStartup = readProbe(registry, "devStartup");
  const packageProbe = readProbe(registry, "package");
  const init = readProbe(registry, "init");
  const legs = setting(registry.concurrency?.legs, "concurrency.legs", 50);
  const evalsPerLeg = setting(registry.concurrency?.evalsPerLeg, "concurrency.evalsPerLeg", 16);
  const liveNames = names(registry.fixtures, "fixtures");
  const mockNames =
    registry.mockFixtures === undefined
      ? liveNames
      : names(registry.mockFixtures, "mockFixtures", true);
  const mockWorlds = readMockWorlds(registry.mockWorlds ?? [], matrix, mockNames).filter(
    (world) => !(backfill && world.hosted),
  );

  const fixtures = [];
  const absentFixtures = [];
  for (const name of new Set([...liveNames, ...mockNames])) {
    const found = findFixture(name);
    if (found === undefined) {
      if (!backfill)
        invalid(
          `fixture "${name}" was not found with an evals/ directory under ${FIXTURE_ROOTS.join(" or ")}.`,
        );
      absentFixtures.push(name);
      continue;
    }
    if (found.evalIds.length === 0) invalid(`fixture "${name}" has no *.eval.ts files.`);
    const packageName = validateE2ePackageName(
      found.packageJson?.name,
      `${found.dir}/package.json`,
    );
    fixtures.push({ name, packageName, ...found });
  }
  const selectedModels = narrowNames(models, narrow.models, "model");
  const selectedNames = new Set(entryNames(narrowNames(fixtures, narrow.fixtures, "fixture")));
  const subset = (allowed) =>
    fixtures.filter(({ name }) => selectedNames.has(name) && allowed.includes(name));
  return {
    attempts:
      narrow.attempts === undefined || narrow.attempts === ""
        ? attempts
        : integer(Number(narrow.attempts), "attempts input"),
    mockAttempts,
    devStartup,
    package: packageProbe,
    init,
    concurrency: { legs: Math.max(1, Math.min(legs, selectedModels.length)), evalsPerLeg },
    models: selectedModels,
    fixtures: subset(liveNames),
    mockFixtures: subset(mockNames),
    mockWorlds,
    absentFixtures,
  };
}

/** Model-innermost ordering spreads concurrent legs across models and each eval's attempts over time. */
export function planLegs({
  models,
  fixtures,
  attempts,
  mockAttempts = 1,
  mockFixtures = fixtures,
  mockWorlds,
}) {
  function expand(kind, count, subjects, targets) {
    const legs = [];
    for (let attempt = 1; attempt <= count; attempt++) {
      for (const fixture of subjects) {
        for (const target of targets) {
          const world = kind === "mock" ? target : { name: "local" };
          const model = kind === "live" ? target : { name: "mock", id: "mock" };
          if (kind === "mock" && !runsOn(fixture, world)) continue;
          legs.push({
            leg_id: [kind, fixture.name, model.name, world.name, attempt].join("__"),
            kind,
            fixture: fixture.name,
            package: fixture.packageName,
            dir: fixture.dir,
            model_name: model.name,
            model_id: model.id,
            world: world.name,
            world_package: world.package ?? "",
            hosted: world.hosted === true,
            attempt,
          });
        }
      }
    }
    return legs;
  }
  return {
    live: expand("live", attempts, fixtures, models),
    mock: expand("mock", mockAttempts, mockFixtures, mockWorlds),
  };
}

function runsOn(fixture, world) {
  const selected = fixture.packageJson?.e2e?.worlds;
  return (
    (world.fixtures === undefined || world.fixtures.includes(fixture.name)) &&
    (world.name === "local" || !Array.isArray(selected) || selected.includes(world.name))
  );
}

function findFixtureOnDisk(name) {
  for (const root of FIXTURE_ROOTS) {
    const dir = join(root, name);
    const evals = join(dir, "evals");
    const pkg = join(dir, "package.json");
    if (existsSync(evals))
      return {
        dir,
        evalIds: discoverEvalIds(evals),
        packageJson: existsSync(pkg) ? readJsonSync(pkg) : undefined,
      };
  }
}

// The harness script defines the probe even when the code under test is a release tag.
function digestProbe(script, probe) {
  if (probe === null) return null;
  const body = readFileSync(join(HARNESS_ROOT, `packages/eve/scripts/benchmark-${script}.mjs`));
  const digest = createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
  if (!probe.subjects) return { ...probe, digest };
  return { ...probe, subjects: probe.subjects.map((subject) => ({ ...subject, digest })) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [planPath, shaArgument] = process.argv.slice(2);
  if (planPath === undefined) {
    console.error("Usage: node scripts/eval-benchmark/plan.mjs <plan.json> [sha]");
    process.exit(1);
  }
  const sha = shaArgument ?? gitObjectId("HEAD");
  const release = process.env.BENCHMARK_RELEASE || undefined;
  const eveVersion = readJsonSync("packages/eve/package.json").version;
  if (release !== undefined && eveVersion !== release)
    throw new Error(
      `The checkout at ${sha} is eve ${eveVersion}, not ${releaseTag(release)}; check out the release's tag to backfill it.`,
    );
  const selection = selectBenchmark({
    registry: readJsonSync(join(HARNESS_ROOT, "e2e/benchmark.json")),
    matrix: readJsonSync("e2e/matrix.json"),
    findFixture: findFixtureOnDisk,
    narrow: {
      models: process.env.BENCHMARK_MODELS,
      fixtures: process.env.BENCHMARK_FIXTURES,
      attempts: process.env.BENCHMARK_ATTEMPTS,
    },
    backfill: release !== undefined,
  });
  const { absentFixtures, devStartup, package: packageProbe, init, concurrency } = selection;
  if (absentFixtures.length)
    console.error(
      `eve ${eveVersion} predates registry fixtures ${absentFixtures.join(", ")}; they are not planned.`,
    );
  const models = await resolveModelReleases(selection.models);
  const { live, mock } = planLegs({ ...selection, models });
  const plannedAt =
    release === undefined ? new Date().toISOString() : await releasePublishedAt(release);
  const keepState = release === undefined || evalFlags(release).keepState;
  const source =
    release === undefined
      ? undefined
      : {
          kind: "release-backfill",
          repository: process.env.GITHUB_REPOSITORY ?? null,
          release,
          tag: releaseTag(release),
          published_at: plannedAt,
          executed_at: new Date().toISOString(),
          harness_sha: gitObjectId("HEAD", HARNESS_ROOT),
        };
  writeJsonSync(planPath, {
    schema_version: PLAN_SCHEMA_VERSION,
    sha,
    eve_version: eveVersion,
    planned_at: plannedAt,
    source,
    registry: {
      attempts: selection.attempts,
      mock_attempts: selection.mockAttempts,
      dev_startup: digestProbe("startup", devStartup),
      package: digestProbe("package", packageProbe),
      init: digestProbe("init", init),
      concurrency: { legs: concurrency.legs, evals_per_leg: concurrency.evalsPerLeg },
      models,
      mock_worlds: entryNames(selection.mockWorlds),
      mock_fixtures: entryNames(selection.mockFixtures),
      fixtures: [...new Set([...selection.fixtures, ...selection.mockFixtures])].map(
        ({ name, dir, evalIds }) => ({
          name,
          dir,
          digest: fixtureDigest(sha, dir),
          eval_ids: evalIds,
        }),
      ),
    },
    legs: [...live, ...mock],
  });
  const outputs = {
    live_matrix: live,
    mock_matrix: mock.filter((leg) => !leg.hosted),
    hosted_matrix: mock.filter((leg) => leg.hosted),
    dev_startup: devStartup,
    package: packageProbe,
    init,
    max_parallel: concurrency.legs,
    evals_per_leg: concurrency.evalsPerLeg,
    keep_state: keepState,
  };
  const lines = Object.entries(outputs)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}\n`)
    .join("");
  console.error(
    `Planned ${live.length} live and ${mock.length} mock legs at ${sha} (eve ${eveVersion}${release === undefined ? "" : `, dated ${plannedAt}`}).`,
  );
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
}

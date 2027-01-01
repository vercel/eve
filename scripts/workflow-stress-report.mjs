import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const PERFORMANCE_LOG_PREFIX = "EVE_WORKFLOW_STRESS_METRIC=";
const REQUIRED_V1_SCENARIOS = ["concurrent", "sequential"];

export async function collectWorkflowStressMetrics(artifactsRoot, options = {}) {
  const artifactPaths = (await findJsonFiles(artifactsRoot)).sort();
  const metricsByRun = new Map();
  const requestedFixture = options.fixture;

  for (const artifactPath of artifactPaths) {
    const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
    const logs = artifact?.result?.logs;

    if (!Array.isArray(logs)) {
      continue;
    }

    for (const log of logs) {
      if (typeof log !== "string") {
        continue;
      }

      const markerIndex = log.indexOf(PERFORMANCE_LOG_PREFIX);

      if (markerIndex === -1) {
        continue;
      }

      const metric = JSON.parse(log.slice(markerIndex + PERFORMANCE_LOG_PREFIX.length));
      if (requestedFixture !== undefined && metric?.fixture !== requestedFixture) {
        continue;
      }
      validateMetric(metric, artifactPath);
      const runDirectory = findEvalRunDirectory(artifactsRoot, artifactPath);
      const runBucket = metricsByRun.get(runDirectory) ?? {
        fixture: metric.fixture,
        scenarios: new Map(),
        schemaVersion: metric.schemaVersion,
      };
      if (
        runBucket.schemaVersion !== metric.schemaVersion ||
        runBucket.fixture !== metric.fixture
      ) {
        throw new Error(
          `Mixed Workflow stress metric fixtures or schema versions in ${runDirectory} (${artifactPath})`,
        );
      }
      runBucket.scenarios.set(metric.scenario, { artifactPath, metric });
      metricsByRun.set(runDirectory, runBucket);
    }
  }

  const latestRun = [...metricsByRun.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .at(-1);

  if (latestRun === undefined) {
    throw new Error(
      requestedFixture === undefined
        ? `Missing Workflow stress metrics under ${artifactsRoot}`
        : `Missing Workflow stress metrics for fixture "${requestedFixture}" under ${artifactsRoot}`,
    );
  }

  const [runDirectory, runBucket] = latestRun;
  const metricsByScenario = runBucket.scenarios;

  if (runBucket.schemaVersion === 1) {
    for (const scenario of REQUIRED_V1_SCENARIOS) {
      if (!metricsByScenario.has(scenario)) {
        throw new Error(
          `Latest Workflow stress metric run ${runDirectory} is missing the ${scenario} scenario`,
        );
      }
    }

    return {
      runDirectory,
      ...Object.fromEntries(
        [...metricsByScenario.entries()].map(([scenario, entry]) => [scenario, entry]),
      ),
    };
  }

  const requiredScenarios = options.requiredScenarios ?? [];
  for (const scenario of requiredScenarios) {
    if (!metricsByScenario.has(scenario)) {
      throw new Error(
        `Latest Workflow stress metric run ${runDirectory} is missing the ${scenario} scenario`,
      );
    }
  }

  const orderedScenarios = Object.fromEntries(
    [...metricsByScenario.entries()].sort(([left], [right]) => left.localeCompare(right, "en")),
  );

  return {
    fixture: runBucket.fixture,
    runDirectory,
    scenarios: orderedScenarios,
    schemaVersion: 2,
  };
}

export function createWorkflowStressReport(metrics, metadata = {}) {
  if (metrics?.schemaVersion === 2) {
    return createV2StressReport(metrics, metadata);
  }

  const sequentialSamples = metrics.sequential.metric.samples;
  const firstConcurrentBatch = metrics.concurrent.metric.batches.find(
    (batch) => batch.turnNumber === 1,
  );
  const secondConcurrentBatch = metrics.concurrent.metric.batches.find(
    (batch) => batch.turnNumber === 2,
  );

  if (firstConcurrentBatch === undefined || secondConcurrentBatch === undefined) {
    throw new Error("Concurrent Workflow stress metric must include turn 1 and turn 2 batches");
  }

  return {
    generatedAt: new Date().toISOString(),
    metadata,
    schemaVersion: 1,
    scenarios: {
      concurrent: {
        firstTurns: summarizeSamples(firstConcurrentBatch.samples),
        firstTurnsBatchDurationMs: firstConcurrentBatch.batchDurationMs,
        secondTurns: summarizeSamples(secondConcurrentBatch.samples),
        secondTurnsBatchDurationMs: secondConcurrentBatch.batchDurationMs,
      },
      sequential: {
        allTurns: summarizeSamples(sequentialSamples),
        coldTurn: summarizeSamples(sequentialSamples.slice(0, 1)),
        firstTenWarmTurns: summarizeSamples(sequentialSamples.slice(1, 11)),
        sequentialTurnOrderSlopeMsPerTurn: calculateLinearSlope(
          sequentialSamples.slice(1).map((sample) => [sample.turnNumber, sample.durationMs]),
        ),
        lastTenTurns: summarizeSamples(sequentialSamples.slice(-10)),
        warmTurns: summarizeSamples(sequentialSamples.slice(1)),
      },
    },
    sources: {
      concurrent: metrics.concurrent.artifactPath,
      runDirectory: metrics.runDirectory,
      sequential: metrics.sequential.artifactPath,
    },
  };
}

function createV2StressReport(metrics, metadata) {
  const scenarioEntries = Object.entries(metrics.scenarios).sort(([left], [right]) =>
    left.localeCompare(right, "en"),
  );
  if (scenarioEntries.length === 0) {
    throw new Error("Cannot build a v2 Workflow stress report without scenarios");
  }

  const scenarios = {};
  const sourceScenarios = {};

  for (const [scenarioName, { artifactPath, metric }] of scenarioEntries) {
    const byKindMap = new Map();
    const byPhaseMap = new Map();

    for (const sample of metric.samples) {
      if (typeof sample.kind === "string" && sample.kind.length > 0) {
        const list = byKindMap.get(sample.kind) ?? [];
        list.push(sample);
        byKindMap.set(sample.kind, list);
      }

      if (sample.phases !== undefined && typeof sample.phases === "object") {
        for (const [phaseName, durationMs] of Object.entries(sample.phases)) {
          const list = byPhaseMap.get(phaseName) ?? [];
          list.push({ durationMs });
          byPhaseMap.set(phaseName, list);
        }
      }
    }

    const byKind = Object.fromEntries(
      [...byKindMap.entries()]
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([kind, samples]) => [kind, summarizeSamples(samples)]),
    );

    const phases = Object.fromEntries(
      [...byPhaseMap.entries()]
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([phase, samples]) => [phase, summarizeSamples(samples)]),
    );

    scenarios[scenarioName] = {
      allTurns: summarizeSamples(metric.samples),
      byKind,
      ...(metric.metadata !== undefined && { metadata: metric.metadata }),
      phases,
    };
    sourceScenarios[scenarioName] = artifactPath;
  }

  return {
    fixture: metrics.fixture,
    generatedAt: new Date().toISOString(),
    metadata,
    scenarios,
    schemaVersion: 2,
    sources: {
      runDirectory: metrics.runDirectory,
      scenarios: sourceScenarios,
    },
  };
}

export function renderWorkflowStressMarkdown(report) {
  if (report?.schemaVersion === 2) {
    return renderV2StressMarkdown(report);
  }

  const sequential = report.scenarios.sequential;
  const concurrent = report.scenarios.concurrent;
  const rows = [
    ["Sequential, all turns", sequential.allTurns],
    ["Sequential, first/cold turn", sequential.coldTurn],
    ["Sequential, warm turns 2–100", sequential.warmTurns],
    ["Sequential, first 10 warm turns (2–11)", sequential.firstTenWarmTurns],
    ["Sequential, turns 91–100", sequential.lastTenTurns],
    ["Concurrent, first turn", concurrent.firstTurns],
    ["Concurrent, second turn", concurrent.secondTurns],
  ];
  const hostLabel = report.metadata?.host === "world" ? "WorldActor" : "Workflow";
  const lines = [
    `## ${hostLabel} stress performance`,
    "",
    "> Informational hosted measurement. Compare paired base/head runs before attributing a change; this report is not a performance gate.",
    "",
    "| Scenario | Samples | Mean | p50 | p90 | p95 | Min | Max |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(([label, summary]) =>
      [
        `| ${label}`,
        summary.count,
        formatDuration(summary.meanMs),
        formatDuration(summary.p50Ms),
        formatDuration(summary.p90Ms),
        formatDuration(summary.p95Ms),
        formatDuration(summary.minMs),
        `${formatDuration(summary.maxMs)} |`,
      ].join(" | "),
    ),
    "",
    `Sequential warm turn-order slope: **${sequential.sequentialTurnOrderSlopeMsPerTurn.toFixed(2)} ms/turn** (history-correlated, but also time-order confounded).`,
    `Concurrent batch wall time: **${formatDuration(concurrent.firstTurnsBatchDurationMs)}** first turns, **${formatDuration(concurrent.secondTurnsBatchDurationMs)}** second turns.`,
  ];

  const metadata = Object.entries(report.metadata).filter(([, value]) => value !== undefined);

  if (metadata.length > 0) {
    lines.push(
      "",
      `Run: ${metadata.map(([key, value]) => `${key}=\`${String(value)}\``).join(", ")}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

function renderV2StressMarkdown(report) {
  const scenarioEntries = Object.entries(report.scenarios).sort(([left], [right]) =>
    left.localeCompare(right, "en"),
  );
  const lines = [
    `## Production stress performance (\`${report.fixture}\`)`,
    "",
    "> Informational hosted measurement. Compare paired base/head runs before attributing a change; this report is not a performance gate.",
    "",
    "### Scenarios",
    "",
    "| Scenario | Samples | Mean | p50 | p90 | p95 | Min | Max |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...scenarioEntries.map(([name, entry]) =>
      [
        `| \`${name}\``,
        entry.allTurns.count,
        formatMilliseconds(entry.allTurns.meanMs),
        formatMilliseconds(entry.allTurns.p50Ms),
        formatMilliseconds(entry.allTurns.p90Ms),
        formatMilliseconds(entry.allTurns.p95Ms),
        formatMilliseconds(entry.allTurns.minMs),
        `${formatMilliseconds(entry.allTurns.maxMs)} |`,
      ].join(" | "),
    ),
  ];

  const kindRows = [];
  for (const [scenarioName, entry] of scenarioEntries) {
    for (const [kind, summary] of Object.entries(entry.byKind ?? {})) {
      kindRows.push([scenarioName, kind, summary]);
    }
  }
  if (kindRows.length > 0) {
    lines.push(
      "",
      "### Breakdown by turn kind",
      "",
      "| Scenario | Kind | Samples | p50 | p95 | Max |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
      ...kindRows.map(([scenarioName, kind, summary]) =>
        [
          `| \`${scenarioName}\``,
          `\`${kind}\``,
          summary.count,
          formatMilliseconds(summary.p50Ms),
          formatMilliseconds(summary.p95Ms),
          `${formatMilliseconds(summary.maxMs)} |`,
        ].join(" | "),
      ),
    );
  }

  const phaseRows = [];
  for (const [scenarioName, entry] of scenarioEntries) {
    for (const [phase, summary] of Object.entries(entry.phases ?? {})) {
      phaseRows.push([scenarioName, phase, summary]);
    }
  }
  if (phaseRows.length > 0) {
    lines.push(
      "",
      "### Per-phase breakdown",
      "",
      "| Scenario | Phase | Samples | p50 | p95 | Max |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
      ...phaseRows.map(([scenarioName, phase, summary]) =>
        [
          `| \`${scenarioName}\``,
          `\`${phase}\``,
          summary.count,
          formatMilliseconds(summary.p50Ms),
          formatMilliseconds(summary.p95Ms),
          `${formatMilliseconds(summary.maxMs)} |`,
        ].join(" | "),
      ),
    );
  }

  const metadata = Object.entries(report.metadata ?? {}).filter(([, value]) => value !== undefined);
  if (metadata.length > 0) {
    lines.push(
      "",
      `Run: ${metadata.map(([key, value]) => `${key}=\`${String(value)}\``).join(", ")}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

function summarizeSamples(samples) {
  const values = samples.map((sample) => sample.durationMs).sort((left, right) => left - right);

  if (values.length === 0) {
    throw new Error("Cannot summarize an empty Workflow stress sample set");
  }

  return {
    count: values.length,
    maxMs: values.at(-1),
    meanMs: values.reduce((total, value) => total + value, 0) / values.length,
    minMs: values[0],
    p50Ms: percentile(values, 0.5),
    p90Ms: percentile(values, 0.9),
    p95Ms: percentile(values, 0.95),
  };
}

function percentile(sortedValues, probability) {
  const position = (sortedValues.length - 1) * probability;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lowerValue = sortedValues[lowerIndex];
  const upperValue = sortedValues[upperIndex];

  return lowerValue + (upperValue - lowerValue) * (position - lowerIndex);
}

function calculateLinearSlope(points) {
  const xMean = points.reduce((total, [x]) => total + x, 0) / points.length;
  const yMean = points.reduce((total, [, y]) => total + y, 0) / points.length;
  let numerator = 0;
  let denominator = 0;

  for (const [x, y] of points) {
    numerator += (x - xMean) * (y - yMean);
    denominator += (x - xMean) ** 2;
  }

  return denominator === 0 ? 0 : numerator / denominator;
}

function formatDuration(milliseconds) {
  return `${(milliseconds / 1_000).toFixed(3)}s`;
}

function formatMilliseconds(milliseconds) {
  return `${milliseconds.toFixed(1)} ms`;
}

function validateMetric(metric, artifactPath) {
  if (metric?.schemaVersion === 2) {
    validateV2Metric(metric, artifactPath);
    return;
  }

  if (
    metric?.schemaVersion !== 1 ||
    metric.fixture !== "agent-workflow-stress" ||
    !REQUIRED_V1_SCENARIOS.includes(metric.scenario) ||
    metric.unit !== "milliseconds"
  ) {
    throw new Error(`Invalid Workflow stress metric in ${artifactPath}`);
  }

  if (metric.scenario === "sequential") {
    validateSamples(metric.samples, artifactPath, "turnNumber");
    return;
  }

  if (!Array.isArray(metric.batches) || metric.batches.length === 0) {
    throw new Error(`Invalid concurrent Workflow stress batches in ${artifactPath}`);
  }

  for (const batch of metric.batches) {
    if (!Number.isInteger(batch?.turnNumber) || !isFiniteNonnegative(batch?.batchDurationMs)) {
      throw new Error(`Invalid concurrent Workflow stress batch in ${artifactPath}`);
    }

    validateSamples(batch.samples, artifactPath, "sessionNumber");
  }
}

function validateV2Metric(metric, artifactPath) {
  if (
    typeof metric.fixture !== "string" ||
    metric.fixture.length === 0 ||
    typeof metric.scenario !== "string" ||
    metric.scenario.length === 0 ||
    metric.unit !== "milliseconds"
  ) {
    throw new Error(`Invalid Workflow stress metric in ${artifactPath}`);
  }

  validateSamples(metric.samples, artifactPath, "turnNumber");

  for (const sample of metric.samples) {
    if (
      sample.kind !== undefined &&
      (typeof sample.kind !== "string" || sample.kind.length === 0)
    ) {
      throw new Error(`Invalid Workflow stress sample kind in ${artifactPath}`);
    }
    if (sample.phases !== undefined) {
      if (
        sample.phases === null ||
        typeof sample.phases !== "object" ||
        Array.isArray(sample.phases)
      ) {
        throw new Error(`Invalid Workflow stress sample phases in ${artifactPath}`);
      }
      for (const durationMs of Object.values(sample.phases)) {
        if (!isFiniteNonnegative(durationMs)) {
          throw new Error(`Invalid Workflow stress sample phase duration in ${artifactPath}`);
        }
      }
    }
  }
}

function validateSamples(samples, artifactPath, ordinalKey) {
  if (
    !Array.isArray(samples) ||
    samples.length === 0 ||
    samples.some(
      (sample) =>
        !isFiniteNonnegative(sample?.durationMs) || !Number.isInteger(sample?.[ordinalKey]),
    )
  ) {
    throw new Error(`Invalid Workflow stress samples in ${artifactPath}`);
  }
}

function isFiniteNonnegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function findJsonFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(root, entry.name);

      if (entry.isDirectory()) {
        return findJsonFiles(path);
      }

      return entry.isFile() && entry.name.endsWith(".json") ? [path] : [];
    }),
  );

  return paths.flat();
}

function findEvalRunDirectory(artifactsRoot, artifactPath) {
  const root = resolve(artifactsRoot);
  const segments = relative(root, artifactPath).split(sep);
  const evalsIndex = segments.indexOf("evals");

  if (evalsIndex === -1) {
    throw new Error(`Workflow stress metric is outside an eval run directory: ${artifactPath}`);
  }

  return resolve(root, ...segments.slice(0, evalsIndex));
}

function parseArguments(argv) {
  const options = {};

  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];

    if (
      !["--artifacts", "--fixture", "--host", "--json", "--markdown"].includes(name) ||
      value === undefined
    ) {
      throw new Error(
        "Usage: workflow-stress-report.mjs --artifacts <dir> [--fixture <name>] [--host <workflow|world>] [--json <path>] [--markdown <path>]",
      );
    }

    options[name.slice(2)] = value;
    index += 1;
  }

  if (options.artifacts === undefined) {
    throw new Error("--artifacts is required");
  }

  return options;
}

async function writeOutput(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const metrics = await collectWorkflowStressMetrics(options.artifacts, {
    ...(options.fixture !== undefined && { fixture: options.fixture }),
  });
  const host = options.host ?? (process.env.EVE_HOST || "workflow");
  const report = createWorkflowStressReport(metrics, {
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    host,
    model: process.env.EVE_E2E_MODEL,
    runId: process.env.GITHUB_RUN_ID,
    sha: process.env.GITHUB_SHA,
  });
  const markdown = renderWorkflowStressMarkdown(report);

  if (options.json !== undefined) {
    await writeOutput(options.json, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (options.markdown !== undefined) {
    await writeOutput(options.markdown, markdown);
  }

  process.stdout.write(markdown);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}

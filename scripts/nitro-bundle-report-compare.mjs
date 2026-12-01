import { comparePaths, compareRoutes } from "./lib/files.mjs";

const SIZE_BUDGET_THRESHOLD = 0.1;

const bytes = (key, label, options) => ({ key, kind: "bytes", label, ...options });
const count = (key, label, options) => ({ key, kind: "count", label, ...options });

/**
 * One row per tracked report metric. Labeled metrics appear in delta tables,
 * `summary` metrics also in the baseline-free summary, `takeaway` names the
 * metric in key takeaways, `budget` makes it a size-budget check, and `tracked`
 * metrics are compared only when both reports record them.
 */
export const RUNTIME_DIMENSION = {
  area: "Runtime",
  metrics: [
    count("uniqueFunctionCount", "Unique function payloads", { summary: true }),
    bytes("uniqueFunctionBytes", "Total function bytes", {
      budget: "function payloads",
      summary: true,
      takeaway: "function payloads",
    }),
    count("publicRouteCount", "Public routes", { takeaway: "public routes" }),
    count("functionAliasCount"),
    count("internalRouteCount"),
    bytes("staticAssetBytes"),
    count("staticAssetCount"),
  ],
};

export const PACKAGE_DIMENSION = {
  area: "Package",
  dependencyLists: [
    { heading: "Runtime dependencies", key: "runtimeDependencies", noun: "runtime dep" },
    { heading: "Peer dependencies", key: "peerDependencies", noun: "peer dep" },
  ],
  metrics: [
    bytes("packedSizeBytes", "Packed tarball", { summary: true, takeaway: "tarball" }),
    bytes("unpackedSizeBytes", "Unpacked publish size", { summary: true }),
    bytes("installedSizeBytes", "Installed footprint", {
      budget: "install footprint",
      summary: true,
      takeaway: "install footprint",
    }),
    count("publishedFileCount", "Published files"),
    count("installedFileCount", "Installed files"),
    count("installedPackageInstanceCount", "Installed package instances", { tracked: true }),
    count("installedDistinctPackageNameCount", "Distinct installed package names", {
      tracked: true,
    }),
    count("installedDependencyEdgeCount", "Installed dependency edges", { tracked: true }),
    count("installedOptionalPeerEdgeCount", "Installed optional peer edges", { tracked: true }),
    bytes("installedDependencyBytes"),
    bytes("installedPackageBytes"),
  ],
  reportKey: "publishedPackage",
};

export const INIT_DIMENSION = {
  area: "Init",
  budgetRequiresBaseline: true,
  dependencyLists: [
    { heading: "dependencies", key: "dependencies" },
    { heading: "devDependencies", key: "devDependencies" },
  ],
  metrics: [
    bytes("installedSizeBytes", "Installed footprint", { budget: "`eve init` install footprint" }),
    count("installedPackageCount", "Installed packages"),
    count("dependencyCount", "dependencies"),
    count("devDependencyCount", "devDependencies"),
    bytes("dependencyPackageBytes", "Dependency package bytes"),
    bytes("devDependencyPackageBytes", "devDependency package bytes"),
    count("installedFileCount"),
    bytes("transitivePackageBytes"),
    count("unclassifiedInstalledPackageCount"),
  ],
  reportKey: "initInstall",
};

function sortKeys(object) {
  return Object.fromEntries(
    Object.entries(object).sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function compareNumbers(currentValue, baselineValue) {
  const current = isFiniteNumber(currentValue) ? currentValue : 0;
  const baseline = isFiniteNumber(baselineValue) ? baselineValue : 0;

  return { baseline, current, delta: current - baseline };
}

function compareMetrics(metrics, current, baseline) {
  const comparison = {};

  for (const metric of metrics) {
    const currentValue = current?.[metric.key];
    const baselineValue = baseline?.[metric.key];

    if (!metric.tracked || (isFiniteNumber(currentValue) && isFiniteNumber(baselineValue))) {
      comparison[metric.key] = compareNumbers(currentValue, baselineValue);
    }
  }

  return comparison;
}

function readDependencyEntries(dependencies) {
  if (!Array.isArray(dependencies)) {
    return [];
  }

  return dependencies
    .filter((dependency) => typeof dependency?.name === "string")
    .map((dependency) => {
      const range =
        typeof dependency.range === "string" && dependency.range.length > 0
          ? `@${dependency.range}`
          : "";
      const optional = dependency.optional === true ? " (optional)" : "";

      return { key: `${dependency.name}${range}${optional}`, name: dependency.name };
    })
    .sort((left, right) => comparePaths(left.key, right.key));
}

function compareDependencyLists(dependencyLists, current, baseline) {
  const comparison = {};

  for (const { key } of dependencyLists) {
    const currentEntries = readDependencyEntries(current?.[key]);
    const baselineEntries = readDependencyEntries(baseline?.[key]);
    const currentByName = new Map(currentEntries.map((entry) => [entry.name, entry]));
    const baselineByName = new Map(baselineEntries.map((entry) => [entry.name, entry]));

    comparison[`${key}Added`] = currentEntries
      .filter((entry) => !baselineByName.has(entry.name))
      .map((entry) => entry.key)
      .sort(comparePaths);
    comparison[`${key}Changed`] = currentEntries
      .filter((entry) => baselineByName.has(entry.name))
      .filter((entry) => baselineByName.get(entry.name).key !== entry.key)
      .map((entry) => ({
        baseline: baselineByName.get(entry.name).key,
        current: entry.key,
        name: entry.name,
      }))
      .sort((left, right) => comparePaths(left.name, right.name));
    comparison[`${key}Removed`] = baselineEntries
      .filter((entry) => !currentByName.has(entry.name))
      .map((entry) => entry.key)
      .sort(comparePaths);
  }

  return comparison;
}

function presenceStatus(current, baseline, bothPresentStatus) {
  return baseline === null ? "added" : current === null ? "removed" : bothPresentStatus;
}

function compareDimension(dimension, report, baselineReport) {
  const current = report?.[dimension.reportKey] ?? null;
  const baseline = baselineReport?.[dimension.reportKey] ?? null;

  if (current === null && baseline === null) {
    return null;
  }

  return sortKeys({
    ...compareMetrics(dimension.metrics, current, baseline),
    ...compareDependencyLists(dimension.dependencyLists, current, baseline),
    status: presenceStatus(current, baseline, "present"),
  });
}

function readSortedRoutes(routes) {
  return Array.isArray(routes)
    ? routes.filter((route) => typeof route === "string").sort(compareRoutes)
    : [];
}

function diffRoutes(current, baseline, key) {
  const currentRoutes = readSortedRoutes(current?.[key]);
  const baselineRoutes = readSortedRoutes(baseline?.[key]);

  return {
    added: currentRoutes.filter((route) => !baselineRoutes.includes(route)).sort(comparePaths),
    removed: baselineRoutes.filter((route) => !currentRoutes.includes(route)).sort(comparePaths),
  };
}

const FUNCTION_METRICS = [
  bytes("totalBytes"),
  bytes("functionFilesBytes"),
  bytes("tracedDependencyBytes"),
  count("fileCount"),
];

function compareFunction(relativePath, current, baseline) {
  const publicRoutes = diffRoutes(current, baseline, "publicRoutes");
  const internalRoutes = diffRoutes(current, baseline, "internalRoutes");
  const metrics = compareMetrics(FUNCTION_METRICS, current, baseline);
  const changed =
    current === null ||
    baseline === null ||
    FUNCTION_METRICS.some((metric) => metrics[metric.key].delta !== 0) ||
    [publicRoutes, internalRoutes].some((diff) => diff.added.length + diff.removed.length > 0);

  return sortKeys({
    ...metrics,
    changed,
    internalRoutesAdded: internalRoutes.added,
    internalRoutesRemoved: internalRoutes.removed,
    publicRoutesAdded: publicRoutes.added,
    publicRoutesRemoved: publicRoutes.removed,
    relativePath,
    status: changed ? presenceStatus(current, baseline, "changed") : "unchanged",
  });
}

function compareFunctions(currentFunctions, baselineFunctions) {
  /** @type {Map<string, { baseline: object | null; current: object | null }>} */
  const functionsByPath = new Map();

  for (const [side, functions] of [
    ["baseline", baselineFunctions],
    ["current", currentFunctions],
  ]) {
    for (const functionEntry of Array.isArray(functions) ? functions : []) {
      if (typeof functionEntry?.relativePath === "string") {
        const entry = functionsByPath.get(functionEntry.relativePath) ?? {
          baseline: null,
          current: null,
        };
        entry[side] = functionEntry;
        functionsByPath.set(functionEntry.relativePath, entry);
      }
    }
  }

  return [...functionsByPath]
    .map(([relativePath, { baseline, current }]) =>
      compareFunction(relativePath, current, baseline),
    )
    .sort(
      (left, right) =>
        Number(right.changed) - Number(left.changed) ||
        Math.abs(right.totalBytes.delta) - Math.abs(left.totalBytes.delta) ||
        comparePaths(left.relativePath, right.relativePath),
    );
}

function createSizeBudgetCheck(dimension, metric, comparison) {
  const { baseline, current, delta } = comparison[metric.key];
  const increaseRatio =
    delta <= 0 ? 0 : baseline <= 0 ? Number.POSITIVE_INFINITY : delta / baseline;

  return {
    area: dimension.area,
    metric: metric.label,
    summary: metric.budget,
    baseline,
    current,
    delta,
    failed: increaseRatio > SIZE_BUDGET_THRESHOLD,
    increaseRatio,
    kind: "size",
    thresholdRatio: SIZE_BUDGET_THRESHOLD,
  };
}

function createSizeBudget(dimensionComparisons, packageComparison) {
  const checks = dimensionComparisons.flatMap(([dimension, comparison]) =>
    comparison === null || (dimension.budgetRequiresBaseline && comparison.status !== "present")
      ? []
      : dimension.metrics
          .filter((metric) => metric.budget)
          .map((metric) => createSizeBudgetCheck(dimension, metric, comparison)),
  );

  for (const dependency of packageComparison?.runtimeDependenciesAdded ?? []) {
    checks.push({
      area: "Package",
      dependency,
      failed: true,
      kind: "runtime-dependency",
      metric: "Runtime dependency added",
      summary: `runtime dependency ${dependency} added`,
    });
  }

  return {
    checks,
    failed: checks.some((check) => check.failed),
    thresholdRatio: SIZE_BUDGET_THRESHOLD,
  };
}

/**
 * Compares one Nitro bundle report to a baseline snapshot and returns the
 * byte/count deltas needed for regression tracking.
 */
export function createNitroBundleReportComparison(report, baselineReport, options = {}) {
  const app = sortKeys({
    ...compareMetrics(RUNTIME_DIMENSION.metrics, report, baselineReport),
    functions: compareFunctions(report?.functions, baselineReport?.functions),
  });
  const packageComparison = compareDimension(PACKAGE_DIMENSION, report, baselineReport);
  const initInstall = compareDimension(INIT_DIMENSION, report, baselineReport);

  return {
    app,
    baselineGeneratedAt:
      typeof baselineReport?.generatedAt === "string" ? baselineReport.generatedAt : null,
    baselineLabel: typeof options.baselineLabel === "string" ? options.baselineLabel : "baseline",
    initInstall,
    package: packageComparison,
    sizeBudget: createSizeBudget(
      [
        [PACKAGE_DIMENSION, packageComparison],
        [RUNTIME_DIMENSION, app],
        [INIT_DIMENSION, initInstall],
      ],
      packageComparison,
    ),
  };
}

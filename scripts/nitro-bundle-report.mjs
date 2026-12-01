import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

import {
  createNitroBundleReportComparison,
  INIT_DIMENSION,
  PACKAGE_DIMENSION,
  RUNTIME_DIMENSION,
} from "./nitro-bundle-report-compare.mjs";
import { collectInitInstallReportFromTarball } from "./init-install-report.mjs";
import { isMainModule, parseArguments } from "./lib/cli.mjs";
import {
  comparePaths,
  compareRoutes,
  normalizePath,
  pathExists,
  readJson,
  readJsonIfExists,
  walkRegularFiles,
  writeOutputFile,
} from "./lib/files.mjs";
import {
  escapeHtml,
  formatBytes,
  formatPercent,
  formatRatioPercent,
  formatSignedCount,
  formatSizeDelta,
  pluralize,
  renderDetails,
  renderMarkdownTable,
} from "./lib/format.mjs";
import { collectPublishedPackageReportFromPack, runPack } from "./package-publish-report.mjs";

const SEVERITY_LEVELS = [
  { bytes: 5_000_000, icon: "🔴", rank: 3, share: 0.4 },
  { bytes: 1_000_000, icon: "🟠", rank: 2, share: 0.15 },
  { bytes: 250_000, icon: "🟡", rank: 1, share: 0.05 },
];
const SMALL_SEVERITY = { bytes: 0, icon: "⚪", rank: 0, share: 0 };
const SEVERITY_LEGEND = "🔴 dominant/large, 🟠 notable, 🟡 watch, ⚪ small";
const CHART_MAX_ENTRIES = 6;
const INSTALLED_PACKAGE_CHART_MIN_BYTES = 5_000_000;
const HEAVY_DEPENDENCY_COUNT = 5;
const TOP_FUNCTION_ENTRY_COUNT = 5;

const METRIC_KINDS = {
  bytes: { format: formatBytes, formatDelta: formatSizeDelta, isNotable: isNotableByteDelta },
  count: {
    format: String,
    formatDelta: formatSignedCount,
    isNotable: (metric) => metric.delta !== 0,
  },
};
const DEPENDENCY_CHANGES = [
  ["Added", "added"],
  ["Removed", "removed"],
  ["Changed", "changed"],
];
const ROUTE_DELTAS = [
  ["public", "+", "publicRoutesAdded"],
  ["public", "-", "publicRoutesRemoved"],
  ["internal", "+", "internalRoutesAdded"],
  ["internal", "-", "internalRoutesRemoved"],
];

function formatDate(value) {
  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function formatCodeLines(values) {
  if (values.length === 0) {
    return "none";
  }

  return values.map((value) => `<code>${escapeHtml(value)}</code>`).join("<br>");
}

function displayPath(path) {
  return normalizePath(relative(process.cwd(), path));
}

function shareOf(bytes, totalBytes) {
  return totalBytes > 0 ? bytes / totalBytes : 0;
}

function getEntrySeverity(bytes, totalBytes) {
  const share = shareOf(bytes, totalBytes);

  return (
    SEVERITY_LEVELS.find((level) => bytes >= level.bytes || share >= level.share) ?? SMALL_SEVERITY
  );
}

function isNotableByteDelta(metric) {
  if (metric.delta === 0) {
    return false;
  }

  return (
    getEntrySeverity(Math.abs(metric.delta), Math.max(metric.baseline, metric.current)).rank >= 1
  );
}

function formatTransition(definition, metric) {
  const kind = METRIC_KINDS[definition.kind];

  return `${kind.format(metric.baseline)} -> ${kind.format(metric.current)} (${kind.formatDelta(metric.delta)})`;
}

function selectPrimarySignal(functionEntry) {
  const [tracedPackage] = functionEntry.topTracedPackages;
  const [bundledFile] = functionEntry.topBundledFiles;
  const candidates = [
    tracedPackage && {
      bytes: tracedPackage.bytes,
      kind: "Traced package",
      label: tracedPackage.name,
      totalBytes: functionEntry.tracedDependencyBytes,
    },
    bundledFile && {
      bytes: bundledFile.bytes,
      kind: "Bundled file",
      label: bundledFile.path,
      totalBytes: functionEntry.functionFilesBytes,
    },
  ]
    .filter(Boolean)
    .map((candidate) => ({
      ...candidate,
      severity: getEntrySeverity(candidate.bytes, candidate.totalBytes),
    }));

  candidates.sort(
    (left, right) =>
      right.severity.rank - left.severity.rank ||
      shareOf(right.bytes, right.totalBytes) - shareOf(left.bytes, left.totalBytes) ||
      right.bytes - left.bytes ||
      comparePaths(left.label, right.label),
  );

  return candidates[0] ?? null;
}

function deriveFunctionRoute(relativeFunctionPath) {
  const withoutSuffix = normalizePath(relativeFunctionPath).replace(/\.func$/, "");

  if (withoutSuffix === "index") {
    return "/";
  }

  return `/${withoutSuffix.replace(/\/index$/, "")}`;
}

function readNodeModulesPackageName(relativePath) {
  const pathSegments = normalizePath(relativePath).split("/");
  const nodeModulesIndex = pathSegments.indexOf("node_modules");
  const packageStart = nodeModulesIndex < 0 ? undefined : pathSegments[nodeModulesIndex + 1];

  if (!packageStart) {
    return null;
  }

  if (packageStart.startsWith("@")) {
    const scopedName = pathSegments[nodeModulesIndex + 2];

    return scopedName ? `${packageStart}/${scopedName}` : null;
  }

  return packageStart;
}

async function discoverFunctionEntries(functionsRoot) {
  /** @type {{ isInternalRoute: boolean; realDirectoryPath: string; relativeEntryPath: string; route: string }[]} */
  const entries = [];

  async function visit(currentPath) {
    const directoryEntries = await readdir(currentPath, { withFileTypes: true });
    directoryEntries.sort((left, right) => comparePaths(left.name, right.name));

    for (const entry of directoryEntries) {
      const entryPath = join(currentPath, entry.name);

      if (entry.name.endsWith(".func")) {
        const relativeEntryPath = normalizePath(relative(functionsRoot, entryPath));
        const route = deriveFunctionRoute(relativeEntryPath);

        entries.push({
          isInternalRoute: route.startsWith("/__"),
          realDirectoryPath: await realpath(entryPath),
          relativeEntryPath,
          route,
        });
      } else if (entry.isDirectory()) {
        await visit(entryPath);
      }
    }
  }

  await visit(functionsRoot);
  entries.sort((left, right) => compareRoutes(left.route, right.route));

  return entries;
}

function largestEntries(entries, count, labelKey) {
  return entries
    .sort((left, right) => right.bytes - left.bytes || comparePaths(left.label, right.label))
    .slice(0, count)
    .map(({ bytes, label }) => ({ bytes, [labelKey]: label }));
}

function sumBytes(entries) {
  return entries.reduce((total, entry) => total + entry.bytes, 0);
}

async function collectFunction(outputDirectory, realDirectoryPath, aliases) {
  const [vcConfig, files] = await Promise.all([
    readJson(join(realDirectoryPath, ".vc-config.json")),
    walkRegularFiles(realDirectoryPath),
  ]);
  const isTraced = (file) => file.relativePath.startsWith("node_modules/");
  /** @type {Map<string, number>} */
  const packageSizes = new Map();

  for (const file of files) {
    const packageName = readNodeModulesPackageName(file.relativePath);

    if (packageName) {
      packageSizes.set(packageName, (packageSizes.get(packageName) ?? 0) + file.bytes);
    }
  }

  const totalBytes = sumBytes(files);
  const tracedDependencyBytes = sumBytes(files.filter(isTraced));
  const routes = (internal) =>
    aliases
      .filter((alias) => alias.isInternalRoute === internal)
      .map((alias) => alias.route)
      .sort(compareRoutes);

  return {
    aliases: aliases
      .map((alias) => ({ path: alias.relativeEntryPath, route: alias.route }))
      .sort((left, right) => compareRoutes(left.route, right.route)),
    fileCount: files.length,
    functionFilesBytes: totalBytes - tracedDependencyBytes,
    handler: vcConfig.handler ?? null,
    internalRoutes: routes(true),
    publicRoutes: routes(false),
    relativePath: normalizePath(relative(outputDirectory, realDirectoryPath)),
    runtime: vcConfig.runtime ?? null,
    topBundledFiles: largestEntries(
      files
        .filter((file) => !isTraced(file))
        .map((file) => ({ bytes: file.bytes, label: file.relativePath })),
      TOP_FUNCTION_ENTRY_COUNT,
      "path",
    ),
    topTracedPackages: largestEntries(
      [...packageSizes].map(([label, bytes]) => ({ bytes, label })),
      TOP_FUNCTION_ENTRY_COUNT,
      "name",
    ),
    totalBytes,
    tracedDependencyBytes,
    vcConfig,
  };
}

function readNitroMetadata(metadata) {
  if (metadata === null) {
    return null;
  }

  const stringOrNull = (value) => (typeof value === "string" ? value : null);

  return {
    date: stringOrNull(metadata.date),
    frameworkName: stringOrNull(metadata.framework?.name),
    frameworkVersion: stringOrNull(metadata.framework?.version),
    preset:
      stringOrNull(metadata.preset) ??
      (typeof metadata.config?.vercel === "object" ? "vercel" : null),
    serverEntry: stringOrNull(metadata.serverEntry),
  };
}

async function collectPackageReports(options) {
  if (!options.packageRoot) {
    return { initInstall: null, publishedPackage: null };
  }

  const packageRoot = resolve(options.packageRoot);
  const packDirectory = await mkdtemp(join(tmpdir(), "eve-package-pack-"));
  const installDirectory = await mkdtemp(join(tmpdir(), "eve-package-install-"));

  try {
    const packResult = await runPack(packageRoot, packDirectory);

    if (typeof packResult.filename !== "string" || !packResult.filename) {
      throw new Error(`npm pack did not report a tarball filename for "${packageRoot}".`);
    }

    const tarballPath = join(packDirectory, packResult.filename);
    const publishedPackage = await collectPublishedPackageReportFromPack({
      installDirectory,
      packageLabel: options.packageLabel,
      packageRoot,
      packResult,
      tarballPath,
    });
    const initInstall = await collectInitInstallReportFromTarball({
      packageLabel: options.packageLabel,
      packageRoot,
      tarballPath,
    });

    return { initInstall, publishedPackage };
  } finally {
    await Promise.all(
      [packDirectory, installDirectory].map((directory) =>
        rm(directory, { force: true, recursive: true }),
      ),
    );
  }
}

/**
 * Collects a bundle report from one Nitro Vercel build output tree.
 */
export async function collectNitroBundleReport(options) {
  const appRoot = resolve(options.appRoot);
  const requestedOutputDirectory = resolve(
    options.outputDirectory ?? join(appRoot, ".vercel", "output"),
  );
  const outputDirectory = await realpath(requestedOutputDirectory).catch(
    () => requestedOutputDirectory,
  );
  const functionsRoot = join(outputDirectory, "functions");
  const staticRoot = join(outputDirectory, "static");

  if (!(await pathExists(functionsRoot))) {
    throw new Error(
      `Missing functions output at "${functionsRoot}". Build the app in Vercel mode first.`,
    );
  }

  const [config, functionEntries, packageReports, nitroMetadata, staticFiles] = await Promise.all([
    readJsonIfExists(join(outputDirectory, "config.json")),
    discoverFunctionEntries(functionsRoot),
    collectPackageReports(options),
    readJsonIfExists(join(outputDirectory, "nitro.json")),
    pathExists(staticRoot).then((exists) => (exists ? walkRegularFiles(staticRoot) : [])),
  ]);
  const aliasesByRealPath = Map.groupBy(functionEntries, (entry) => entry.realDirectoryPath);
  const functions = await Promise.all(
    [...aliasesByRealPath].map(([realDirectoryPath, aliases]) =>
      collectFunction(outputDirectory, realDirectoryPath, aliases),
    ),
  );

  functions.sort(
    (left, right) =>
      right.totalBytes - left.totalBytes || comparePaths(left.relativePath, right.relativePath),
  );

  const countRoutes = (key) =>
    functions.reduce((total, functionEntry) => total + functionEntry[key].length, 0);

  return {
    appLabel: options.appLabel ?? basename(appRoot),
    appRoot,
    configRouteCount: Array.isArray(config?.routes) ? config.routes.length : 0,
    functionAliasCount: functionEntries.length,
    functions,
    generatedAt: new Date().toISOString(),
    initInstall: packageReports.initInstall,
    internalRouteCount: countRoutes("internalRoutes"),
    nitroMetadata: readNitroMetadata(nitroMetadata),
    outputDirectory: requestedOutputDirectory,
    publishedPackage: packageReports.publishedPackage,
    publicRouteCount: countRoutes("publicRoutes"),
    staticAssetBytes: sumBytes(staticFiles),
    staticAssetCount: staticFiles.length,
    uniqueFunctionBytes: functions.reduce((total, entry) => total + entry.totalBytes, 0),
    uniqueFunctionCount: functions.length,
  };
}

/**
 * Compares one Nitro bundle report against a baseline snapshot.
 */
export const compareNitroBundleReports = createNitroBundleReportComparison;

function buildTopEntryChart({
  items,
  labelKey,
  minBytes = Number.POSITIVE_INFINITY,
  otherLabel,
  totalBytes,
}) {
  const entries = items
    .filter((item) => item.bytes > 0)
    .map((item) => ({ bytes: item.bytes, label: item[labelKey] }));

  if (entries.length === 0 || totalBytes <= 0) {
    return [];
  }

  let retainedCount = CHART_MAX_ENTRIES;

  while (retainedCount < entries.length && entries[retainedCount].bytes > minBytes) {
    retainedCount += 1;
  }

  const retainedEntries = entries.slice(0, retainedCount);
  const otherBytes = totalBytes - sumBytes(retainedEntries);

  return otherBytes > 0
    ? [...retainedEntries, { bytes: otherBytes, label: otherLabel }]
    : retainedEntries;
}

function limitChartEntries(entries, maxEntries) {
  if (entries.length <= maxEntries) {
    return entries;
  }

  return [
    ...entries.slice(0, maxEntries - 1),
    { bytes: sumBytes(entries.slice(maxEntries - 1)), label: "Other" },
  ];
}

function createAsciiBar(bytes, maxBytes, width) {
  if (maxBytes <= 0 || bytes <= 0) {
    return ".".repeat(width);
  }

  const filledWidth = Math.max(1, Math.round((bytes / maxBytes) * width));

  return `${"#".repeat(filledWidth)}${".".repeat(Math.max(0, width - filledWidth))}`;
}

function renderAsciiBarChart(title, entries, totalBytes) {
  if (entries.length === 0) {
    return [];
  }

  const labels = entries.map(({ label }) =>
    label.length <= 48 ? label : `${label.slice(0, 45)}...`,
  );
  const labelWidth = Math.max(title.length, ...labels.map((label) => label.length));
  const maxBytes = Math.max(0, ...entries.map((entry) => entry.bytes));
  const rows = entries.map(
    (entry, index) =>
      `${getEntrySeverity(entry.bytes, totalBytes).icon} ${labels[index].padEnd(labelWidth)} [${createAsciiBar(entry.bytes, maxBytes, 24)}] ${formatBytes(entry.bytes)} ${formatPercent(entry.bytes, totalBytes)}`,
  );

  return ["```text", title, ...rows, "```", ""];
}

function renderTopEntryChart(chart) {
  return renderAsciiBarChart(chart.title, buildTopEntryChart(chart), chart.totalBytes);
}

function renderCollapsed(summary, lines) {
  return lines.length === 0 ? [] : renderDetails(summary, lines);
}

function renderInstalledPackageChart({ installedSizeBytes, topInstalledPackages }) {
  return renderCollapsed(
    "Installed footprint breakdown",
    renderTopEntryChart({
      items: topInstalledPackages,
      labelKey: "name",
      minBytes: INSTALLED_PACKAGE_CHART_MIN_BYTES,
      otherLabel: "Other installed packages",
      title: "Installed package size",
      totalBytes: installedSizeBytes,
    }),
  );
}

function renderDetailsTable(title, headers, rows) {
  return renderDetails(`${title} (${rows.length})`, [
    ...(rows.length === 0 ? ["None."] : renderMarkdownTable(headers, rows)),
    "",
  ]);
}

function renderHeavyDependencyList(packages, totalBytes) {
  if (packages.length === 0 || totalBytes <= 0) {
    return [];
  }

  return [
    "**Heavy installed dependencies**",
    "",
    ...packages
      .slice(0, HEAVY_DEPENDENCY_COUNT)
      .map(
        (pkg) =>
          `- \`${pkg.name}\`: ${formatBytes(pkg.bytes)} (${formatPercent(pkg.bytes, totalBytes)})`,
      ),
    "",
  ];
}

function summarizeReportTakeaways(report) {
  const lines = [];
  const publishedPackage = report.publishedPackage;

  if (publishedPackage) {
    const topDependencies = publishedPackage.topInstalledPackages
      .slice(0, 2)
      .map(
        (pkg) =>
          `\`${pkg.name}\` ${formatBytes(pkg.bytes)} (${formatPercent(pkg.bytes, publishedPackage.installedSizeBytes)})`,
      );
    const topDependencySummary =
      topDependencies.length > 0 ? `; top deps ${topDependencies.join(", ")}` : "";

    lines.push(
      `- Package: tarball ${formatBytes(publishedPackage.packedSizeBytes)}, install footprint ${formatBytes(publishedPackage.installedSizeBytes)} (${formatBytes(publishedPackage.installedDependencyBytes)} deps)${topDependencySummary}.`,
    );
  }

  if (report.functions.length > 0) {
    const [largestFunction] = report.functions;

    lines.push(
      `- Runtime: ${pluralize(report.uniqueFunctionCount, "payload")} totaling ${formatBytes(report.uniqueFunctionBytes)}; largest \`${largestFunction.relativePath}\` is ${formatBytes(largestFunction.totalBytes)}.`,
    );
  }

  return lines;
}

function hasFunctionRouteDelta(functionComparison) {
  return ROUTE_DELTAS.some(([, , key]) => functionComparison[key].length > 0);
}

function isNotableFunctionDelta(functionComparison) {
  return (
    functionComparison.status !== "changed" ||
    hasFunctionRouteDelta(functionComparison) ||
    isNotableByteDelta(functionComparison.totalBytes)
  );
}

function summarizeMetricTakeaways(dimension, comparison) {
  return dimension.metrics
    .filter(
      (metric) => metric.takeaway && METRIC_KINDS[metric.kind].isNotable(comparison[metric.key]),
    )
    .map((metric) => `${metric.takeaway} ${formatTransition(metric, comparison[metric.key])}`);
}

function summarizeDependencyChanges(dimension, comparison) {
  return dimension.dependencyLists.flatMap((list) =>
    DEPENDENCY_CHANGES.filter(([suffix]) => comparison[`${list.key}${suffix}`].length > 0).map(
      ([suffix, verb]) =>
        `${pluralize(comparison[`${list.key}${suffix}`].length, list.noun)} ${verb}`,
    ),
  );
}

function summarizeBundleWarningCheck(check) {
  if (check.kind === "runtime-dependency") {
    return check.summary;
  }

  return `${check.summary} grew ${formatRatioPercent(check.increaseRatio)}`;
}

function summarizeComparisonTakeaways(comparison) {
  const packageComparison = comparison.package;
  const notableChangedFunctionCount = comparison.app.functions.filter(
    (functionEntry) => functionEntry.changed && isNotableFunctionDelta(functionEntry),
  ).length;
  const sections = [
    [
      "Bundle warning",
      (comparison.sizeBudget?.checks ?? [])
        .filter((check) => check.failed)
        .map(summarizeBundleWarningCheck),
    ],
    [
      "Package delta",
      packageComparison === null
        ? []
        : [
            ...(packageComparison.status === "present"
              ? []
              : [`package ${packageComparison.status}`]),
            ...summarizeMetricTakeaways(PACKAGE_DIMENSION, packageComparison),
          ],
    ],
    [
      "Runtime delta",
      [
        ...summarizeMetricTakeaways(RUNTIME_DIMENSION, comparison.app),
        ...(notableChangedFunctionCount > 0
          ? [pluralize(notableChangedFunctionCount, "changed payload")]
          : []),
      ],
    ],
    [
      "Dependency delta",
      packageComparison === null
        ? []
        : summarizeDependencyChanges(PACKAGE_DIMENSION, packageComparison),
    ],
  ];
  const lines = sections
    .filter(([, parts]) => parts.length > 0)
    .map(([title, parts]) => `- ${title}: ${parts.join("; ")}.`);

  return lines.length > 0 ? lines : [`- No notable deltas vs \`${comparison.baselineLabel}\`.`];
}

function formatMetricValue(metric, value) {
  return METRIC_KINDS[metric.kind].format(value);
}

function renderSummaryTable(report) {
  const rows = [
    ...(report.publishedPackage ? [[PACKAGE_DIMENSION, report.publishedPackage]] : []),
    [RUNTIME_DIMENSION, report],
  ].flatMap(([dimension, values]) =>
    dimension.metrics
      .filter((metric) => metric.summary)
      .map((metric) => [
        dimension.area,
        metric.label,
        formatMetricValue(metric, values[metric.key]),
      ]),
  );

  return [...renderMarkdownTable(["Area", "Metric", "Value"], rows), ""];
}

function renderDeltaRows(dimension, comparison, cells) {
  return dimension.metrics
    .filter((metric) => metric.label && comparison[metric.key] !== undefined)
    .map((metric) => cells(metric, comparison[metric.key], METRIC_KINDS[metric.kind]));
}

function formatDependencyChange(change) {
  return typeof change === "string"
    ? `\`${change}\``
    : `\`${change.baseline}\` -> \`${change.current}\``;
}

function renderDependencyChanges(dimension, comparison, summary) {
  const sections = dimension.dependencyLists.flatMap((list) => {
    const items = DEPENDENCY_CHANGES.map(([suffix]) => [suffix, comparison[`${list.key}${suffix}`]])
      .filter(([, changes]) => changes.length > 0)
      .map(([suffix, changes]) => `- ${suffix}: ${changes.map(formatDependencyChange).join(", ")}`);

    return items.length === 0 ? [] : [`**${list.heading}**`, "", ...items, ""];
  });

  return sections.length === 0 ? [] : renderDetails(summary, sections);
}

function summarizeFunctionRouteDelta(functionComparison) {
  const parts = ROUTE_DELTAS.filter(([, , key]) => functionComparison[key].length > 0).map(
    ([scope, prefix, key]) =>
      `${scope} ${functionComparison[key].map((route) => `${prefix}<code>${escapeHtml(route)}</code>`).join(", ")}`,
  );

  return parts.length === 0 ? "none" : parts.join("<br>");
}

function renderFunctionDeltaSection(comparison) {
  const changedFunctions = comparison.app.functions.filter(
    (functionEntry) => functionEntry.changed,
  );

  if (changedFunctions.length === 0) {
    return [];
  }

  const rows = changedFunctions.map((functionComparison) => [
    `\`${functionComparison.relativePath}\``,
    functionComparison.status,
    formatBytes(functionComparison.totalBytes.baseline),
    formatBytes(functionComparison.totalBytes.current),
    formatSizeDelta(functionComparison.totalBytes.delta),
    summarizeFunctionRouteDelta(functionComparison),
  ]);

  return renderDetails(
    `Changed function payloads vs <code>${escapeHtml(comparison.baselineLabel)}</code> (${changedFunctions.length})`,
    [
      ...renderMarkdownTable(
        ["Function", "Status", "Baseline", "Current", "Delta", "Route changes"],
        rows,
      ),
      "",
    ],
  );
}

function renderSizeBudgetSection(report) {
  const sizeBudget = report.comparison?.sizeBudget;

  if (!sizeBudget?.failed) {
    return [];
  }

  const acknowledged = report.sizeBudgetAcknowledged === true;
  const rows = sizeBudget.checks
    .filter((check) => check.failed)
    .map((check) => [
      check.area,
      check.metric,
      check.kind === "runtime-dependency"
        ? `New runtime dependency \`${check.dependency}\` was added. Runtime dependencies increase install footprint; prefer a vendored devDependency when possible.`
        : `${formatBytes(check.baseline)} -> ${formatBytes(check.current)}; ${formatSizeDelta(check.delta)} (${formatRatioPercent(check.increaseRatio)}) over limit ${formatRatioPercent(check.thresholdRatio)}`,
    ]);

  return [
    `### ${acknowledged ? "⚠️ Bundle Warning Acknowledged" : "❌ Bundle Warning: Action Will Fail"}`,
    "",
    acknowledged
      ? "The bundle warning policy was exceeded, but the `acknowledge-bundle-warning` label is present so the check is allowed to pass."
      : "This action will fail because the bundle warning policy was exceeded. Add the `acknowledge-bundle-warning` label to acknowledge the regression and allow the check to pass without regenerating this report.",
    "",
    ...renderMarkdownTable(["Area", "Warning", "Details"], rows),
    "",
  ];
}

function renderComparisonSection(comparison) {
  const areaCells = (dimension) => (metric, value, kind) => [
    dimension.area,
    metric.label,
    kind.format(value.baseline),
    kind.format(value.current),
    kind.formatDelta(value.delta),
  ];
  const rows = [
    ...(comparison.package === null
      ? []
      : renderDeltaRows(PACKAGE_DIMENSION, comparison.package, areaCells(PACKAGE_DIMENSION))),
    ...renderDeltaRows(RUNTIME_DIMENSION, comparison.app, areaCells(RUNTIME_DIMENSION)),
  ];

  return [
    `### Delta vs \`${comparison.baselineLabel}\``,
    "",
    ...renderMarkdownTable(["Area", "Metric", "Baseline", "Current", "Delta"], rows),
    "",
    ...(comparison.package === null
      ? []
      : renderDependencyChanges(
          PACKAGE_DIMENSION,
          comparison.package,
          `Dependency manifest changes vs <code>${escapeHtml(comparison.baselineLabel)}</code>`,
        )),
    ...renderFunctionDeltaSection(comparison),
  ];
}

function renderInitInstallSummarySection(report) {
  const comparison = report.comparison?.initInstall;

  if (comparison) {
    const status = comparison.status;
    const rows = renderDeltaRows(INIT_DIMENSION, comparison, (metric, value, kind) => [
      metric.label,
      status === "added" ? "not tracked" : kind.format(value.baseline),
      status === "removed" ? "not tracked" : kind.format(value.current),
      status === "present"
        ? kind.formatDelta(value.delta)
        : status === "added"
          ? "new metric"
          : "removed metric",
    ]);

    return [
      "### `eve init` install",
      "",
      ...(status === "present"
        ? []
        : [
            "_This metric is shown for visibility only until both the baseline and current report include it._",
            "",
          ]),
      ...renderMarkdownTable(["Metric", "Baseline", "Current", "Delta"], rows),
      "",
      ...renderDependencyChanges(
        INIT_DIMENSION,
        comparison,
        `<code>eve init</code> dependency changes vs <code>${escapeHtml(report.comparison.baselineLabel)}</code>`,
      ),
    ];
  }

  if (!report.initInstall) {
    return [];
  }

  const rows = INIT_DIMENSION.metrics
    .filter((metric) => metric.label)
    .map((metric) => [metric.label, formatMetricValue(metric, report.initInstall[metric.key])]);

  return ["### `eve init` install", "", ...renderMarkdownTable(["Metric", "Value"], rows), ""];
}

function renderMetadataSection(report) {
  const metadata = report.nitroMetadata;

  return renderDetails("Build Metadata", [
    `- Preset: \`${metadata?.preset ?? "unknown"}\``,
    `- Nitro: \`${metadata?.frameworkName ?? "nitro"}@${metadata?.frameworkVersion ?? "unknown"}\``,
    `- Output directory: \`${displayPath(report.outputDirectory)}\``,
    `- Build metadata timestamp: ${formatDate(metadata?.date ?? report.generatedAt)}`,
    `- Route aliases: ${report.publicRouteCount} public, ${report.internalRouteCount} internal (${report.functionAliasCount} total aliases)`,
    `- Vercel routes in config: ${report.configRouteCount}`,
    `- Severity legend: ${SEVERITY_LEGEND}`,
    "",
  ]);
}

function renderPublishedPackageSection(publishedPackage) {
  const optionalPeerCount = publishedPackage.peerDependencies.filter(
    (dependency) => dependency.optional,
  ).length;

  return renderDetails("Package Drill-Down", [
    "### Package Details",
    "",
    `- Package: \`${publishedPackage.packageName}@${publishedPackage.version}\``,
    `- Package directory: \`${displayPath(publishedPackage.packageRoot)}\``,
    `- Tarball: ${formatBytes(publishedPackage.packedSizeBytes)}${publishedPackage.tarballFilename ? ` (\`${publishedPackage.tarballFilename}\`)` : ""}`,
    `- Unpacked payload: ${formatBytes(publishedPackage.unpackedSizeBytes)} across ${pluralize(publishedPackage.publishedFileCount, "published file")}`,
    `- Installed footprint: ${formatBytes(publishedPackage.installedSizeBytes)} across ${pluralize(publishedPackage.installedFileCount, "installed file")}`,
    `- Installed root package: ${formatBytes(publishedPackage.installedPackageBytes)}`,
    `- Installed dependencies: ${formatBytes(publishedPackage.installedDependencyBytes)}`,
    `- Installed package instances: ${publishedPackage.installedPackageInstanceCount}`,
    `- Distinct installed package names: ${publishedPackage.installedDistinctPackageNameCount}`,
    `- Installed dependency edges: ${publishedPackage.installedDependencyEdgeCount}`,
    `- Installed optional peer edges: ${publishedPackage.installedOptionalPeerEdgeCount}`,
    `- Runtime dependencies: ${publishedPackage.runtimeDependencies.length}`,
    `- Peer dependencies: ${publishedPackage.peerDependencies.length}${optionalPeerCount > 0 ? ` (${optionalPeerCount} optional)` : ""}`,
    "",
    "_Installed footprint is measured from an isolated temporary `npm install` of the packed tarball._",
    "_Graph metrics read only `package.json` files in package directories directly beneath a `node_modules` boundary, including nested boundaries. Each directory is one package instance; distinct names come from those manifests. Dependency edges count each unique name in `dependencies` or `optionalDependencies` per instance; optional peer edges count `peerDependencies` marked optional._",
    "",
    ...renderHeavyDependencyList(
      publishedPackage.topInstalledPackages,
      publishedPackage.installedSizeBytes,
    ),
    ...renderCollapsed(
      "Publish payload breakdown",
      renderTopEntryChart({
        items: publishedPackage.topPublishedFiles,
        labelKey: "path",
        otherLabel: "Other published files",
        title: "Published file size",
        totalBytes: publishedPackage.unpackedSizeBytes,
      }),
    ),
    ...renderInstalledPackageChart(publishedPackage),
    ...[
      ["Runtime dependencies", publishedPackage.runtimeDependencies],
      ["Peer dependencies", publishedPackage.peerDependencies],
    ].flatMap(([title, dependencies]) =>
      renderDetailsTable(
        title,
        ["Package", "Range", "Notes"],
        dependencies.map((dependency) => [
          `\`${dependency.name}\``,
          `\`${dependency.range}\``,
          dependency.optional ? "optional peer" : "",
        ]),
      ),
    ),
  ]);
}

function renderInitInstallSection(initInstall) {
  return renderDetails("<code>eve init</code> install drill-down", [
    "### `eve init` install details",
    "",
    `- Command: \`eve init ${initInstall.projectName}\``,
    `- Package manager: \`${initInstall.packageManager}\``,
    `- Installed footprint: ${formatBytes(initInstall.installedSizeBytes)} across ${pluralize(initInstall.installedFileCount, "installed file")}`,
    `- Installed packages: ${initInstall.installedPackageCount} total (${initInstall.unclassifiedInstalledPackageCount} transitive-only)`,
    `- dependencies: ${pluralize(initInstall.dependencyCount, "direct package")} totaling ${formatBytes(initInstall.dependencyPackageBytes)}`,
    `- devDependencies: ${pluralize(initInstall.devDependencyCount, "direct package")} totaling ${formatBytes(initInstall.devDependencyPackageBytes)}`,
    `- Other transitive package files: ${formatBytes(initInstall.transitivePackageBytes)}`,
    "",
    "_Installed footprint is measured from an isolated temporary `eve init my-agent` using the current packed eve tarball._",
    "",
    ...renderHeavyDependencyList(initInstall.topInstalledPackages, initInstall.installedSizeBytes),
    ...renderInstalledPackageChart(initInstall),
    ...[
      ["dependencies", initInstall.dependencies],
      ["devDependencies", initInstall.devDependencies],
    ].flatMap(([title, dependencies]) =>
      renderDetailsTable(
        title,
        ["Package", "Range", "Installed size", "Share"],
        dependencies.map((dependency) => [
          `\`${dependency.name}\``,
          `\`${dependency.range}\``,
          formatBytes(dependency.bytes),
          formatPercent(dependency.bytes, initInstall.installedSizeBytes),
        ]),
      ),
    ),
  ]);
}

function renderFunctionSection(functionEntry) {
  const primarySignal = selectPrimarySignal(functionEntry);
  const severity =
    primarySignal?.severity ?? getEntrySeverity(functionEntry.totalBytes, functionEntry.totalBytes);
  const rows = [
    ["Public routes", formatCodeLines(functionEntry.publicRoutes)],
    ...(functionEntry.internalRoutes.length > 0
      ? [["Internal aliases", formatCodeLines(functionEntry.internalRoutes)]]
      : []),
    ["Runtime", `\`${functionEntry.runtime ?? "unknown"}\``],
    ["Handler", `\`${functionEntry.handler ?? "unknown"}\``],
    ["Payload", formatBytes(functionEntry.totalBytes)],
    [
      "Function files",
      `${formatBytes(functionEntry.functionFilesBytes)} across ${pluralize(functionEntry.fileCount, "file")}`,
    ],
    ["Traced dependencies", formatBytes(functionEntry.tracedDependencyBytes)],
    ...(primarySignal === null
      ? []
      : [
          [
            "Signal",
            `${severity.icon} ${primarySignal.kind} \`${primarySignal.label}\` is ${formatBytes(primarySignal.bytes)} (${formatPercent(primarySignal.bytes, primarySignal.totalBytes)})`,
          ],
        ]),
  ];
  const charts = [
    {
      heading: "🔎 Traced packages:",
      items: functionEntry.topTracedPackages,
      labelKey: "name",
      otherLabel: "Other traced dependencies",
      title: "Traced dependency size",
      totalBytes: functionEntry.tracedDependencyBytes,
    },
    {
      heading: "📦 Bundled files:",
      items: functionEntry.topBundledFiles,
      labelKey: "path",
      otherLabel: "Other bundled files",
      title: "Bundled file size",
      totalBytes: functionEntry.functionFilesBytes,
    },
  ].flatMap((chart) => {
    const chartLines = renderTopEntryChart(chart);

    return chartLines.length === 0 ? [] : [chart.heading, "", ...chartLines, ""];
  });

  return [
    "<details>",
    `<summary>${severity.icon} <code>${functionEntry.relativePath}</code> • ${pluralize(functionEntry.publicRoutes.length, "public route")}${functionEntry.internalRoutes.length > 0 ? `, ${pluralize(functionEntry.internalRoutes.length, "internal alias", "internal aliases")}` : ""} • ${formatBytes(functionEntry.totalBytes)}</summary>`,
    "",
    ...renderMarkdownTable(["Metric", "Value"], rows),
    ...(charts.length === 0
      ? []
      : ["", `**${severity.icon} 🔎 Dependency Analysis**`, "", ...charts]),
    "",
    "**🧾 Vercel Config**",
    "",
    "```json",
    JSON.stringify(functionEntry.vcConfig, null, 2),
    "```",
    "</details>",
    "",
  ];
}

function renderFunctionDrillDown(report) {
  const functionEntries = report.functions.map((entry) => ({
    bytes: entry.totalBytes,
    label: entry.relativePath,
  }));

  return renderDetails("Function Drill-Down", [
    "### Payload Size Graph",
    "",
    ...renderAsciiBarChart(
      "Unique function payload size and share of total",
      limitChartEntries(functionEntries, 8),
      report.uniqueFunctionBytes,
    ),
    "### Top Function Payloads",
    "",
    ...report.functions.flatMap((functionEntry, index) => [
      ...(index > 0 ? ["---", ""] : []),
      ...renderFunctionSection(functionEntry),
    ]),
  ]);
}

/**
 * Renders one Markdown report suitable for a GitHub PR comment or job summary.
 */
export function renderNitroBundleReportMarkdown(report) {
  const lines = [
    `## Bundle + Package Summary: \`${report.appLabel}\``,
    "",
    "**Key takeaways**",
    "",
    ...(report.comparison
      ? summarizeComparisonTakeaways(report.comparison)
      : summarizeReportTakeaways(report)),
    "",
    ...(report.comparison
      ? [...renderSizeBudgetSection(report), ...renderComparisonSection(report.comparison)]
      : renderSummaryTable(report)),
    ...renderInitInstallSummarySection(report),
    ...renderMetadataSection(report),
    ...(report.publishedPackage ? renderPublishedPackageSection(report.publishedPackage) : []),
    ...(report.initInstall ? renderInitInstallSection(report.initInstall) : []),
  ];

  if (report.functions.length === 0) {
    return [...lines, "No functions were found in the Vercel output."].join("\n");
  }

  return [...lines, ...renderFunctionDrillDown(report)].join("\n").trimEnd();
}

const USAGE = [
  "Usage: node ./scripts/nitro-bundle-report.mjs --app <path> [options]",
  "",
  "Options:",
  "  --app <path>              Application root to inspect",
  "  --app-label <label>       Display label used in the report",
  "  --package <path>          Package root to inspect with pack/install publish analysis",
  "  --package-label <label>   Display label used for the package section",
  "  --baseline-json <path>    Compare the current report to a baseline JSON snapshot",
  "  --baseline-label <label>  Display label used for the baseline comparison",
  "  --size-budget-acknowledged  Mark size budget failures as acknowledged in Markdown",
  "  --output-dir <path>       Override the build output directory",
  "  --output-json <path>      Write the JSON report to this file",
  "  --output-markdown <path>  Write the Markdown report to this file",
  "  --help                    Show this help text",
];

async function main() {
  const args = parseArguments(process.argv.slice(2), {
    flags: { "--size-budget-acknowledged": "sizeBudgetAcknowledged" },
    options: {
      "--app": "appRoot",
      "--app-label": "appLabel",
      "--baseline-json": "baselineReportJsonPath",
      "--baseline-label": "baselineLabel",
      "--output-dir": "outputDirectory",
      "--output-json": "outputJsonPath",
      "--output-markdown": "outputMarkdownPath",
      "--package": "packageRoot",
      "--package-label": "packageLabel",
    },
    required: ["--app"],
    usage: USAGE,
  });
  const report = await collectNitroBundleReport({
    appLabel: args.appLabel ?? normalizePath(args.appRoot),
    appRoot: args.appRoot,
    outputDirectory: args.outputDirectory,
    packageLabel: args.packageLabel,
    packageRoot: args.packageRoot,
  });
  const baselineReport = args.baselineReportJsonPath
    ? await readJson(resolve(args.baselineReportJsonPath))
    : null;
  const outputReport =
    baselineReport === null
      ? report
      : {
          ...report,
          comparison: compareNitroBundleReports(report, baselineReport, {
            baselineLabel: args.baselineLabel,
          }),
          sizeBudgetAcknowledged: args.sizeBudgetAcknowledged,
        };
  const markdown = renderNitroBundleReportMarkdown(outputReport);

  if (args.outputJsonPath) {
    await writeOutputFile(args.outputJsonPath, `${JSON.stringify(outputReport, null, 2)}\n`);
  }

  if (args.outputMarkdownPath) {
    await writeOutputFile(args.outputMarkdownPath, `${markdown}\n`);
  } else {
    process.stdout.write(`${markdown}\n`);
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}

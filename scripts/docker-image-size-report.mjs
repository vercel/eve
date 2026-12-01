import { isMainModule } from "./lib/cli.mjs";
import {
  formatBytes,
  formatSignedBytes,
  formatRatioPercent,
  renderMarkdownTable as markdownTable,
} from "./lib/format.mjs";
import { parseFlags } from "./lib/cli.mjs";
import { emitReport } from "./lib/reports.mjs";

const SIZE_BUDGET_THRESHOLD = 0.1;

function parseSizeBytes(value, label) {
  const bytes = Number(value);
  if (!Number.isInteger(bytes) || bytes < 0)
    throw new Error(`${label} must be a non-negative integer byte count.`);
  return bytes;
}

function createComparison({
  baselineSizeBytes: baseline,
  currentSizeBytes: current,
  baselineLabel = "baseline",
}) {
  const delta = current - baseline;
  const increaseRatio = delta <= 0 ? 0 : baseline === 0 ? Infinity : delta / baseline;
  return {
    baselineLabel,
    sizeBudget: {
      failed: increaseRatio >= SIZE_BUDGET_THRESHOLD,
      increaseRatio,
      thresholdRatio: SIZE_BUDGET_THRESHOLD,
    },
    sizeBytes: { baseline, current, delta },
  };
}

export function renderDockerImageSizeReportMarkdown(report) {
  const { baselineLabel, sizeBytes, sizeBudget } = report.comparison;
  const baseline = formatBytes(sizeBytes.baseline);
  const current = formatBytes(sizeBytes.current);
  const delta = formatSignedBytes(sizeBytes.delta);
  const growth = formatRatioPercent(sizeBudget.increaseRatio);
  const limit = formatRatioPercent(sizeBudget.thresholdRatio);
  const lines = [
    `## Docker Image Size Summary: \`${report.imageLabel}\``,
    "",
    "**Key takeaways**",
    "",
  ];
  if (sizeBytes.delta === 0) {
    lines.push(`- Image size is unchanged vs \`${baselineLabel}\`.`);
  } else {
    const direction = sizeBytes.delta > 0 ? "increased" : "decreased";
    lines.push(
      `- Image size ${direction} ${delta}${sizeBytes.delta > 0 ? ` (${growth})` : ""}: ${baseline} -> ${current}.`,
      `- Size budget fails at ${limit} or more growth.`,
    );
  }
  if (sizeBudget.failed) {
    lines.push(
      "",
      "### Docker Image Size Budget: Action Will Fail",
      "",
      "This action will fail because the Docker image grew by 10.0% or more.",
      "",
      ...markdownTable(
        ["Metric", "Details"],
        [["Image size", `${baseline} -> ${current}; ${delta} (${growth}) over limit ${limit}`]],
      ),
    );
  }
  return [
    ...lines,
    "",
    `### Delta vs \`${baselineLabel}\``,
    "",
    ...markdownTable(
      ["Metric", "Baseline", "Current", "Delta"],
      [["Image size", baseline, current, delta]],
    ),
    "",
    "### Metadata",
    "",
    `- Current: \`${report.currentLabel}\``,
    `- Generated at: \`${report.generatedAt}\``,
  ].join("\n");
}

if (isMainModule(import.meta.url)) {
  const args = parseFlags(
    "docker-image-size-report.mjs --baseline-size-bytes <bytes> --current-size-bytes <bytes> [options]",
    [
      ["--baseline-size-bytes <bytes>", "Docker image size for the baseline image", parseSizeBytes],
      ["--current-size-bytes <bytes>", "Docker image size for the current image", parseSizeBytes],
      ["--baseline-label <label>", "Display label used for the baseline comparison"],
      ["--current-label <label>", "Display label used for the current image"],
      ["--image-label <label>", "Display label for the analyzed image"],
      ["--output-json <path>", "Write the JSON report to this file"],
      ["--output-markdown <path>", "Write the Markdown report to this file"],
    ],
    ["--baseline-size-bytes", "--current-size-bytes"],
  );
  const report = {
    comparison: createComparison(args),
    currentLabel: args.currentLabel ?? "current",
    generatedAt: new Date().toISOString(),
    imageLabel: args.imageLabel ?? "packages/eve/Dockerfile",
  };
  await emitReport(report, `${renderDockerImageSizeReportMarkdown(report)}\n`, {
    outputJson: args.outputJson || undefined,
    outputMarkdown: args.outputMarkdown || undefined,
  });
}

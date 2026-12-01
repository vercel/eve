import { resolve } from "node:path";
import { isMainModule } from "./lib/cli.mjs";
import { readJson } from "./lib/files.mjs";
import { formatBytes, formatRatioPercent } from "./lib/format.mjs";
import { parseReportArgs } from "./lib/reports.mjs";

if (isMainModule(import.meta.url)) {
  const args = parseReportArgs(
    "docker-image-size-budget.mjs --report-json <path>",
    [["--report-json <path>", "Docker image size report JSON"]],
    ["--report-json"],
  );
  const { comparison } = await readJson(resolve(args.reportJson));
  const budget = comparison?.sizeBudget;
  if (!budget) {
    process.stderr.write("Docker image size report does not contain a baseline comparison.\n");
    process.exitCode = 1;
  } else if (budget.failed) {
    const { baseline, current } = comparison.sizeBytes;
    process.stderr.write(
      [
        "Docker image size budget exceeded:",
        `- Image size grew ${formatRatioPercent(budget.increaseRatio)} (${formatBytes(baseline)} -> ${formatBytes(current)}), above the ${formatRatioPercent(budget.thresholdRatio)} limit.`,
        "",
        "The pull request comment contains the same failure details.",
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
  } else {
    process.stdout.write("Docker image size budget passed.\n");
  }
}

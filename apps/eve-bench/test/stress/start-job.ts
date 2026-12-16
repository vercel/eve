#!/usr/bin/env node
// Runs an oracle job over local task directories like `jobs start --wait --json`. The CLI takes one
// `--task-dir`: capable-kit leaves `<json>` options such as `--task-dirs` unparsed.
import { parseArgs } from "node:util";

import { app } from "../../src/app.ts";
import { waitForJob } from "../../src/surfaces/cli.ts";

const { values } = parseArgs({
  options: {
    job: { type: "string" },
    "task-dir": { type: "string", multiple: true },
    concurrency: { type: "string", default: "4" },
  },
});
const { job } = await app.jobs.start({
  harness: "oracle",
  job: values.job,
  taskDirs: values["task-dir"] ?? [],
  concurrency: Number(values.concurrency),
});
process.exitCode = await waitForJob(job, "json");

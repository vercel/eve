#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CompactionOptions } from "../core/harness.ts";
import { collectMcpServers } from "../core/job.ts";
import { loadTask } from "../core/task.ts";
import { syncDataset, taskDirs } from "../core/dataset.ts";
import { paths, selectHarness, selectTasks } from "../options.ts";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) {
  throw new Error("Usage: node src/execution/prepare-harness.ts <request.json> <output.json>");
}
const request = JSON.parse(await readFile(requestPath, "utf8")) as {
  readonly harness: string;
  readonly eve: string;
  readonly agent?: string;
  readonly model: string;
  readonly reasoning?: "low" | "medium" | "high";
  readonly compaction?: CompactionOptions;
  readonly dataset?: string;
  readonly cohort?: string;
  readonly tasks?: readonly string[];
};
const selection = await selectTasks({
  dataset: request.dataset,
  cohort: request.cohort,
  task: request.tasks,
});
const selectedDirs = selection.tasks.length
  ? await taskDirs(
      await syncDataset(join(paths.generatedRoot, "datasets"), selection.lock),
      selection.tasks,
    )
  : [];
const tasks = await Promise.all(selectedDirs.map((dir) => loadTask(dir)));
const harness = selectHarness(request.harness, {
  eve: request.eve,
  agentDir: request.agent,
  reasoning: request.reasoning ?? "high",
  compaction: request.compaction,
});
const bundle = await harness.prepare({
  model: request.model,
  cacheDir: join(paths.generatedRoot, "cache"),
  mcpServers: collectMcpServers(tasks),
  taskDirs: tasks.map((task) => task.dir),
});
await writeFile(outputPath, `${JSON.stringify(bundle)}\n`);

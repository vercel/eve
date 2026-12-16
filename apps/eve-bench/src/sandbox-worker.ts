#!/usr/bin/env node
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { HarnessBundle } from "./core/harness.ts";
import type { StartJobRequest } from "./execution/backend.ts";
import { LocalJobBackend } from "./execution/local.ts";
import { jobDir, selectTasks } from "./options.ts";

const requestPath = process.argv[2];
if (!requestPath) throw new Error("Usage: node src/sandbox-worker.ts <request.json>");

interface SandboxWorkerEnvelope {
  readonly request: Omit<StartJobRequest, "selection"> & {
    readonly dataset?: string;
    readonly cohort?: string;
    readonly tasks?: readonly string[];
  };
  readonly preparedBundle: HarnessBundle;
}

const envelope = JSON.parse(await readFile(requestPath, "utf8")) as SandboxWorkerEnvelope;
const selection = await selectTasks({
  dataset: envelope.request.dataset ?? (envelope.request.cohort ? undefined : "terminal-bench-2.0"),
  cohort: envelope.request.cohort,
  task: envelope.request.tasks,
});
const backend = new LocalJobBackend(envelope.preparedBundle);
await backend.start({ ...envelope.request, selection });
const { job } = envelope.request;

// The agent runs inside Docker, so its output only exists in agent.log. Tail the
// active trial's log to stdout: the control plane streams it as the live status.
const offsets = new Map<string, number>();
const phases = new Map<string, string>();
async function tailAgentLogs(running: readonly string[]): Promise<void> {
  for (const key of running) {
    const [task, attempt] = key.split("#");
    const dir = join(jobDir(job), task!, attempt!);
    const phase = await readFile(join(dir, "phase"), "utf8")
      .then((text) => text.trim())
      .catch(() => undefined);
    if (phase && phases.get(key) !== phase) {
      phases.set(key, phase);
      process.stdout.write(`eve-bench-phase: ${phase}\n`);
    }
    const path = join(dir, "agent.log");
    let file;
    try {
      file = await open(path, "r");
    } catch {
      continue;
    }
    try {
      const size = (await file.stat()).size;
      const offset = offsets.get(key) ?? 0;
      if (size <= offset) continue;
      const buffer = Buffer.alloc(Math.min(size - offset, 64 * 1024));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
      offsets.set(key, size);
      process.stdout.write(buffer.subarray(0, bytesRead).toString("utf8").replace(/\n?$/u, "\n"));
    } finally {
      await file.close();
    }
  }
}

for (;;) {
  const status = await backend.status(job);
  if (!status) throw new Error(`Job ${job} disappeared`);
  await writeFile("/tmp/eve-bench-status.json", `${JSON.stringify(status)}\n`);
  await tailAgentLogs(status.running);
  if (status.state === "completed") break;
  if (status.state === "failed") throw new Error(status.error ?? `Job ${job} failed`);
  if (status.state === "cancelled") process.exit(130);
  await new Promise((resolve) => setTimeout(resolve, 250));
}

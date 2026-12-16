import { join } from "node:path";

import { syncDataset, taskDirs } from "../core/dataset.ts";
import type { HarnessBundle } from "../core/harness.ts";
import { readJobResult, runJob, runPreparedJob } from "../core/job.ts";
import { resolveSubjectEve } from "../core/subject-eve.ts";
import { loadTask } from "../core/task.ts";
import { JobsRegistry } from "../jobs-registry.ts";
import { forwardedEnv, jobDir, paths, selectHarness, selectNativeBuild } from "../options.ts";
import type { JobBackend, StartJobRequest } from "./backend.ts";

export class LocalJobBackend implements JobBackend {
  readonly #registry = new JobsRegistry();
  readonly #preparedBundle?: HarnessBundle;

  constructor(preparedBundle?: HarnessBundle) {
    this.#preparedBundle = preparedBundle;
  }

  async has(job: string): Promise<boolean> {
    return this.#registry.has(job);
  }

  async start(request: StartJobRequest): Promise<void> {
    const harness = selectHarness(request.harness, {
      eve: request.eve,
      agentDir: request.agent,
      reasoning: request.reasoning,
      compaction: request.compaction,
    });
    const datasetTaskDirs = request.selection.tasks.length
      ? await taskDirs(
          await syncDataset(join(paths.generatedRoot, "datasets"), request.selection.lock),
          request.selection.tasks,
        )
      : [];
    const loaded = await selectNativeBuild(
      await Promise.all(
        [...datasetTaskDirs, ...request.selection.taskDirs].map((dir) => loadTask(dir)),
      ),
      request.nativeBuild,
    );
    const cacheDir = join(paths.generatedRoot, "cache");
    const subjectEve = loaded.some((task) => task.environment.subjectEve === true)
      ? await resolveSubjectEve(request.eve, cacheDir)
      : undefined;
    this.#registry.start({
      job: request.job,
      harness: request.harness,
      tasks: loaded.map((task) => task.name),
      attempts: request.attempts,
      concurrency: request.concurrency,
      run: ({ signal, onLog, onTrial }) => {
        const input: {
          -readonly [K in keyof Parameters<typeof runJob>[0]]: Parameters<typeof runJob>[0][K];
        } = {
          name: request.job,
          dir: jobDir(request.job),
          cacheDir,
          dataset: request.selection.lock,
          tasks: loaded,
          harness,
          model: request.model,
          attempts: request.attempts,
          concurrency: request.concurrency,
          nativeBuild: request.nativeBuild,
          forwardEnv: forwardedEnv(),
          signal,
          onLog,
          onTrial,
        };
        if (subjectEve) input.subjectEve = subjectEve;
        return this.#preparedBundle ? runPreparedJob(input, this.#preparedBundle) : runJob(input);
      },
    });
  }

  status(job: string) {
    return this.#registry.status(job, jobDir(job));
  }

  async result(job: string) {
    try {
      return await readJobResult(jobDir(job));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  cancel(job: string) {
    return this.#registry.cancel(job, jobDir(job));
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

import { join } from "node:path";

import { syncDataset, taskDirs } from "../core/dataset.ts";
import type { HarnessBundle } from "../core/harness.ts";
import { readJobResult, runJob, runPreparedJob } from "../core/job.ts";
import { resolveSubjectEve } from "../core/subject-eve.ts";
import { loadTask, type Task } from "../core/task.ts";
import { JobsRegistry } from "../jobs-registry.ts";
import {
  forwardedEnv,
  jobDir,
  paths,
  selectHarness,
  selectNativeBuild,
  type TaskSelection,
} from "../options.ts";
import type { JobBackend, StartJobRequest } from "./backend.ts";

/** Loads the selected dataset tasks (synced into the generated cache) and any local task directories. */
export async function loadSelectedTasks(selection: TaskSelection): Promise<Task[]> {
  const datasetTaskDirs = selection.tasks.length
    ? await taskDirs(
        await syncDataset(join(paths.generatedRoot, "datasets"), selection.lock),
        selection.tasks,
      )
    : [];
  return Promise.all([...datasetTaskDirs, ...selection.taskDirs].map((dir) => loadTask(dir)));
}

/** Runs jobs in-process against the local Docker daemon. */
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
    });
    const tasks = await selectNativeBuild(
      await loadSelectedTasks(request.selection),
      request.nativeBuild,
    );
    const cacheDir = join(paths.generatedRoot, "cache");
    const subjectEve = tasks.some((task) => task.environment.subjectEve === true)
      ? await resolveSubjectEve(request.eve, cacheDir)
      : undefined;
    this.#registry.start({
      job: request.job,
      tasks: tasks.map((task) => task.name),
      attempts: request.attempts,
      concurrency: request.concurrency,
      run: ({ signal, onLog, onTrial }) => {
        const input = {
          name: request.job,
          dir: jobDir(request.job),
          cacheDir,
          dataset: request.selection.lock,
          tasks,
          harness,
          model: request.model,
          attempts: request.attempts,
          concurrency: request.concurrency,
          nativeBuild: request.nativeBuild,
          forwardEnv: forwardedEnv(),
          signal,
          onLog,
          onTrial,
          subjectEve,
        };
        return this.#preparedBundle ? runPreparedJob(input, this.#preparedBundle) : runJob(input);
      },
    });
  }

  status(job: string) {
    return this.#registry.status(job, jobDir(job));
  }

  async result(job: string) {
    return readJobResult(jobDir(job)).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
  }

  cancel(job: string) {
    return this.#registry.cancel(job, jobDir(job));
  }
}

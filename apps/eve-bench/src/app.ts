import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { capability, createApp, defineApp, defineErrors } from "capable-kit";
import { z } from "zod";

import { datasetDir, syncDataset } from "./core/dataset.ts";
import { assertDockerAvailable, removeRunnerContainers } from "./core/docker.ts";
import { REASONING_LEVELS } from "./core/harness.ts";
import { HARNESSES } from "./core/harness-names.ts";
import { compact } from "./core/object.ts";
import {
  compareHarnesses,
  MAX_COMPARED_JOBS,
  renderHarnessComparison,
} from "./core/harness-comparison.ts";
import { diffJobs, formatDiff, formatReport } from "./core/report.ts";
import {
  datasetIdentity,
  jobResultSchema,
  modelVersionSchema,
  type JobResult,
} from "./core/result.ts";
import {
  createResultStore,
  RESULT_STORE_SCHEMA_VERSION,
  ResultStoreError,
  storedEntrySchema,
  storeEntrySchema,
  storeScopeSchema,
  type ResultStore,
  type StoreEntry,
} from "./core/result-store.ts";
import { resolveRunDirectory, RunDownloadError, type RunDownloader } from "./core/run-reference.ts";
import {
  AmbiguousHarnessError,
  listTrials,
  readTrialLogs,
  trialListingSchema,
  trialLogsSchema,
  type TrialListing,
  type TrialLogs,
} from "./core/trial-logs.ts";
import { UnsupportedRemoteInputError, type JobBackend } from "./execution/backend.ts";
import { LocalJobBackend } from "./execution/local.ts";
import { createVercelBlobClient } from "./execution/vercel-blob.ts";
import { JOB_STATES } from "./jobs-registry.ts";
import {
  allLocks,
  defaultJobName,
  HARNESS_SPECS,
  isMissing,
  lock,
  paths,
  selectTasks,
} from "./options.ts";

export { jobResultSchema };

const nameData = z.object({ name: z.string() });
const reasonData = z.object({ reason: z.string() });

export const RunnerErrors = defineErrors({
  UNKNOWN_DATASET: { status: 404, message: "Unknown dataset", data: nameData },
  UNKNOWN_COHORT: { status: 404, message: "Unknown cohort", data: nameData },
  UNKNOWN_TASK: { status: 404, message: "Unknown task", data: nameData },
  UNKNOWN_HARNESS: { status: 404, message: "Unknown harness", data: nameData },
  MISSING_MODEL: { status: 400, message: "A model is required for this harness" },
  JOB_NOT_FOUND: { status: 404, message: "Job not found", data: nameData },
  JOB_ALREADY_EXISTS: { status: 409, message: "Job already exists", data: nameData },
  JOB_NOT_READY: {
    status: 409,
    message: "Job has not completed",
    data: nameData.extend({ state: z.string() }),
  },
  UNSUPPORTED_REMOTE_INPUT: {
    status: 400,
    message: "Input is not supported for hosted execution",
    data: reasonData,
  },
  INVALID_JOB_RESULT: {
    status: 400,
    message: "Saved job result is invalid or could not be read.",
  },
  INVALID_COMPARISON_INPUT: {
    status: 400,
    message: `Comparison requires a JSON array of 2–${MAX_COMPARED_JOBS} valid job paths or job results.`,
  },
  DOCKER_UNAVAILABLE: { status: 503, message: "Docker is unavailable" },
  RESULT_STORE_UNAVAILABLE: {
    status: 503,
    message: "The result store is not configured: set EVE_BENCH_BLOB_READ_WRITE_TOKEN.",
  },
  RESULT_STORE_FAILED: {
    status: 502,
    message: "The result store request failed.",
    data: reasonData,
  },
  RUN_UNAVAILABLE: {
    status: 404,
    message: "The GitHub Actions run’s benchmark artifact is unavailable.",
    data: reasonData,
  },
  INVALID_STORE_INPUT: { status: 400, message: "Result store input is invalid.", data: reasonData },
});

const invalidStoreInput = (reason: string) => RunnerErrors.INVALID_STORE_INPUT({ reason });

async function translateErrors<T>(
  operation: () => Promise<T>,
  translate: (error: unknown) => unknown,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw translate(error);
  }
}

const datasetsCache = join(paths.generatedRoot, "datasets");

const lockOrThrow = (name: string) =>
  translateErrors(
    () => lock(name),
    (error) => (isMissing(error) ? RunnerErrors.UNKNOWN_DATASET({ name }) : error),
  );

const datasetsList = capability({
  id: "datasets.list",
  title: "List datasets",
  description: "List pinned datasets, task counts, and local synchronization state.",
  effect: "read",
  output: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      commit: z.string(),
      taskCount: z.number().int().nonnegative(),
      synced: z.boolean(),
    }),
  ),
  handler: async () =>
    (await allLocks()).map((entry) => ({
      ...datasetIdentity(entry),
      taskCount: entry.sources.reduce((count, source) => count + source.tasks.length, 0),
      synced: existsSync(join(datasetDir(datasetsCache, entry), "resolved.json")),
    })),
});

const datasetsSync = capability({
  id: "datasets.sync",
  title: "Sync datasets",
  description: "Fetch one or every pinned dataset into the generated dataset cache.",
  effect: "write",
  input: z.object({ dataset: z.string().optional() }),
  output: z.array(z.object({ dataset: z.string(), version: z.string(), dir: z.string() })),
  errors: RunnerErrors,
  meta: { cli: { command: ["tasks", "sync"] } },
  toPresentation: (output) =>
    output.map((entry) => `${entry.dataset}@${entry.version} -> ${entry.dir}`).join("\n"),
  handler: async ({ input }) => {
    const locks = input.dataset ? [await lockOrThrow(input.dataset)] : await allLocks();
    return Promise.all(
      locks.map(async (entry) => ({
        dataset: entry.name,
        version: entry.version,
        dir: await syncDataset(datasetsCache, entry),
      })),
    );
  },
});

function selectTasksOrThrow(input: Parameters<typeof selectTasks>[0]) {
  return translateErrors(
    () => selectTasks(input),
    (error) => {
      if (isMissing(error)) {
        return input.cohort
          ? RunnerErrors.UNKNOWN_COHORT({ name: input.cohort })
          : RunnerErrors.UNKNOWN_DATASET({ name: input.dataset ?? "default" });
      }
      if (error instanceof Error && error.message.startsWith("tasks not in ")) {
        const name = error.message.slice(error.message.lastIndexOf(":") + 1).trim();
        return RunnerErrors.UNKNOWN_TASK({ name });
      }
      return error;
    },
  );
}

const tasksList = capability({
  id: "tasks.list",
  title: "List tasks",
  description: "List selected task names with their dataset and cohort metadata.",
  effect: "read",
  input: z.object({ dataset: z.string().optional(), cohort: z.string().optional() }),
  output: z.object({
    dataset: z.string(),
    version: z.string(),
    cohort: z.string().optional(),
    tasks: z.array(z.object({ name: z.string() })),
  }),
  errors: RunnerErrors,
  toPresentation: (output) => output.tasks.map((task) => task.name).join("\n"),
  handler: async ({ input }) => {
    const selection = await selectTasksOrThrow(input);
    return compact({
      dataset: selection.lock.name,
      version: selection.lock.version,
      cohort: input.cohort || undefined,
      tasks: selection.tasks.map((name) => ({ name })),
    });
  },
});

const runTrialsSchema = z.object({
  run: z.string(),
  trials: z.array(trialListingSchema).readonly(),
});

/** Local-only: reads run directories on this machine or downloads a GitHub Actions run’s artifact into the cache. */
export function createTrialsLogsCapability(download?: RunDownloader) {
  return capability({
    id: "trials.logs",
    title: "Read trial logs",
    description:
      "Read a run’s trial logs: list its trials, or show one trial’s phase, error, files, agent/verifier log tails, and recorded failures. `run` is a local run directory or a GitHub Actions run URL (https://github.com/<owner>/<repo>/actions/runs/<id>), whose benchmark artifact is downloaded with `gh run download` into the local cache. Local CLI only; never exposed by the hosted API.",
    effect: "read",
    input: z.object({
      run: z
        .string()
        .min(1)
        .describe("Action output directory, local job directory, or GitHub Actions run URL."),
      harness: z
        .string()
        .optional()
        .describe(
          "Harness whose trial to read; required when the run has several harnesses. <artifact>/<harness> when several artifacts carry the same harness.",
        ),
      task: z.string().optional(),
      attempt: z.number().int().positive().default(1),
      tail: z.number().int().positive().max(5000).default(60),
      artifact: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Only download this workflow artifact (run URLs only)."),
    }),
    output: z.union([runTrialsSchema, trialLogsSchema]),
    errors: RunnerErrors,
    meta: { cli: { positional: ["run"] } },
    toPresentation: (output) => renderTrialLogs(output),
    handler: async ({ input: { run, harness, task, attempt, tail, artifact } }) => {
      const { directory } = await translateErrors(
        () => resolveRunDirectory(run, { artifact, download }),
        (error) =>
          RunnerErrors.RUN_UNAVAILABLE({
            reason:
              error instanceof RunDownloadError ? error.message : "the run could not be downloaded",
          }),
      );
      if (!task) return { run, trials: await listTrials(directory, harness) };
      const logs = await translateErrors(
        () => readTrialLogs(directory, task, attempt, tail, harness),
        (error) =>
          error instanceof AmbiguousHarnessError
            ? invalidStoreInput(error.message)
            : RunnerErrors.UNKNOWN_TASK({ name: task }),
      );
      if (!logs) throw RunnerErrors.UNKNOWN_TASK({ name: `${task}#${attempt}` });
      return logs;
    },
  });
}

function renderTrialLogs(
  output: TrialLogs | { readonly run: string; readonly trials: readonly TrialListing[] },
): string {
  if ("trials" in output) {
    if (output.trials.length === 0) return "no trials found";
    const multiHarness = new Set(output.trials.map((trial) => trial.harness)).size > 1;
    return output.trials
      .map(
        (trial) =>
          `${multiHarness ? `${trial.harness}/` : ""}${trial.task}#${trial.attempt}  ${trial.status}${trial.error ? `  ${trial.error}` : ""}`,
      )
      .join("\n");
  }
  return [
    `trial: ${output.trial.harness}/${output.trial.task}#${output.trial.attempt}  ${output.status}`,
    `phase: ${output.phase ?? "—"}`,
    `error: ${output.error ?? "—"}`,
    `files: ${output.files.length ? output.files.map((file) => `${file.path} (${file.bytes} bytes)`).join(", ") : "none"}`,
    "",
    `--- agent (last ${output.agentTail.length} lines)`,
    ...(output.agentTail.length ? output.agentTail : ["(no agent.log)"]),
    "",
    "--- failures",
    ...(output.failures.length
      ? output.failures.map((failure) => `${failure.type}: ${failure.message}`)
      : ["(none recorded)"]),
    "",
    `--- verifier (last ${output.verifierTail.length} lines)`,
    ...(output.verifierTail.length ? output.verifierTail : ["(no verifier.log)"]),
  ].join("\n");
}

const harnessNameSchema = z.enum(HARNESSES);

const harnessesList = capability({
  id: "harnesses.list",
  title: "List harnesses",
  description: "List available harnesses, required credentials, and model identifier conventions.",
  effect: "read",
  output: z.array(
    z.object({
      name: harnessNameSchema,
      credentials: z.array(z.string()),
      modelConvention: z.string(),
    }),
  ),
  handler: () =>
    HARNESSES.map((name) => ({
      name,
      credentials: [...HARNESS_SPECS[name].credentials],
      modelConvention: HARNESS_SPECS[name].modelConvention,
    })),
});

const jobInput = z.object({ job: z.string() });
const jobReferenceSchema = z.union([z.string(), jobResultSchema]);
const comparedLabelsSchema = z.array(z.string().min(1).max(80));

function parseComparisonArgument<T>(value: unknown, schema: z.ZodType<T>): T {
  try {
    if (typeof value === "string") value = JSON.parse(value);
  } catch {
    throw RunnerErrors.INVALID_COMPARISON_INPUT();
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw RunnerErrors.INVALID_COMPARISON_INPUT();
  return parsed.data;
}

function createJobCapabilities(
  jobBackend: JobBackend,
  readResult: (job: string) => Promise<JobResult>,
) {
  const resolveReference = (reference: string | JobResult) =>
    typeof reference === "string" ? readResult(reference) : reference;

  return {
    start: capability({
      id: "jobs.start",
      title: "Start job",
      description: "Start a benchmark job and return its handle immediately.",
      effect: "write",
      input: z.object({
        harness: harnessNameSchema.default("eve"),
        model: z.string().optional(),
        eve: z.string().default("installed"),
        agent: z.string().optional(),
        dataset: z.string().optional(),
        cohort: z.string().optional(),
        tasks: z.array(z.string()).optional(),
        task: z.string().optional(),
        taskDirs: z.array(z.string()).optional(),
        taskDir: z.string().optional(),
        attempts: z.number().int().positive().default(1),
        concurrency: z.number().int().positive().default(4),
        nativeBuild: z.boolean().default(false),
        reasoning: z.enum(REASONING_LEVELS).default("high"),
        job: z.string().optional(),
      }),
      output: z.object({ job: z.string() }),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        const model = input.model ?? (input.harness === "oracle" ? "none" : undefined);
        if (!model) throw RunnerErrors.MISSING_MODEL();
        const tasks = input.tasks ?? (input.task ? [input.task] : undefined);
        const taskDirs = input.taskDirs ?? (input.taskDir ? [input.taskDir] : undefined);
        const selection = await selectTasksOrThrow({
          dataset: input.dataset ?? (input.cohort || taskDirs ? undefined : "terminal-bench-2.0"),
          cohort: input.cohort,
          task: tasks,
          taskDir: taskDirs,
        });
        const name = input.job ?? defaultJobName(`${input.harness}-${model}`);
        if (await jobBackend.has(name)) throw RunnerErrors.JOB_ALREADY_EXISTS({ name });
        await translateErrors(
          () =>
            jobBackend.start({
              job: name,
              harness: input.harness,
              model,
              eve: input.eve,
              agent: input.agent,
              dataset: input.dataset,
              cohort: input.cohort,
              tasks,
              taskDirs,
              attempts: input.attempts,
              concurrency: input.concurrency,
              nativeBuild: input.nativeBuild,
              reasoning: input.reasoning,
              selection,
            }),
          (error) =>
            error instanceof UnsupportedRemoteInputError
              ? RunnerErrors.UNSUPPORTED_REMOTE_INPUT({ reason: error.message })
              : error,
        );
        return { job: name };
      },
    }),
    status: capability({
      id: "jobs.status",
      title: "Get job status",
      description: "Read benchmark job progress without allocating execution compute.",
      effect: "read",
      input: jobInput,
      output: z.object({
        job: z.string(),
        state: z.enum(JOB_STATES),
        done: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        running: z.array(z.string()).readonly(),
        error: z.string().optional(),
      }),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        const status = await jobBackend.status(input.job);
        if (!status) throw RunnerErrors.JOB_NOT_FOUND({ name: input.job });
        return status;
      },
    }),
    result: capability({
      id: "jobs.result",
      title: "Get job result",
      description: "Read a completed job result.",
      effect: "read",
      input: jobInput,
      output: jobResultSchema,
      errors: RunnerErrors,
      handler: ({ input }) => readResult(input.job),
    }),
    report: capability({
      id: "jobs.report",
      title: "Format job report",
      description: "Format a completed job as console text, JSON, or JUnit XML.",
      effect: "read",
      input: jobInput.extend({ format: z.enum(["console", "json", "junit"]).default("console") }),
      output: z.string(),
      errors: RunnerErrors,
      meta: { cli: { positional: ["job"] } },
      handler: async ({ input }) => formatReport(await readResult(input.job), input.format),
    }),
    diff: capability({
      id: "jobs.diff",
      title: "Diff jobs",
      description: "Compare mean rewards per task between two job results.",
      effect: "read",
      input: z.object({ base: jobReferenceSchema, candidate: jobReferenceSchema }),
      output: z.array(
        z.object({
          task: z.string(),
          base: z.number().nullable(),
          candidate: z.number().nullable(),
          delta: z.number().nullable(),
        }),
      ),
      errors: RunnerErrors,
      meta: { cli: { positional: ["base", "candidate"] } },
      toPresentation: (output) => formatDiff(output),
      handler: async ({ input }) =>
        diffJobs(await resolveReference(input.base), await resolveReference(input.candidate)),
    }),
    compare: capability({
      id: "jobs.compare",
      title: "Compare harnesses",
      description: `Compare 2–${MAX_COMPARED_JOBS} saved harness jobs task by task without running agents.`,
      effect: "read",
      input: z.object({
        jobs: z
          .union([
            z.array(jobReferenceSchema).min(2).max(MAX_COMPARED_JOBS),
            z.string().max(32_768),
          ])
          .describe(`JSON array of 2–${MAX_COMPARED_JOBS} saved job paths or job results.`),
        format: z.enum(["console", "markdown", "json"]).default("console"),
        labels: z
          .union([comparedLabelsSchema.min(2).max(MAX_COMPARED_JOBS), z.string().max(4_096)])
          .optional()
          .describe("Optional JSON array of display labels in the same order as jobs."),
      }),
      output: z.string(),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        const references = parseComparisonArgument(
          input.jobs,
          z.array(jobReferenceSchema).min(2).max(MAX_COMPARED_JOBS),
        );
        const results = parseComparisonArgument(
          await Promise.all(references.map(resolveReference)),
          z.array(jobResultSchema),
        );
        const labels =
          input.labels === undefined
            ? undefined
            : parseComparisonArgument(input.labels, comparedLabelsSchema.length(results.length));
        return renderHarnessComparison(compareHarnesses(results), input.format, labels);
      },
    }),
    cancel: capability({
      id: "jobs.cancel",
      title: "Cancel job",
      description: "Cancel an active benchmark job.",
      effect: "write",
      input: jobInput,
      output: z.object({ cancelled: z.boolean() }),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        const cancelled = await jobBackend.cancel(input.job);
        if (cancelled === undefined) throw RunnerErrors.JOB_NOT_FOUND({ name: input.job });
        return { cancelled };
      },
    }),
  };
}

function resultReader(jobBackend: JobBackend) {
  const unreadable = () => RunnerErrors.INVALID_JOB_RESULT();
  return async (job: string): Promise<JobResult> => {
    const result = await translateErrors(() => jobBackend.result(job), unreadable);
    if (result !== undefined) {
      const parsed = jobResultSchema.safeParse(result);
      if (!parsed.success) throw unreadable();
      return parsed.data;
    }
    const status = await translateErrors(() => jobBackend.status(job), unreadable);
    if (!status) throw RunnerErrors.JOB_NOT_FOUND({ name: "requested job" });
    throw RunnerErrors.JOB_NOT_READY({ name: "requested job", state: status.state });
  };
}

function createResultStoreCapabilities(
  store: ResultStore,
  readResult: (job: string) => Promise<JobResult>,
) {
  const storeCall = <T>(operation: () => Promise<T>) =>
    translateErrors(operation, (error) => {
      if (!(error instanceof ResultStoreError))
        return RunnerErrors.RESULT_STORE_FAILED({ reason: "unexpected result store failure" });
      return error.message.includes("is not configured")
        ? RunnerErrors.RESULT_STORE_UNAVAILABLE()
        : RunnerErrors.RESULT_STORE_FAILED({ reason: error.message });
    });

  return {
    publish: capability({
      id: "results.publish",
      title: "Publish result",
      description:
        "Publish a completed JobResult and its provenance entry to the durable result store.",
      effect: "write",
      input: z.object({
        job: z.string().optional(),
        result: jobResultSchema.optional(),
        repository: storeScopeSchema.shape.repository,
        source: storeEntrySchema.shape.source,
        run: storeEntrySchema.shape.run,
        runnerRevision: z.string().min(1),
        task: z.string().min(1).nullable().default(null),
        publishedAt: z.string().optional(),
      }),
      output: z.object({
        url: z.string(),
        entryUrl: z.string(),
        pathname: z.string(),
        entry: storeEntrySchema,
      }),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        if (Boolean(input.job) === Boolean(input.result))
          throw invalidStoreInput("provide exactly one of job or result");
        const result = input.result ?? (await readResult(input.job!));
        const attempts = result.provenance?.execution.attempts;
        if (!attempts) throw invalidStoreInput("result lacks execution provenance");
        const publishedAt = new Date(input.publishedAt ?? Date.now());
        if (Number.isNaN(publishedAt.getTime()))
          throw invalidStoreInput("publishedAt must be an ISO timestamp");
        const entry: StoreEntry = {
          schemaVersion: RESULT_STORE_SCHEMA_VERSION,
          repository: input.repository,
          harness: result.harness,
          model: result.model,
          dataset: result.dataset,
          source: input.source,
          run: input.run,
          runnerRevision: input.runnerRevision,
          task: input.task,
          attempts,
          publishedAt: publishedAt.toISOString(),
          resultUrl: "pending",
        };
        const stored = await storeCall(() => store.publish(result, entry));
        return { ...stored, entry: { ...entry, resultUrl: stored.url } };
      },
    }),
    resolve: capability({
      id: "results.resolve",
      title: "Resolve stored results",
      description:
        "Select the newest eligible full-dataset baseline and cross-harness references from the result store.",
      effect: "read",
      input: storeScopeSchema.extend({
        harness: harnessNameSchema,
        candidateRevision: z.string().min(1),
        modelVersion: modelVersionSchema.optional(),
        poolWindow: z.number().int().positive().max(20).optional(),
      }),
      output: z.object({
        baseline: storedEntrySchema.nullable(),
        baselinePool: z.array(storedEntrySchema).optional(),
        references: z.array(storedEntrySchema),
        issues: z.array(z.string()),
      }),
      errors: RunnerErrors,
      handler: ({ input }) => storeCall(() => store.resolve(input)),
    }),
    download: capability({
      id: "results.download",
      title: "Download stored result",
      description:
        "Fetch one stored result (located by exact store pathname through a listing) into a directory as result.json after validating its size and schema.",
      effect: "read",
      input: z.object({ pathname: z.string().min(1), directory: z.string().min(1) }),
      output: z.object({ path: z.string(), result: jobResultSchema }),
      errors: RunnerErrors,
      handler: async ({ input }) => {
        const segments = input.pathname.split("/");
        if (
          segments[0] !== "results" ||
          segments.at(-1) !== "result.json" ||
          segments.some((segment) => segment === "" || segment === "." || segment === "..")
        )
          throw invalidStoreInput("pathname must name a result.json inside the results/ layout");
        if (!isAbsolute(input.directory)) throw invalidStoreInput("directory must be absolute");
        const result = await storeCall(() => store.findResult(input.pathname));
        await mkdir(input.directory, { recursive: true });
        const path = join(input.directory, "result.json");
        await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
        return { path, result };
      },
    }),
  };
}

const containersClean = capability({
  id: "containers.clean",
  title: "Clean containers",
  description: "Permanently remove eve-bench containers, optionally restricted to one job.",
  effect: "destructive",
  input: z.object({ job: z.string().optional() }),
  output: z.object({
    removed: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        job: z.string(),
        task: z.string(),
        createdAt: z.string(),
      }),
    ),
  }),
  errors: RunnerErrors,
  handler: async ({ input }) => {
    await translateErrors(assertDockerAvailable, (cause) =>
      RunnerErrors.DOCKER_UNAVAILABLE({ cause }),
    );
    return { removed: await removeRunnerContainers(input.job ? { job: input.job } : {}) };
  },
});

export function createDefinition(
  jobBackend: JobBackend = new LocalJobBackend(),
  resultStore: ResultStore = createResultStore(createVercelBlobClient(), {
    parseResult: (value) => jobResultSchema.safeParse(value).data,
  }),
) {
  const readResult = resultReader(jobBackend);
  return defineApp({
    name: "eve-bench",
    version: "1.0.0",
    description: "Benchmark capabilities for eve and comparison harnesses.",
    capabilities: {
      datasets: { list: datasetsList, sync: datasetsSync },
      tasks: { list: tasksList },
      trials: { logs: createTrialsLogsCapability() },
      harnesses: { list: harnessesList },
      jobs: createJobCapabilities(jobBackend, readResult),
      results: createResultStoreCapabilities(resultStore, readResult),
      containers: { clean: containersClean },
    },
  });
}

export const app = createApp(createDefinition());
export default app;

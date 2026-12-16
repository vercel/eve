import { access, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { capability, createApp, defineApp, defineErrors } from "capable-kit";
import { z } from "zod";

import { datasetDir, syncDataset } from "./core/dataset.ts";
import { assertDockerAvailable, removeRunnerContainers } from "./core/docker.ts";
import { COMPACTION_STRATEGIES, REASONING_LEVELS } from "./core/harness.ts";
import { HARNESSES } from "./core/harness-names.ts";
import { diffJobs, formatDiff, formatReport } from "./core/report.ts";
import type { JobResult, TrialResult } from "./core/result.ts";
import type { JobBackend } from "./execution/backend.ts";
import { UnsupportedRemoteInputError } from "./execution/backend.ts";
import { LocalJobBackend } from "./execution/local.ts";
import { createVercelBlobClient } from "./execution/vercel-blob.ts";
import { allLocks, defaultJobName, lock, paths, selectTasks } from "./options.ts";
import {
  compareHarnesses,
  MAX_COMPARED_JOBS,
  renderHarnessComparison,
} from "./core/harness-comparison.ts";
import { resolveRunDirectory, RunDownloadError, type RunDownloader } from "./core/run-reference.ts";
import {
  AmbiguousHarnessError,
  listTrials,
  readTrialLogs,
  type TrialListing,
  type TrialLogs,
} from "./core/trial-logs.ts";
import {
  createResultStore,
  RESULT_STORE_SCHEMA_VERSION,
  ResultStoreError,
  type ResultStore,
  type StoredEntry,
  type StoreEntry,
} from "./core/result-store.ts";

const stepResultSchema = z.object({
  status: z.enum(["completed", "timeout", "failed", "skipped"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
});

const usageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedTokens: z.number(),
  costUsd: z.number().optional(),
});

export const trialResultSchema: z.ZodType<TrialResult> = z.object({
  task: z.string(),
  attempt: z.number().int().positive(),
  harness: z.string(),
  model: z.string(),
  reward: z.number().nullable(),
  feedback: z.string().optional(),
  setup: stepResultSchema.optional(),
  agent: stepResultSchema,
  verifier: stepResultSchema,
  usage: usageSchema.optional(),
  sessionMetrics: z
    .array(
      z.object({
        toolCallsPerTurn: z.array(z.number().int().nonnegative()).max(10_000).readonly(),
      }),
    )
    .max(100)
    .readonly()
    .optional(),
  overhead: z
    .object({
      firstStepInputTokens: z.number().int().nonnegative().optional(),
      modelSteps: z.number().int().nonnegative().optional(),
      toolCalls: z.record(z.string(), z.number().int().nonnegative()).readonly().optional(),
    })
    .optional(),
  compaction: z
    .object({
      count: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      triggerTokens: z.array(z.number().int().nonnegative()).max(10_000).readonly(),
      latencyMs: z.array(z.number().nonnegative()).max(10_000).readonly(),
      postCompaction: z.object({
        steps: z.number().int().nonnegative(),
        inputTokens: z.number().int().nonnegative(),
        cachedTokens: z.number().int().nonnegative(),
      }),
      overflowErrors: z.number().int().nonnegative(),
      malformedEvents: z.number().int().nonnegative().optional(),
    })
    .optional(),
  models: z
    .object({
      root: z.array(z.string()).readonly(),
      delegates: z.record(z.string(), z.array(z.string()).readonly()).readonly(),
    })
    .optional(),
  reachedModel: z.boolean().optional(),
  artifacts: z
    .array(z.object({ destination: z.string(), ok: z.boolean() }))
    .readonly()
    .optional(),
  schemaVersion: z.string().optional(),
  error: z.string().optional(),
  diagnostics: z.object({ archived: z.boolean(), note: z.string().optional() }).optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
});

export const jobResultSchema: z.ZodType<JobResult> = z.object({
  job: z.string(),
  dataset: z.object({ name: z.string(), version: z.string(), commit: z.string() }),
  harness: z.string(),
  contender: z.string().optional(),
  model: z.string(),
  trials: z.array(trialResultSchema).readonly(),
  summary: z.object({
    tasks: z.number().int().nonnegative(),
    attempts: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    gaps: z.number().int().nonnegative().optional(),
    meanReward: z.number().nullable(),
  }),
  provenance: z
    .object({
      runner: z.object({ repository: z.string(), revision: z.string() }).optional(),
      source: z
        .object({ repository: z.string(), revision: z.string(), path: z.string() })
        .optional(),
      run: z
        .object({
          repository: z.string(),
          id: z.string(),
          attempt: z.number().int().positive(),
          url: z.string(),
        })
        .optional(),
      pooledRuns: z
        .array(
          z.object({
            job: z.string(),
            runId: z.string().optional(),
            runUrl: z.string().optional(),
            revision: z.string().optional(),
            attempts: z.number().int().positive(),
          }),
        )
        .readonly()
        .optional(),
      execution: z.object({
        attempts: z.number().int().positive(),
        concurrency: z.number().int().positive(),
        nativeBuild: z.boolean(),
        topology: z.literal("sandbox-per-trial").optional(),
        snapshot: z.boolean().optional(),
        vcpus: z.number().int().positive().optional(),
        template: z
          .object({
            snapshotId: z.string(),
            key: z.string(),
            reused: z.boolean(),
            kept: z.boolean(),
            sandbox: z.string().optional(),
          })
          .optional(),
      }),
      harness: z.record(z.string(), z.unknown()).readonly(),
      modelVersion: z
        .object({ id: z.string(), released: z.string(), knowledge: z.string().optional() })
        .optional(),
      harnessSettings: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .readonly()
        .optional(),
      subjectEve: z.object({ spec: z.string(), sha256: z.string().optional() }).optional(),
      verifiers: z.record(z.string(), z.string()).readonly(),
    })
    .optional(),
});

export const storeEntrySchema = z.object({
  schemaVersion: z.literal(RESULT_STORE_SCHEMA_VERSION),
  repository: z.string().min(1),
  harness: z.string().min(1),
  model: z.string().min(1),
  dataset: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    commit: z.string().min(1),
  }),
  source: z.object({ revision: z.string().min(1), path: z.string().min(1) }),
  run: z.object({
    id: z.string().min(1),
    attempt: z.number().int().positive(),
    url: z.string().min(1),
    event: z.string().min(1),
    ref: z.string(),
  }),
  runnerRevision: z.string().min(1),
  task: z.string().min(1).nullable(),
  attempts: z.number().int().positive(),
  publishedAt: z.string().min(1),
  resultUrl: z.string().min(1),
});

export const storedEntrySchema = storeEntrySchema.extend({
  resultPathname: z.string().min(1),
  entryUrl: z.string().min(1),
});

export const RunnerErrors = defineErrors({
  UNKNOWN_DATASET: {
    status: 404,
    message: "Unknown dataset",
    data: z.object({ name: z.string() }),
  },
  UNKNOWN_COHORT: {
    status: 404,
    message: "Unknown cohort",
    data: z.object({ name: z.string() }),
  },
  UNKNOWN_TASK: {
    status: 404,
    message: "Unknown task",
    data: z.object({ name: z.string() }),
  },
  UNKNOWN_HARNESS: {
    status: 404,
    message: "Unknown harness",
    data: z.object({ name: z.string() }),
  },
  MISSING_MODEL: { status: 400, message: "A model is required for this harness" },
  JOB_NOT_FOUND: {
    status: 404,
    message: "Job not found",
    data: z.object({ name: z.string() }),
  },
  JOB_ALREADY_EXISTS: {
    status: 409,
    message: "Job already exists",
    data: z.object({ name: z.string() }),
  },
  JOB_NOT_READY: {
    status: 409,
    message: "Job has not completed",
    data: z.object({ name: z.string(), state: z.string() }),
  },
  UNSUPPORTED_REMOTE_INPUT: {
    status: 400,
    message: "Input is not supported for hosted execution",
    data: z.object({ reason: z.string() }),
  },
  INVALID_JOB_RESULT: {
    status: 400,
    message: "Saved job result is invalid or could not be read.",
  },
  INVALID_COMPACTION_INPUT: {
    status: 400,
    message:
      "Compaction must be an object, or a JSON string of one, with a known strategy and optional contextWindowTokens and threshold.",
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
    data: z.object({ reason: z.string() }),
  },
  RUN_UNAVAILABLE: {
    status: 404,
    message: "The GitHub Actions run’s benchmark artifact is unavailable.",
    data: z.object({ reason: z.string() }),
  },
  INVALID_STORE_INPUT: {
    status: 400,
    message: "Result store input is invalid.",
    data: z.object({ reason: z.string() }),
  },
});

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
    Promise.all(
      (await allLocks()).map(async (entry) => ({
        name: entry.name,
        version: entry.version,
        commit: entry.sources
          .map((source) => (source.kind === "git" ? source.commit : `path:${source.dir}`))
          .join(","),
        taskCount: entry.sources.reduce((count, source) => count + source.tasks.length, 0),
        synced: await datasetIsPresent(entry),
      })),
    ),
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
    const locks = input.dataset ? [await getLock(input.dataset)] : await allLocks();
    return Promise.all(
      locks.map(async (entry) => ({
        dataset: entry.name,
        version: entry.version,
        dir: await syncDataset(join(paths.generatedRoot, "datasets"), entry),
      })),
    );
  },
});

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
    const selection = await getTaskSelection(input);
    const result: {
      dataset: string;
      version: string;
      cohort?: string;
      tasks: { name: string }[];
    } = {
      dataset: selection.lock.name,
      version: selection.lock.version,
      tasks: selection.tasks.map((name) => ({ name })),
    };
    if (input.cohort) result.cohort = input.cohort;
    return result;
  },
});

const trialListingSchema = z.object({
  run: z.string(),
  trials: z
    .array(
      z.object({
        harness: z.string(),
        task: z.string(),
        attempt: z.number().int().positive(),
        status: z.string(),
        error: z.string().nullable(),
      }),
    )
    .readonly(),
});
const trialLogsSchema = z.object({
  trial: z.object({
    harness: z.string(),
    task: z.string(),
    attempt: z.number().int().positive(),
    directory: z.string(),
  }),
  status: z.string(),
  error: z.string().nullable(),
  phase: z.string().nullable(),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int().nonnegative() })).readonly(),
  agentTail: z.array(z.string()).readonly(),
  failures: z.array(z.object({ type: z.string(), message: z.string() })).readonly(),
  verifierTail: z.array(z.string()).readonly(),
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
    output: z.union([trialListingSchema, trialLogsSchema]),
    errors: RunnerErrors,
    meta: { cli: { positional: ["run"] } },
    toPresentation: (output) => renderTrialLogs(output),
    handler: async ({ input }) => {
      let directory;
      try {
        ({ directory } = await resolveRunDirectory(input.run, {
          artifact: input.artifact,
          download,
        }));
      } catch (error) {
        if (error instanceof RunDownloadError)
          throw RunnerErrors.RUN_UNAVAILABLE({ reason: error.message });
        throw RunnerErrors.RUN_UNAVAILABLE({ reason: "the run could not be downloaded" });
      }
      if (!input.task)
        return { run: input.run, trials: await listTrials(directory, input.harness) };
      let logs;
      try {
        logs = await readTrialLogs(directory, input.task, input.attempt, input.tail, input.harness);
      } catch (error) {
        if (error instanceof AmbiguousHarnessError)
          throw RunnerErrors.INVALID_STORE_INPUT({ reason: error.message });
        throw RunnerErrors.UNKNOWN_TASK({ name: input.task });
      }
      if (!logs) throw RunnerErrors.UNKNOWN_TASK({ name: `${input.task}#${input.attempt}` });
      return logs;
    },
  });
}

const trialsLogs = createTrialsLogsCapability();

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
  const lines = [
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
  ];
  return lines.join("\n");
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
  handler: () => [
    {
      name: "eve" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example openai/... or anthropic/...",
    },
    { name: "oracle" as const, credentials: [], modelConvention: "none" },
    {
      name: "codex" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example openai/... or anthropic/...",
    },
    {
      name: "claude-code" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example anthropic/... or openai/...",
    },
    {
      name: "opencode" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example openai/... or anthropic/...",
    },
    {
      name: "pi" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model; pinned pi 1.7.0 with high reasoning",
    },
    {
      name: "hermes" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example openai/... or anthropic/...",
    },
    {
      name: "fx" as const,
      credentials: ["AI_GATEWAY_API_KEY"],
      modelConvention: "AI Gateway provider/model, for example openai/... or anthropic/...",
    },
  ],
});

const compactionOptionSchema = z.object({
  strategy: z.enum(COMPACTION_STRATEGIES),
  contextWindowTokens: z.number().int().positive().optional(),
  threshold: z.number().gt(0).max(1).optional(),
});

function resolveCompaction(value: string | z.input<typeof compactionOptionSchema> | undefined) {
  if (value === undefined) return undefined;
  let candidate: unknown = value;
  try {
    if (typeof value === "string") candidate = JSON.parse(value);
  } catch {
    throw RunnerErrors.INVALID_COMPACTION_INPUT();
  }
  const parsed = compactionOptionSchema.safeParse(candidate);
  if (!parsed.success) throw RunnerErrors.INVALID_COMPACTION_INPUT();
  return parsed.data;
}

function createJobCapabilities(jobBackend: JobBackend) {
  const jobsStart = capability({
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
      compaction: z
        .union([compactionOptionSchema, z.string().max(4_096)])
        .optional()
        .describe(
          "Compaction override as an object or a JSON string: strategy, contextWindowTokens, threshold.",
        ),
      job: z.string().optional(),
    }),
    output: z.object({ job: z.string() }),
    errors: RunnerErrors,
    handler: async ({ input }) => {
      const model = input.model ?? (input.harness === "oracle" ? "none" : undefined);
      if (!model) throw RunnerErrors.MISSING_MODEL();
      const compaction = resolveCompaction(input.compaction);
      const taskDirs = input.taskDirs ?? (input.taskDir ? [input.taskDir] : undefined);
      const selection = await getTaskSelection({
        dataset: input.dataset ?? (input.cohort || taskDirs ? undefined : "terminal-bench-2.0"),
        cohort: input.cohort,
        task: input.tasks ?? (input.task ? [input.task] : undefined),
        taskDir: taskDirs,
      });
      const name = input.job ?? defaultJobName(`${input.harness}-${model}`);
      if (await jobBackend.has(name)) throw RunnerErrors.JOB_ALREADY_EXISTS({ name });
      try {
        await jobBackend.start({
          job: name,
          harness: input.harness,
          model,
          eve: input.eve,
          agent: input.agent,
          dataset: input.dataset,
          cohort: input.cohort,
          tasks: input.tasks ?? (input.task ? [input.task] : undefined),
          taskDirs,
          attempts: input.attempts,
          concurrency: input.concurrency,
          nativeBuild: input.nativeBuild,
          reasoning: input.reasoning,
          compaction,
          selection,
        });
      } catch (error) {
        if (error instanceof UnsupportedRemoteInputError) {
          throw RunnerErrors.UNSUPPORTED_REMOTE_INPUT({ reason: error.message });
        }
        throw error;
      }
      return { job: name };
    },
  });

  const jobStatusSchema = z.object({
    job: z.string(),
    state: z.enum([
      "queued",
      "provisioning",
      "running",
      "completed",
      "cancelled",
      "failed",
      "timed_out",
      "incomplete",
    ]),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    running: z.array(z.string()).readonly(),
    error: z.string().optional(),
  });

  const jobsStatus = capability({
    id: "jobs.status",
    title: "Get job status",
    description: "Read benchmark job progress without allocating execution compute.",
    effect: "read",
    input: z.object({ job: z.string() }),
    output: jobStatusSchema,
    errors: RunnerErrors,
    handler: async ({ input }) => {
      const status = await jobBackend.status(input.job);
      if (!status) throw jobNotFound(input.job);
      return status;
    },
  });

  const getResult = resultReader(jobBackend);

  const jobsResult = capability({
    id: "jobs.result",
    title: "Get job result",
    description: "Read a completed job result.",
    effect: "read",
    input: z.object({ job: z.string() }),
    output: jobResultSchema,
    errors: RunnerErrors,
    handler: ({ input }) => getResult(input.job),
  });

  const jobsReport = capability({
    id: "jobs.report",
    title: "Format job report",
    description: "Format a completed job as console text, JSON, or JUnit XML.",
    effect: "read",
    input: z.object({
      job: z.string(),
      format: z.enum(["console", "json", "junit"]).default("console"),
    }),
    output: z.string(),
    errors: RunnerErrors,
    meta: { cli: { positional: ["job"] } },
    handler: async ({ input }) => formatReport(await getResult(input.job), input.format),
  });

  const jobReferenceSchema = z.union([z.string(), jobResultSchema]);
  const taskDeltaSchema = z.object({
    task: z.string(),
    base: z.number().nullable(),
    candidate: z.number().nullable(),
    delta: z.number().nullable(),
  });

  const resolveReference = (reference: string | z.infer<typeof jobResultSchema>) =>
    typeof reference === "string" ? getResult(reference) : reference;

  const jobsDiff = capability({
    id: "jobs.diff",
    title: "Diff jobs",
    description: "Compare mean rewards per task between two job results.",
    effect: "read",
    input: z.object({ base: jobReferenceSchema, candidate: jobReferenceSchema }),
    output: z.array(taskDeltaSchema),
    errors: RunnerErrors,
    meta: { cli: { positional: ["base", "candidate"] } },
    toPresentation: (output) => formatDiff(output),
    handler: async ({ input }) =>
      diffJobs(await resolveReference(input.base), await resolveReference(input.candidate)),
  });

  const jobsCompare = capability({
    id: "jobs.compare",
    title: "Compare harnesses",
    description: `Compare 2–${MAX_COMPARED_JOBS} saved harness jobs task by task without running agents.`,
    effect: "read",
    input: z.object({
      jobs: z
        .union([z.array(jobReferenceSchema).min(2).max(MAX_COMPARED_JOBS), z.string().max(32_768)])
        .describe(`JSON array of 2–${MAX_COMPARED_JOBS} saved job paths or job results.`),
      format: z.enum(["console", "markdown", "json"]).default("console"),
      labels: z
        .union([
          z.array(z.string().min(1).max(80)).min(2).max(MAX_COMPARED_JOBS),
          z.string().max(4_096),
        ])
        .optional()
        .describe("Optional JSON array of display labels in the same order as jobs."),
    }),
    output: z.string(),
    errors: RunnerErrors,
    handler: async ({ input }) => {
      let value: unknown = input.jobs;
      try {
        if (typeof value === "string") value = JSON.parse(value);
      } catch {
        throw RunnerErrors.INVALID_COMPARISON_INPUT();
      }
      const references = z.array(jobReferenceSchema).min(2).max(MAX_COMPARED_JOBS).safeParse(value);
      if (!references.success) throw RunnerErrors.INVALID_COMPARISON_INPUT();
      const parsed = z
        .array(jobResultSchema)
        .safeParse(await Promise.all(references.data.map(resolveReference)));
      if (!parsed.success) throw RunnerErrors.INVALID_COMPARISON_INPUT();
      let labels: unknown = input.labels;
      try {
        if (typeof labels === "string") labels = JSON.parse(labels);
      } catch {
        throw RunnerErrors.INVALID_COMPARISON_INPUT();
      }
      const parsedLabels =
        labels === undefined
          ? undefined
          : z.array(z.string().min(1).max(80)).length(parsed.data.length).safeParse(labels);
      if (parsedLabels && !parsedLabels.success) throw RunnerErrors.INVALID_COMPARISON_INPUT();
      return renderHarnessComparison(
        compareHarnesses(parsed.data),
        input.format,
        parsedLabels?.data,
      );
    },
  });

  const jobsCancel = capability({
    id: "jobs.cancel",
    title: "Cancel job",
    description: "Cancel an active benchmark job.",
    effect: "write",
    input: z.object({ job: z.string() }),
    output: z.object({ cancelled: z.boolean() }),
    errors: RunnerErrors,
    handler: async ({ input }) => {
      const cancelled = await jobBackend.cancel(input.job);
      if (cancelled === undefined) throw jobNotFound(input.job);
      return { cancelled };
    },
  });

  return {
    start: jobsStart,
    status: jobsStatus,
    result: jobsResult,
    report: jobsReport,
    diff: jobsDiff,
    compare: jobsCompare,
    cancel: jobsCancel,
  };
}

function resultReader(jobBackend: JobBackend) {
  return async (job: string): Promise<JobResult> => {
    let result;
    try {
      result = await jobBackend.result(job);
    } catch {
      throw RunnerErrors.INVALID_JOB_RESULT();
    }
    if (result !== undefined) {
      const parsed = jobResultSchema.safeParse(result);
      if (!parsed.success) throw RunnerErrors.INVALID_JOB_RESULT();
      return parsed.data;
    }
    let status;
    try {
      status = await jobBackend.status(job);
    } catch {
      throw RunnerErrors.INVALID_JOB_RESULT();
    }
    // Job references can be filesystem paths; do not include them in public errors.
    if (!status) throw jobNotFound("requested job");
    throw RunnerErrors.JOB_NOT_READY({ name: "requested job", state: status.state });
  };
}

const storeScopeSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
  dataset: z.object({ name: z.string().min(1), version: z.string().min(1) }),
  model: z.string().min(1),
});

function createResultStoreCapabilities(store: ResultStore, jobBackend: JobBackend) {
  const getResult = resultReader(jobBackend);
  const storeCall = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ResultStoreError) {
        if (error.message.includes("is not configured"))
          throw RunnerErrors.RESULT_STORE_UNAVAILABLE();
        throw RunnerErrors.RESULT_STORE_FAILED({ reason: error.message });
      }
      throw RunnerErrors.RESULT_STORE_FAILED({ reason: "unexpected result store failure" });
    }
  };

  const resultsPublish = capability({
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
      if (Boolean(input.job) === Boolean(input.result)) {
        throw RunnerErrors.INVALID_STORE_INPUT({ reason: "provide exactly one of job or result" });
      }
      const result = input.result ?? (await getResult(input.job as string));
      const attempts = result.provenance?.execution.attempts;
      if (!attempts)
        throw RunnerErrors.INVALID_STORE_INPUT({ reason: "result lacks execution provenance" });
      const publishedAt = new Date(input.publishedAt ?? Date.now());
      if (Number.isNaN(publishedAt.getTime()))
        throw RunnerErrors.INVALID_STORE_INPUT({ reason: "publishedAt must be an ISO timestamp" });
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
  });

  const resultsResolve = capability({
    id: "results.resolve",
    title: "Resolve stored results",
    description:
      "Select the newest eligible full-dataset baseline and cross-harness references from the result store.",
    effect: "read",
    input: storeScopeSchema.extend({
      harness: harnessNameSchema,
      candidateRevision: z.string().min(1),
      modelVersion: z
        .object({ id: z.string(), released: z.string(), knowledge: z.string().optional() })
        .optional(),
      poolWindow: z.number().int().positive().max(20).optional(),
      compaction: z
        .object({
          strategy: z.string().min(1),
          contextWindowTokens: z.number().int().positive().optional(),
          threshold: z.number().positive().max(1).optional(),
        })
        .optional(),
    }),
    output: z.object({
      baseline: storedEntrySchema.nullable(),
      baselinePool: z.array(storedEntrySchema).optional(),
      references: z.array(storedEntrySchema),
      issues: z.array(z.string()),
    }),
    errors: RunnerErrors,
    handler: async ({ input }) => {
      const { baseline, baselinePool, references, issues } = await storeCall(() =>
        store.resolve(input),
      );
      const result: {
        baseline: StoredEntry | null;
        baselinePool?: StoredEntry[];
        references: StoredEntry[];
        issues: string[];
      } = {
        baseline,
        references: [...references],
        issues: [...issues],
      };
      if (baselinePool) result.baselinePool = [...baselinePool];
      return result;
    },
  });

  const resultsDownload = capability({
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
      ) {
        throw RunnerErrors.INVALID_STORE_INPUT({
          reason: "pathname must name a result.json inside the results/ layout",
        });
      }
      if (!isAbsolute(input.directory))
        throw RunnerErrors.INVALID_STORE_INPUT({ reason: "directory must be absolute" });
      const result = await storeCall(() => store.findResult(input.pathname));
      await mkdir(input.directory, { recursive: true });
      const path = join(input.directory, "result.json");
      await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
      return { path, result };
    },
  });

  return { publish: resultsPublish, resolve: resultsResolve, download: resultsDownload };
}

export function createDefaultResultStore(): ResultStore {
  return createResultStore(createVercelBlobClient(), {
    parseResult: (value) => {
      const parsed = jobResultSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
  });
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
    await requireDocker();
    return { removed: await removeRunnerContainers(input.job ? { job: input.job } : {}) };
  },
});

export function createDefinition(
  jobBackend: JobBackend = new LocalJobBackend(),
  resultStore: ResultStore = createDefaultResultStore(),
) {
  return defineApp({
    name: "eve-bench",
    version: "1.0.0",
    description: "Benchmark capabilities for eve and comparison harnesses.",
    capabilities: {
      datasets: { list: datasetsList, sync: datasetsSync },
      tasks: { list: tasksList },
      trials: { logs: trialsLogs },
      harnesses: { list: harnessesList },
      jobs: createJobCapabilities(jobBackend),
      results: createResultStoreCapabilities(resultStore, jobBackend),
      containers: { clean: containersClean },
    },
  });
}

export const definition = createDefinition();
export const app = createApp(definition);
export default app;

async function datasetIsPresent(
  entry: Awaited<ReturnType<typeof allLocks>>[number],
): Promise<boolean> {
  const dir = datasetDir(join(paths.generatedRoot, "datasets"), entry);
  try {
    await access(join(dir, "resolved.json"));
    return true;
  } catch {
    return false;
  }
}

async function getLock(name: string): Promise<Awaited<ReturnType<typeof lock>>> {
  try {
    return await lock(name);
  } catch (error) {
    if (isMissing(error)) {
      throw RunnerErrors.UNKNOWN_DATASET({ name });
    }
    throw error;
  }
}

async function getTaskSelection(input: Parameters<typeof selectTasks>[0]) {
  try {
    return await selectTasks(input);
  } catch (error) {
    if (isMissing(error)) {
      if (input.cohort) {
        throw RunnerErrors.UNKNOWN_COHORT({ name: input.cohort });
      }
      throw RunnerErrors.UNKNOWN_DATASET({ name: input.dataset ?? "default" });
    }
    if (error instanceof Error && error.message.startsWith("tasks not in ")) {
      throw RunnerErrors.UNKNOWN_TASK({
        name: error.message.slice(error.message.lastIndexOf(":") + 1).trim(),
      });
    }
    throw error;
  }
}

async function requireDocker(): Promise<void> {
  try {
    await assertDockerAvailable();
  } catch (error) {
    throw RunnerErrors.DOCKER_UNAVAILABLE({ cause: error });
  }
}

function jobNotFound(job: string) {
  return RunnerErrors.JOB_NOT_FOUND({ name: job });
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

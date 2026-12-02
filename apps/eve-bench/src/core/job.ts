import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import type { DatasetLock } from "./dataset.ts";
import { assertDockerAvailable, listRunnerContainers, removeRunnerContainers } from "./docker.ts";
import type { Harness, HarnessBundle } from "./harness.ts";
import { summarize, type JobProvenance, type JobResult, type TrialResult } from "./result.ts";
import { scheduleTrials } from "./schedule.ts";
import { subjectEveProvenance, type ResolvedSubjectEve } from "./subject-eve.ts";
import type { Task } from "./task.ts";
import { runTrial, SHARED_GRADERS_DIR } from "./trial.ts";

export interface JobInput {
  readonly name: string;
  readonly dir: string;
  readonly cacheDir: string;
  readonly dataset: DatasetLock;
  readonly tasks: readonly Task[];
  readonly harness: Harness;
  readonly model: string;
  readonly subjectEve?: ResolvedSubjectEve;
  readonly attempts: number;
  readonly concurrency: number;
  readonly nativeBuild: boolean;
  readonly forwardEnv: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly onLog?: (message: string) => void;
  readonly onTrial?: (trial: TrialResult, resumed: boolean) => void;
}

export async function runJob(input: JobInput): Promise<JobResult> {
  const verifiers = await prepareJob(input);
  const bundle = await input.harness.prepare({
    model: input.model,
    cacheDir: input.cacheDir,
    mcpServers: collectMcpServers(input.tasks),
    taskDirs: input.tasks.map((task) => task.dir),
  });
  return executeJob(input, bundle, verifiers);
}

/** Run a job with a bundle prepared by the hosted template. Internal worker API only. */
export async function runPreparedJob(input: JobInput, bundle: HarnessBundle): Promise<JobResult> {
  const verifiers = await prepareJob(input);
  return executeJob(input, bundle, verifiers);
}

async function prepareJob(input: JobInput): Promise<Record<string, string>> {
  const verifiers = await verifierIdentities(input.tasks);
  await assertDockerAvailable();
  const leftovers = await listRunnerContainers({ job: input.name });
  if (leftovers.length > 0) {
    await removeRunnerContainers({ job: input.name });
    for (const container of leftovers) {
      input.onLog?.(`Removed leftover container ${container.name} from job ${input.name}`);
    }
  }
  await mkdir(input.dir, { recursive: true });
  return verifiers;
}

async function executeJob(
  input: JobInput,
  bundle: HarnessBundle,
  verifiers: Record<string, string>,
): Promise<JobResult> {
  const recordedSubjectEve = subjectEveProvenance(input.subjectEve);
  const jobMeta: Record<string, unknown> = {
    job: input.name,
    dataset: {
      name: input.dataset.name,
      version: input.dataset.version,
      commit: datasetRevision(input.dataset),
    },
    harness: input.harness.name,
    model: input.model,
    attempts: input.attempts,
    tasks: input.tasks.map((task) => task.name),
    bundle: bundle.provenance ?? {},
    startedAt: new Date().toISOString(),
  };
  if (recordedSubjectEve) jobMeta.subjectEve = recordedSubjectEve;
  await writeFile(join(input.dir, "job.json"), `${JSON.stringify(jobMeta, null, 2)}\n`);

  const queue = scheduleTrials(input.tasks, input.attempts, input.dataset.name);
  const trials: TrialResult[] = [];
  const workers = Array.from({ length: Math.max(1, input.concurrency) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next || input.signal.aborted) return;
      const dir = join(input.dir, next.task.name, String(next.attempt));
      const existing = await readTrial(dir);
      if (existing) {
        trials.push(existing);
        input.onTrial?.(existing, true);
        continue;
      }
      const trialInput: {
        -readonly [K in keyof Parameters<typeof runTrial>[0]]: Parameters<typeof runTrial>[0][K];
      } = {
        task: next.task,
        attempt: next.attempt,
        harness: input.harness,
        bundle,
        model: input.model,
        forwardEnv: input.forwardEnv,
        job: input.name,
        dir,
        signal: input.signal,
      };
      if (input.subjectEve) trialInput.subjectEve = input.subjectEve;
      const trial = await runTrial(trialInput);
      trials.push(trial);
      input.onTrial?.(trial, false);
    }
  });
  const outcomes = await Promise.allSettled(workers);
  if (input.signal.aborted) await removeRunnerContainers({ job: input.name });
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }

  trials.sort((a, b) => a.task.localeCompare(b.task) || a.attempt - b.attempt);
  const provenance: { -readonly [K in keyof JobProvenance]: JobProvenance[K] } = {
    execution: {
      attempts: input.attempts,
      concurrency: input.concurrency,
      nativeBuild: input.nativeBuild,
    },
    harness: bundle.provenance ?? {},
    harnessSettings: bundle.settings ?? {},
    verifiers,
  };
  if (recordedSubjectEve) provenance.subjectEve = recordedSubjectEve;
  const result: {
    job: string;
    dataset: JobResult["dataset"];
    harness: string;
    contender?: string;
    model: string;
    trials: TrialResult[];
    summary: JobResult["summary"];
    provenance: JobProvenance;
  } = {
    job: input.name,
    dataset: {
      name: input.dataset.name,
      version: input.dataset.version,
      commit: datasetRevision(input.dataset),
    },
    harness: input.harness.name,
    model: input.model,
    trials,
    summary: summarize(trials),
    provenance,
  };
  if (input.harness.contender) result.contender = input.harness.contender;
  await writeFile(join(input.dir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

export function collectMcpServers(tasks: readonly Task[]) {
  return [
    ...new Map(
      tasks.flatMap((task) => task.mcpServers).map((server) => [JSON.stringify(server), server]),
    ).values(),
  ];
}

export async function readJobResult(dir: string): Promise<JobResult> {
  const maxBytes = 32 * 1024 * 1024;
  const file = await open(
    join(dir, "result.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid saved job result");
    // Bound the read itself too: the file can grow after stat.
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maxBytes) throw new Error("Invalid saved job result");
    return JSON.parse(buffer.subarray(0, size).toString("utf8")) as JobResult;
  } finally {
    await file.close();
  }
}

function datasetRevision(dataset: DatasetLock): string {
  return dataset.sources
    .map((source) => (source.kind === "git" ? source.commit : `path:${source.dir}`))
    .join(",");
}

export async function verifierIdentities(
  tasks: readonly (Pick<Task, "name" | "dir"> & {
    readonly environment?: Partial<Pick<Task["environment"], "setupScript" | "dockerfileDir">>;
    readonly verifier?: Partial<Pick<Task["verifier"], "sharedGraders">>;
  })[],
  options: { readonly sharedGradersDir?: string } = {},
): Promise<Record<string, string>> {
  const sharedGradersDir = options.sharedGradersDir ?? SHARED_GRADERS_DIR;
  let sharedGradersHash: string | undefined;
  return Object.fromEntries(
    await Promise.all(
      tasks.map(async (task) => {
        const testsHash = await hashVerifierTree(join(task.dir, "tests"));
        const hasSharedGraders = task.verifier?.sharedGraders === true;
        const hasSetupScript = task.environment?.setupScript !== undefined;
        if (!hasSharedGraders && !hasSetupScript) {
          const hash = createHash("sha256")
            .update("eve-bench-verifier-v3\0")
            .update(testsHash)
            .digest("hex");
          return [task.name, `sha256:${hash}`] as const;
        }
        const hash = createHash("sha256")
          .update("eve-bench-verifier-v4\0")
          .update(`tests\0${testsHash}\0`);
        if (hasSharedGraders) {
          sharedGradersHash ??= await hashVerifierTree(sharedGradersDir);
          hash.update(`graders\0${sharedGradersHash}\0`);
        }
        if (hasSetupScript) {
          const envDir = task.environment?.dockerfileDir ?? join(task.dir, "environment");
          const envHash = await hashVerifierTree(envDir);
          hash.update(`setup\0${envHash}\0`);
          const sharedDir = join(dirname(task.dir), "_shared");
          if (await directoryExists(sharedDir)) {
            const sharedHash = await hashVerifierTree(sharedDir);
            hash.update(`shared\0${sharedHash}\0`);
          }
        }
        return [task.name, `sha256:${hash.digest("hex")}`] as const;
      }),
    ),
  );
}

async function directoryExists(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

async function hashVerifierTree(root: string): Promise<string> {
  const files: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`Verifier tree contains an unsupported entry: ${path}`);
    }
  };
  await visit(root);
  const hash = createHash("sha256");
  for (const file of files) {
    const contentHash = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    hash.update(JSON.stringify([relative(root, file).split(sep).join("/"), contentHash]));
    hash.update("\n");
  }
  return hash.digest("hex");
}

async function readTrial(dir: string): Promise<TrialResult | undefined> {
  try {
    return JSON.parse(await readFile(join(dir, "trial.json"), "utf8")) as TrialResult;
  } catch {
    return undefined;
  }
}

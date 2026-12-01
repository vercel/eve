import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import type { DatasetLock } from "./dataset.ts";
import { assertDockerAvailable, removeRunnerContainers } from "./docker.ts";
import { isDirectory, readRegularFile } from "./fs.ts";
import { compact } from "./object.ts";
import type { Harness, HarnessBundle } from "./harness.ts";
import { datasetIdentity, jobResult, type JobResult, type TrialResult } from "./result.ts";
import { drainQueue, scheduleTrials } from "./schedule.ts";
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
  return executeJob(input, bundle, await prepareJob(input));
}

async function prepareJob(input: JobInput): Promise<Record<string, string>> {
  const verifiers = await verifierIdentities(input.tasks);
  await assertDockerAvailable();
  for (const container of await removeRunnerContainers({ job: input.name })) {
    input.onLog?.(`Removed leftover container ${container.name} from job ${input.name}`);
  }
  await mkdir(input.dir, { recursive: true });
  return verifiers;
}

async function executeJob(
  input: JobInput,
  bundle: HarnessBundle,
  verifiers: Record<string, string>,
): Promise<JobResult> {
  const subjectEve = subjectEveProvenance(input.subjectEve);
  const dataset = datasetIdentity(input.dataset);
  await writeJson(
    join(input.dir, "job.json"),
    compact({
      job: input.name,
      dataset,
      harness: input.harness.name,
      model: input.model,
      attempts: input.attempts,
      tasks: input.tasks.map((task) => task.name),
      bundle: bundle.provenance ?? {},
      startedAt: new Date().toISOString(),
      subjectEve,
    }),
  );

  const queue = scheduleTrials(input.tasks, input.attempts, input.dataset.name);
  const trials: TrialResult[] = [];
  const outcomes = await drainQueue(
    queue,
    Math.max(1, input.concurrency),
    input.signal,
    async (next) => {
      const dir = join(input.dir, next.task.name, String(next.attempt));
      const existing = await readTrial(dir);
      const trial =
        existing ??
        (await runTrial({
          task: next.task,
          attempt: next.attempt,
          harness: input.harness,
          bundle,
          model: input.model,
          forwardEnv: input.forwardEnv,
          job: input.name,
          dir,
          signal: input.signal,
          subjectEve: input.subjectEve,
        }));
      trials.push(trial);
      input.onTrial?.(trial, existing !== undefined);
    },
  );
  if (input.signal.aborted) await removeRunnerContainers({ job: input.name });
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }

  const result = jobResult({
    job: input.name,
    dataset,
    harness: input.harness.name,
    contender: input.harness.contender,
    model: input.model,
    trials,
    provenance: compact({
      execution: {
        attempts: input.attempts,
        concurrency: input.concurrency,
        nativeBuild: input.nativeBuild,
      },
      harness: bundle.provenance ?? {},
      harnessSettings: bundle.settings ?? {},
      verifiers,
      subjectEve,
    }),
  });
  await writeJson(join(input.dir, "result.json"), result);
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
  const bytes = await readRegularFile(join(dir, "result.json"), 32 * 1024 * 1024);
  if (!bytes) throw new Error("Invalid saved job result");
  return JSON.parse(bytes.toString("utf8")) as JobResult;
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
          if (await isDirectory(sharedDir)) {
            const sharedHash = await hashVerifierTree(sharedDir);
            hash.update(`shared\0${sharedHash}\0`);
          }
        }
        return [task.name, `sha256:${hash.digest("hex")}`] as const;
      }),
    ),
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

function writeJson(path: string, value: unknown): Promise<void> {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readTrial(dir: string): Promise<TrialResult | undefined> {
  try {
    return JSON.parse(await readFile(join(dir, "trial.json"), "utf8")) as TrialResult;
  } catch {
    return undefined;
  }
}

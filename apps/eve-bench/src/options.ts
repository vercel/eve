import { statSync } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { datasetTaskNames, readCohort, readDatasetLock, type DatasetLock } from "./core/dataset.ts";
import type { Harness, ReasoningLevel } from "./core/harness.ts";
import { isHarnessName, type HarnessName } from "./core/harness-names.ts";
import { isAllowedEveCanaryUrl } from "./core/subject-eve.ts";
import type { Task } from "./core/task.ts";
import { createClaudeCodeHarness } from "./harnesses/claude-code.ts";
import { createCodexHarness } from "./harnesses/codex.ts";
import { createEveHarness, type EveSource } from "./harnesses/eve/index.ts";
import { createFxHarness } from "./harnesses/fx.ts";
import { createHermesHarness } from "./harnesses/hermes.ts";
import { createOpenCodeHarness } from "./harnesses/opencode/index.ts";
import { createOracleHarness } from "./harnesses/oracle.ts";
import { createCliHarness } from "./harnesses/pi/index.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const paths = {
  packageRoot,
  datasetsRoot: join(packageRoot, "datasets"),
  generatedRoot: join(packageRoot, ".generated"),
} as const;

export interface TaskSelection {
  readonly lock: DatasetLock;
  readonly tasks: readonly string[];
  readonly taskDirs: readonly string[];
}

export async function selectTasks(input: {
  cohort?: string;
  dataset?: string;
  task?: readonly string[];
  taskDir?: readonly string[];
}): Promise<TaskSelection> {
  const localTaskDirs = input.taskDir?.map((dir) => resolve(dir)) ?? [];
  if (localTaskDirs.length > 0 && !input.cohort && !input.dataset && !input.task?.length) {
    return {
      lock: { name: "local", version: "0", sources: [] },
      tasks: [],
      taskDirs: localTaskDirs,
    };
  }

  if (input.cohort) {
    const cohort = await readCohort(join(paths.datasetsRoot, "cohorts", `${input.cohort}.json`));
    const entry = await lock(cohort.dataset);
    const available = datasetTaskNames(entry);
    const outsideDataset = cohort.tasks.filter((task) => !available.includes(task));
    if (outsideDataset.length > 0) {
      throw new Error(
        `cohort tasks not in ${entry.name}@${entry.version}: ${outsideDataset.join(", ")}`,
      );
    }
    const tasks = selectTaskNames(cohort.tasks, input.task, `cohort ${input.cohort}`);
    return { lock: entry, tasks, taskDirs: localTaskDirs };
  }

  const entry = await lock(input.dataset ?? (await defaultDataset()));
  const tasks = selectTaskNames(
    datasetTaskNames(entry),
    input.task,
    `${entry.name}@${entry.version}`,
  );
  return { lock: entry, tasks, taskDirs: localTaskDirs };
}

function selectTaskNames(
  available: readonly string[],
  requested: readonly string[] | undefined,
  selection: string,
): readonly string[] {
  if (!requested?.length) return available;
  const tasks = available.filter((task) => requested.includes(task));
  if (tasks.length !== requested.length) {
    const missing = requested.filter((task) => !tasks.includes(task));
    throw new Error(`tasks not in ${selection}: ${missing.join(", ")}`);
  }
  return tasks;
}

export function jobDir(nameOrPath: string): string {
  return nameOrPath.includes("/")
    ? resolve(nameOrPath)
    : join(paths.generatedRoot, "jobs", nameOrPath);
}

export async function lock(
  identifier: string,
  datasetsRoot: string = paths.datasetsRoot,
): Promise<DatasetLock> {
  const exactPath = join(datasetsRoot, `${identifier}.json`);
  try {
    return await readDatasetLock(exactPath);
  } catch (error) {
    if (!isMissing(error)) throw error;

    const entries = await lockEntries(datasetsRoot);
    const matches = entries.filter((entry) => entry.lock.name === identifier);
    if (matches.length === 1) return matches[0]!.lock;
    if (matches.length > 1) {
      throw new Error(
        `Dataset name "${identifier}" is ambiguous; pass one of these lock identifiers: ${matches.map((entry) => entry.identifier).join(", ")}`,
      );
    }
    throw error;
  }
}

export async function allLocks(): Promise<DatasetLock[]> {
  return (await lockEntries(paths.datasetsRoot)).map((entry) => entry.lock);
}

async function lockEntries(
  datasetsRoot: string,
): Promise<{ readonly identifier: string; readonly lock: DatasetLock }[]> {
  const files = (await readdir(datasetsRoot)).filter((file) => file.endsWith(".json")).sort();
  return Promise.all(
    files.map(async (file) => ({
      identifier: file.slice(0, -".json".length),
      lock: await readDatasetLock(join(datasetsRoot, file)),
    })),
  );
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function defaultJobName(label: string): string {
  const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-").slice(0, 19);
  return `${stamp}-${label.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`;
}

export interface HarnessSelection {
  readonly eve: string;
  readonly agentDir?: string;
  readonly reasoning: ReasoningLevel;
}

interface HarnessSpec {
  readonly create: (selection: HarnessSelection) => Harness;
  readonly credentials: readonly string[];
  readonly modelConvention: string;
}

const gateway = (
  create: HarnessSpec["create"],
  modelConvention = "AI Gateway provider/model, for example openai/... or anthropic/...",
): HarnessSpec => ({ create, credentials: ["AI_GATEWAY_API_KEY"], modelConvention });

/** How each supported harness is constructed, which credentials it needs, and how it names models. */
export const HARNESS_SPECS: Readonly<Record<HarnessName, HarnessSpec>> = {
  eve: gateway(({ eve, agentDir, reasoning }) => {
    if (!agentDir) throw new Error("eve requires --agent pointing to an eve agent directory");
    return createEveHarness({ agentDir: resolve(agentDir), eve: parseEveSource(eve), reasoning });
  }),
  oracle: { create: () => createOracleHarness(), credentials: [], modelConvention: "none" },
  codex: gateway(({ reasoning }) => createCodexHarness({ reasoning })),
  "claude-code": gateway(
    () => createClaudeCodeHarness({}),
    "AI Gateway provider/model, for example anthropic/... or openai/...",
  ),
  opencode: gateway(({ reasoning }) => createOpenCodeHarness({ reasoning })),
  pi: gateway(
    ({ reasoning }) => createCliHarness("pi", { version: "1.7.0", reasoning }),
    "AI Gateway provider/model; pinned pi 1.7.0 with high reasoning",
  ),
  hermes: gateway(() => createHermesHarness()),
  fx: gateway(({ reasoning }) => createFxHarness({ reasoning })),
};

export function selectHarness(name: string, selection: HarnessSelection): Harness {
  if (!isHarnessName(name)) throw new Error(`unknown harness: ${name}`);
  return HARNESS_SPECS[name].create(selection);
}

function parseEveSource(value: string): EveSource {
  if (!value || value === "installed") return { kind: "installed" };
  if (value === "prebuilt") return { kind: "prebuilt" };
  if (isAllowedEveCanaryUrl(value)) return { kind: "release", version: value };
  const path = resolve(value);
  if (value.endsWith(".tgz")) return { kind: "tarball", path };
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    return { kind: "checkout", dir: path };
  }
  return { kind: "release", version: value };
}

export async function selectNativeBuild(tasks: readonly Task[], enabled: boolean): Promise<Task[]> {
  if (!enabled) return [...tasks];
  return Promise.all(
    tasks.map(async (task) => {
      try {
        await access(join(task.environment.dockerfileDir, "Dockerfile"));
      } catch {
        throw new Error(`Task ${task.name} has no Dockerfile for --native-build`);
      }
      return { ...task, environment: { ...task.environment, dockerImage: undefined } };
    }),
  );
}

export function forwardedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "AI_GATEWAY_API_KEY",
    "VERCEL_OIDC_TOKEN",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

async function defaultDataset(): Promise<string> {
  const locks = await allLocks();
  if (locks.length !== 1) {
    throw new Error("pass --dataset or --cohort; multiple datasets are available");
  }
  return `${locks[0]!.name}-${locks[0]!.version}`;
}

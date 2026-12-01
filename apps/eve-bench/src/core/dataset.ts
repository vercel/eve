import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export interface VerifierCorrectionFile {
  readonly sourceSha256: string;
  readonly replacement: string;
}

export interface VerifierCorrection {
  readonly task: string;
  readonly files: Readonly<Record<string, VerifierCorrectionFile>>;
}

interface SourceBase {
  readonly category: string;
  readonly tasks: readonly string[];
  readonly corrections?: readonly VerifierCorrection[];
}

export interface GitDatasetSource extends SourceBase {
  readonly kind: "git";
  readonly url: string;
  readonly commit: string;
}

export interface PathDatasetSource extends SourceBase {
  readonly kind: "path";
  readonly dir: string;
}

export type DatasetSource = GitDatasetSource | PathDatasetSource;

export interface DatasetLock {
  readonly name: string;
  readonly version: string;
  readonly sources: readonly DatasetSource[];
}

export interface Cohort {
  readonly dataset: string;
  readonly description?: string;
  readonly tasks: readonly string[];
}

export interface TaskDirectory {
  readonly name: string;
  readonly dir: string;
  readonly category: string;
}

interface ResolvedTask extends TaskDirectory {
  readonly source: number;
  readonly corrected?: boolean;
}

interface ResolvedDataset {
  readonly name: string;
  readonly version: string;
  readonly lockSha256: string;
  readonly packageSha256?: string;
  readonly sources: readonly Record<string, unknown>[];
  readonly tasks: readonly ResolvedTask[];
  readonly corrections: readonly Record<string, unknown>[];
}

export interface SyncDatasetOptions {
  readonly repoRoot?: string;
}

const syncedRoots = new Map<string, string>();

export async function readDatasetLock(path: string): Promise<DatasetLock> {
  const lock = JSON.parse(await readFile(path, "utf8")) as DatasetLock;
  requireString(path, lock, "name");
  requireString(path, lock, "version");
  if (!Array.isArray(lock.sources) || lock.sources.length === 0)
    throw new Error(`${path}: "sources" must be a non-empty array`);

  const names = new Set<string>();
  for (const [index, source] of lock.sources.entries()) {
    const at = `${path}: sources[${index}]`;
    requireString(at, source, "category");
    if (!Array.isArray(source.tasks) || source.tasks.length === 0)
      throw new Error(`${at}: "tasks" must be a non-empty array`);
    for (const task of source.tasks) {
      if (typeof task !== "string" || task.length === 0)
        throw new Error(`${at}: "tasks" must contain non-empty strings`);
      const name = source.kind === "git" ? gitTaskName(task) : task;
      if (names.has(name)) throw new Error(`${path}: duplicate task "${name}"`);
      names.add(name);
    }
    if ("generator" in source) {
      throw new Error(`${at}: "generator" is unsupported; embed task packages in the dataset`);
    }
    if (source.kind === "git") {
      requireString(at, source, "url");
      requireString(at, source, "commit");
    } else if (source.kind === "path") {
      requireString(at, source, "dir");
    } else {
      throw new Error(
        `${at}: unknown source kind "${String((source as { kind?: unknown }).kind)}"`,
      );
    }
    validateCorrections(at, source.corrections);
  }
  return lock;
}

export async function readCohort(path: string): Promise<Cohort> {
  const cohort = JSON.parse(await readFile(path, "utf8")) as Cohort;
  if (typeof cohort.dataset !== "string" || cohort.dataset.length === 0)
    throw new Error(`${path}: missing "dataset"`);
  if (!Array.isArray(cohort.tasks) || cohort.tasks.length === 0)
    throw new Error(`${path}: "tasks" must be a non-empty array`);
  return cohort;
}

export function datasetDir(root: string, lock: DatasetLock): string {
  return join(root, `${lock.name}-${lock.version}`);
}

/** Resolves every source and records immutable task locations and correction provenance. */
export async function syncDataset(
  root: string,
  lock: DatasetLock,
  options: SyncDatasetOptions = {},
): Promise<string> {
  const dir = datasetDir(root, lock);
  const repoRoot = options.repoRoot ?? packageRoot;
  const packageCache = join(root, "task-packages");
  const packages = new Map<string, string>();
  for (const source of lock.sources) {
    if (source.kind !== "path") continue;
    const sourceDir = resolve(repoRoot, source.dir);
    await Promise.all(
      source.tasks.map(async (name) => {
        const original = join(sourceDir, name);
        const materialized = await materializeTaskDirectory(original, packageCache);
        if (materialized !== original) packages.set(original, materialized);
      }),
    );
  }
  const lockSha256 = sha256(JSON.stringify({ lock }));
  const packageSha256 = packages.size ? sha256(JSON.stringify([...packages].sort())) : undefined;
  const cached = await readResolved(dir);
  const sameLock = cached?.lockSha256 === lockSha256;
  if (sameLock && cached.packageSha256 === packageSha256) {
    syncedRoots.set(lockKey(lock), dir);
    return dir;
  }

  if (!sameLock) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, "sources"), { recursive: true });
  }
  const packageDirs = new Set(packages.values());
  const tasks: ResolvedTask[] = [];
  const sources: Record<string, unknown>[] = [];

  for (const [index, source] of lock.sources.entries()) {
    if (source.kind === "path") {
      const sourceDir = resolve(repoRoot, source.dir);
      await Promise.all(source.tasks.map((name) => access(join(sourceDir, name, "task.toml"))));
      sources.push({ kind: source.kind, dir: source.dir });
      tasks.push(
        ...source.tasks.map((name) => ({
          name,
          dir: packages.get(join(sourceDir, name)) ?? join(sourceDir, name),
          category: source.category,
          source: index,
        })),
      );
      continue;
    }

    const checkout = join(dir, "sources", String(index));
    if (!sameLock) await checkoutGit(checkout, source.url, source.commit, source.tasks);
    sources.push({ kind: source.kind, url: source.url, commit: source.commit });
    tasks.push(
      ...source.tasks.map((path) => ({
        name: gitTaskName(path),
        dir: join(checkout, path),
        category: source.category,
        source: index,
      })),
    );
  }

  const applied: Record<string, unknown>[] = [];
  for (const [sourceIndex, source] of lock.sources.entries()) {
    for (const correction of source.corrections ?? []) {
      const task = tasks.find(
        (candidate) => candidate.source === sourceIndex && candidate.name === correction.task,
      );
      if (!task) throw new Error(`Correction refers to unknown task ${correction.task}`);
      const correctedRoot = join(dir, "corrected", correction.task);
      const correctedDir = packageDirs.has(task.dir)
        ? join(correctedRoot, task.name)
        : correctedRoot;
      await rm(correctedRoot, { recursive: true, force: true });
      await mkdir(dirname(correctedDir), { recursive: true });
      await cp(task.dir, correctedDir, { recursive: true });
      if (correctedDir !== correctedRoot) {
        await cp(join(dirname(task.dir), "_shared"), join(correctedRoot, "_shared"), {
          recursive: true,
        });
      }
      for (const [file, spec] of Object.entries(correction.files)) {
        const actual = sha256(await readFile(join(correctedDir, file)));
        if (actual !== spec.sourceSha256) {
          throw new Error(
            `Unexpected source sha256 for ${correction.task}/${file}: expected ${spec.sourceSha256}, got ${actual}`,
          );
        }
      }
      for (const [file, spec] of Object.entries(correction.files)) {
        const replacement = resolve(repoRoot, spec.replacement);
        await mkdir(dirname(join(correctedDir, file)), { recursive: true });
        await cp(replacement, join(correctedDir, file));
      }
      const taskIndex = tasks.indexOf(task);
      tasks[taskIndex] = { ...task, dir: correctedDir, corrected: true };
      applied.push({ task: correction.task, files: correction.files });
    }
  }

  const resolved: ResolvedDataset = {
    name: lock.name,
    version: lock.version,
    lockSha256,
    packageSha256,
    sources,
    tasks,
    corrections: applied,
  };
  const staged = join(dir, `.resolved-${randomUUID()}.json`);
  try {
    await writeFile(staged, `${JSON.stringify(resolved, null, 2)}\n`);
    await rename(staged, join(dir, "resolved.json"));
  } finally {
    await rm(staged, { force: true });
  }
  syncedRoots.set(lockKey(lock), dir);
  return dir;
}

function isPackageFile(path: string): boolean {
  return basename(path) !== "node_modules" && basename(path) !== ".git";
}

const copyTaskOptions = { recursive: true, filter: isPackageFile } as const;

export async function materializeTaskDirectory(
  dir: string,
  cacheRoot = join(packageRoot, ".generated", "task-packages"),
): Promise<string> {
  const shared = resolve(dirname(dir), "_shared");
  const defaults = join(shared, "task");
  if (!(await directoryExists(defaults))) return dir;

  const hash = createHash("sha256").update(`eve-bench-task-package-v1\0${resolve(dir)}\0`);
  await hashPackageTree(hash.update("shared\0"), shared);
  await hashPackageTree(hash.update("task\0"), dir);
  const destination = resolve(cacheRoot, hash.digest("hex"));
  const name = basename(dir);
  if (!(await directoryExists(destination))) {
    await mkdir(cacheRoot, { recursive: true });
    const temp = await mkdtemp(join(cacheRoot, ".task-"));
    const task = join(temp, name);
    try {
      await cp(shared, join(temp, "_shared"), {
        ...copyTaskOptions,
        filter: (path) => path !== defaults && isPackageFile(path),
      });
      await cp(defaults, task, copyTaskOptions);
      await cp(dir, task, copyTaskOptions);
      await materializeTaskConfig(defaults, dir, task);
      try {
        await rename(temp, destination);
      } catch (error) {
        if (!(await directoryExists(destination))) throw error;
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return join(destination, name);
}

async function materializeTaskConfig(
  defaults: string,
  source: string,
  task: string,
): Promise<void> {
  const { parse, stringify } = await import("smol-toml");
  const defaultsToml = await readFile(join(defaults, "task.toml"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const custom = await readFile(join(source, "task.toml"), "utf8");
  const config = mergeConfig(parse(defaultsToml), parse(custom));
  if (defaultsToml) await writeFile(join(task, "task.toml"), stringify(config));
  const flags = configTable(configTable(config.metadata)?.eve_bench)?.setup_args;
  if (flags === undefined) return;
  if (
    !Array.isArray(flags) ||
    flags.some((flag) => typeof flag !== "string" || /[\r\n\0]/u.test(flag))
  ) {
    throw new Error(
      `${source}/task.toml: metadata.eve_bench.setup_args must be an array of single-line strings`,
    );
  }
  await writeFile(
    join(task, "environment", "setup.args"),
    flags.map((flag) => `${flag}\n`).join(""),
  );
}

function configTable(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype
    ? (value as Record<string, unknown>)
    : undefined;
}

function mergeConfig(
  defaults: Record<string, unknown>,
  custom: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...defaults,
    ...Object.fromEntries(
      Object.entries(custom).map(([key, value]) => {
        const base = configTable(Object.hasOwn(defaults, key) ? defaults[key] : undefined);
        const override = configTable(value);
        return [key, base && override ? mergeConfig(base, override) : value];
      }),
    ),
  };
}

async function hashPackageTree(hash: ReturnType<typeof createHash>, root: string, dir = root) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(dir, entry.name);
    if (!isPackageFile(path)) continue;
    hash.update(`${relative(root, path)}\0`);
    if (entry.isDirectory()) {
      hash.update("directory\0");
      await hashPackageTree(hash, root, path);
    } else if (entry.isFile()) {
      hash.update(`${(await stat(path)).mode}\0${sha256(await readFile(path))}\0`);
    } else {
      throw new Error(`Task package contains an unsupported entry: ${path}`);
    }
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function taskDirs(
  lock: DatasetLock,
  names: readonly string[],
  generatedRoot?: string,
): Promise<TaskDirectory[]>;
export async function taskDirs(dir: string, names: readonly string[]): Promise<string[]>;
export async function taskDirs(
  lockOrDir: DatasetLock | string,
  names: readonly string[],
  generatedRoot?: string,
): Promise<TaskDirectory[] | string[]> {
  if (typeof lockOrDir === "string") {
    const resolved = await readResolved(lockOrDir);
    if (resolved) return selectResolvedTasks(resolved, names).map((task) => task.dir);
    const dirs = names.map((task) => join(lockOrDir, task));
    await Promise.all(dirs.map((task) => access(join(task, "task.toml"))));
    return dirs;
  }

  const dir = generatedRoot
    ? datasetDir(generatedRoot, lockOrDir)
    : (syncedRoots.get(lockKey(lockOrDir)) ??
      datasetDir(join(packageRoot, ".generated/datasets"), lockOrDir));
  const resolved = await readResolved(dir);
  if (!resolved) throw new Error(`${lockOrDir.name}@${lockOrDir.version} is not synced`);
  return selectResolvedTasks(resolved, names).map(({ name, dir: taskDir, category }) => ({
    name,
    dir: taskDir,
    category,
  }));
}

async function checkoutGit(
  dir: string,
  url: string,
  commit: string,
  paths: readonly string[],
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileAsync("git", ["-C", dir, ...args], { maxBuffer: 64 * 1024 * 1024 });
  await git("init", "--quiet");
  await git("remote", "add", "origin", url);
  await git("sparse-checkout", "set", "--cone", ...paths);
  // The action's source token can also read private Git-backed datasets. Scope it
  // to this fetch only; never persist it in the remote URL or .git/config.
  const token = process.env.EVE_BENCH_CALLER_SOURCE_TOKEN;
  const auth =
    token && url.startsWith("https://github.com/")
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        }
      : {};
  const authenticatedGit = (...args: string[]) =>
    execFileAsync("git", ["-C", dir, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...auth },
    });
  await authenticatedGit(
    "fetch",
    "--quiet",
    "--depth",
    "1",
    "--filter=blob:none",
    "origin",
    commit,
  );
  // Blobless checkouts may fetch missing objects while materializing the files.
  await authenticatedGit("checkout", "--quiet", commit);
}

async function readResolved(dir: string): Promise<ResolvedDataset | undefined> {
  try {
    return JSON.parse(await readFile(join(dir, "resolved.json"), "utf8")) as ResolvedDataset;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function selectResolvedTasks(resolved: ResolvedDataset, names: readonly string[]): ResolvedTask[] {
  const byName = new Map(resolved.tasks.map((task) => [task.name, task]));
  return names.map((name) => {
    const task = byName.get(name);
    if (!task) throw new Error(`Task is not in ${resolved.name}@${resolved.version}: ${name}`);
    return task;
  });
}

function validateCorrections(
  path: string,
  corrections: readonly VerifierCorrection[] | undefined,
): void {
  if (corrections === undefined) return;
  if (!Array.isArray(corrections)) throw new Error(`${path}: "corrections" must be an array`);
  for (const [index, correction] of corrections.entries()) {
    const at = `${path}.corrections[${index}]`;
    requireString(at, correction, "task");
    if (
      !correction.files ||
      typeof correction.files !== "object" ||
      Array.isArray(correction.files)
    )
      throw new Error(`${at}: "files" must be an object`);
    for (const [file, spec] of Object.entries(correction.files)) {
      if (file.length === 0) throw new Error(`${at}: correction file path must not be empty`);
      if (!spec || typeof spec !== "object")
        throw new Error(`${at}.files[${JSON.stringify(file)}]: correction must be an object`);
      const fields = spec as Partial<VerifierCorrectionFile>;
      requireString(`${at}.files[${JSON.stringify(file)}]`, fields, "sourceSha256");
      requireString(`${at}.files[${JSON.stringify(file)}]`, fields, "replacement");
    }
  }
}

function requireString<T extends object>(path: string, value: T, key: keyof T): void {
  if (typeof value[key] !== "string" || value[key].length === 0)
    throw new Error(`${path}: missing "${String(key)}"`);
}

/**
 * A git task may live below the repository root (`tasks/<id>`); its identity is the
 * directory name, which is also the short name every trial records.
 */
function gitTaskName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Task names a lock resolves to, in lock order. */
export function datasetTaskNames(lock: DatasetLock): string[] {
  return lock.sources.flatMap((source) =>
    source.kind === "git" ? source.tasks.map(gitTaskName) : [...source.tasks],
  );
}

function lockKey(lock: DatasetLock): string {
  return `${lock.name}\n${lock.version}`;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

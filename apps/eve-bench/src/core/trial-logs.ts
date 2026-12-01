import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { z } from "zod";

import { isDirectory } from "./fs.ts";
import type { JobResult, TrialResult } from "./result.ts";

const MAX_LOG_READ_BYTES = 32 * 1024 * 1024;
const MAX_LISTED_FILES = 2000;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const QUALIFIED_HARNESS =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/u;

export const trialListingSchema = z.object({
  harness: z.string(),
  task: z.string(),
  attempt: z.number().int().positive(),
  status: z.string(),
  error: z.string().nullable(),
});

export const trialLogsSchema = z.object({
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

export type TrialListing = z.infer<typeof trialListingSchema>;
export type TrialLogs = z.infer<typeof trialLogsSchema>;

interface RunHarness {
  readonly harness: string;
  readonly result?: JobResult;
  /** Directories that may hold `<task>/<attempt>` for this harness, most specific first. */
  readonly roots: readonly string[];
}

/** Thrown when a multi-harness run needs an explicit harness to pick one trial. */
export class AmbiguousHarnessError extends Error {
  readonly harnesses: readonly string[];
  constructor(harnesses: readonly string[]) {
    super(`this run has several harnesses (${harnesses.join(", ")}); pass --harness <name>`);
    this.name = "AmbiguousHarnessError";
    this.harnesses = harnesses;
  }
}

/**
 * Harnesses present in a run directory: `jobs/<harness>` results (with local artifacts beside
 * them), sandbox archives under `trials/<harness>`, or a bare job directory. A downloaded workflow
 * run may hold several such artifacts; a harness found in more than one is named
 * `<artifact>/<harness>`.
 */
export async function runHarnesses(run: string): Promise<RunHarness[]> {
  const root = resolve(run);
  if (await isRunArtifact(root)) return discoverHarnesses(root);
  const artifacts: { name: string; harnesses: RunHarness[] }[] = [];
  for (const name of await subdirectories(root)) {
    if (!name.startsWith(".") && (await isRunArtifact(join(root, name)))) {
      artifacts.push({ name, harnesses: await discoverHarnesses(join(root, name)) });
    }
  }
  if (artifacts.length === 0) return discoverHarnesses(root);
  const counts = new Map<string, number>();
  for (const { harness } of artifacts.flatMap((artifact) => artifact.harnesses)) {
    counts.set(harness, (counts.get(harness) ?? 0) + 1);
  }
  return artifacts.flatMap((artifact) =>
    artifact.harnesses.map((entry) =>
      (counts.get(entry.harness) ?? 0) > 1
        ? { ...entry, harness: `${artifact.name}/${entry.harness}` }
        : entry,
    ),
  );
}

export async function listTrials(run: string, harness?: string): Promise<TrialListing[]> {
  const listing = new Map<string, TrialListing>();
  for (const entry of await runHarnesses(run)) {
    if (harness && entry.harness !== harness) continue;
    const add = (task: string, attempt: number, measured?: TrialResult) => {
      const key = `${entry.harness}/${task}#${attempt}`;
      if (measured || !listing.has(key)) {
        listing.set(key, {
          harness: entry.harness,
          task,
          attempt,
          status: measured ? trialStatus(measured) : "logs-only",
          error: measured?.error ?? null,
        });
      }
    };
    for (const trial of entry.result?.trials ?? []) add(trial.task, trial.attempt, trial);
    for (const root of entry.roots) {
      for (const { task, attempt } of await listTrialDirs(root)) add(task, attempt);
    }
  }
  return [...listing.values()];
}

export async function readTrialLogs(
  run: string,
  task: string,
  attempt = 1,
  tail = 60,
  harness?: string,
): Promise<TrialLogs | undefined> {
  if (!PLAIN_NAME.test(task)) throw new Error("task must be a plain task name");
  if (harness !== undefined && !QUALIFIED_HARNESS.test(harness)) {
    throw new Error(
      "harness must be a plain harness name, optionally prefixed by an artifact name",
    );
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error("attempt must be a positive integer");
  }
  const all = await runHarnesses(run);
  if (!harness && all.length > 1)
    throw new AmbiguousHarnessError(all.map((entry) => entry.harness));
  const entry = harness ? all.find((known) => known.harness === harness) : all[0];
  if (!entry) return undefined;
  const measured = entry.result?.trials.find(
    (trial) => trial.task === task && trial.attempt === attempt,
  );
  let directory: string | undefined;
  for (const root of entry.roots) {
    if (await isDirectory(join(root, task, String(attempt)))) {
      directory = join(root, task, String(attempt));
      break;
    }
  }
  if (!directory && !measured) return undefined;
  return {
    trial: {
      harness: entry.harness,
      task,
      attempt,
      directory: directory ? relative(resolve(run), directory).split(sep).join("/") : "",
    },
    status: measured ? trialStatus(measured) : "logs-only",
    error: measured?.error ?? null,
    ...(directory
      ? {
          phase: (await readText(join(directory, "phase"), 20))?.join("\n").trim() ?? null,
          files: await listFiles(directory),
          agentTail: (await readText(join(directory, "agent.log"), tail)) ?? [],
          failures: await collectFailures(directory),
          verifierTail: (await readText(join(directory, "verifier.log"), tail)) ?? [],
        }
      : { phase: null, files: [], agentTail: [], failures: [], verifierTail: [] }),
  };
}

async function discoverHarnesses(root: string): Promise<RunHarness[]> {
  const found = new Map<string, { result?: JobResult; roots: string[] }>();
  const add = (harness: string, dir: string, result?: JobResult) => {
    const entry = found.get(harness) ?? { roots: [] };
    entry.result ??= result;
    if (!entry.roots.includes(dir)) entry.roots.push(dir);
    found.set(harness, entry);
  };
  const order: string[] = [];
  for (const name of await subdirectories(join(root, "jobs"))) {
    if (name === "baselines" || name === "references" || !PLAIN_NAME.test(name)) continue;
    const result = await readResult(join(root, "jobs", name));
    if (result) {
      add(result.harness, join(root, "jobs", name), result);
      order.push(result.harness);
    }
  }
  for (const name of await subdirectories(join(root, "trials"))) {
    if (PLAIN_NAME.test(name) && (await listTrialDirs(join(root, "trials", name))).length > 0) {
      add(name, join(root, "trials", name));
    }
  }
  if (found.size === 0) {
    const bare = await readResult(root);
    if (bare || (await listTrialDirs(root)).length > 0) add(bare?.harness ?? "job", root, bare);
  }
  const rank = (harness: string) =>
    order.includes(harness) ? order.indexOf(harness) : order.length;
  const isArchive = (dir: string) => Number(dir.includes(`${sep}trials${sep}`));
  return [...found]
    .map(([harness, entry]) => ({
      harness,
      result: entry.result,
      roots: [...entry.roots].sort((a, b) => isArchive(b) - isArchive(a)),
    }))
    .sort((a, b) => rank(a.harness) - rank(b.harness) || a.harness.localeCompare(b.harness));
}

function trialStatus(trial: TrialResult): string {
  if (!Number.isFinite(trial.reward)) return "incomplete";
  if (trial.agent.status !== "completed") return `agent-${trial.agent.status}`;
  if (trial.verifier.status !== "completed") return `verifier-${trial.verifier.status}`;
  return trial.reward === 1 ? "resolved" : "unresolved";
}

async function isRunArtifact(dir: string): Promise<boolean> {
  return (await isDirectory(join(dir, "jobs"))) || (await isDirectory(join(dir, "trials")));
}

async function readResult(dir: string): Promise<JobResult | undefined> {
  const parsed = parseJson(await readText(join(dir, "result.json"), Number.POSITIVE_INFINITY)) as
    | JobResult
    | undefined;
  return Array.isArray(parsed?.trials) && typeof parsed.harness === "string" ? parsed : undefined;
}

async function collectFailures(directory: string): Promise<{ type: string; message: string }[]> {
  const failures: { type: string; message: string }[] = [];
  const events = await readText(
    join(directory, "agent", "events.ndjson"),
    Number.POSITIVE_INFINITY,
  );
  for (const line of events ?? []) {
    const event = parseJson(line.trim() ? [line] : undefined) as
      | Record<string, unknown>
      | undefined;
    if (event?.type === "turn.failed" || event?.type === "session.failed") {
      failures.push({ type: event.type, message: describe(event.error ?? event.message ?? event) });
    }
  }
  const result = await readText(join(directory, "agent", "result.json"), Number.POSITIVE_INFINITY);
  if (result) {
    const parsed = parseJson(result) as Record<string, unknown> | undefined;
    const failure = parsed
      ? (parsed.failure ?? parsed.error)
      : "agent/result.json is not valid JSON";
    if (failure) failures.push({ type: "agent.result", message: describe(failure) });
  }
  return failures.slice(0, 50);
}

function parseJson(lines: readonly string[] | undefined): unknown {
  if (!lines) return undefined;
  try {
    return JSON.parse(lines.join("\n"));
  } catch {
    return undefined;
  }
}

function describe(value: unknown): string {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = record.message ?? record.error ?? record.reason;
    return (typeof message === "string" ? message : JSON.stringify(value)).slice(0, 500);
  }
  return String(value).slice(0, 500);
}

async function subdirectories(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function listTrialDirs(root: string): Promise<{ task: string; attempt: number }[]> {
  const found: { task: string; attempt: number }[] = [];
  for (const task of await subdirectories(root)) {
    for (const attempt of await subdirectories(join(root, task))) {
      if (/^\d+$/u.test(attempt)) found.push({ task, attempt: Number(attempt) });
    }
  }
  return found;
}

async function listFiles(directory: string): Promise<{ path: string; bytes: number }[]> {
  const files: { path: string; bytes: number }[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_LISTED_FILES) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const info = await stat(path).catch(() => undefined);
        if (info)
          files.push({ path: relative(directory, path).split(sep).join("/"), bytes: info.size });
      }
    }
  };
  await visit(directory);
  return files;
}

/** Bounded read of a regular file (no symlinks, at most MAX_LOG_READ_BYTES), returning its last `tail` lines. */
async function readText(path: string, tail: number): Promise<string[] | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile()) return undefined;
    const size = Math.min(info.size, MAX_LOG_READ_BYTES);
    const start = info.size - size;
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const { bytesRead } = await file.read(buffer, read, size - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split(/\r?\n/u);
    if (start > 0) lines.shift();
    if (lines.at(-1) === "") lines.pop();
    return Number.isFinite(tail) ? lines.slice(-tail) : lines;
  } finally {
    await file.close();
  }
}

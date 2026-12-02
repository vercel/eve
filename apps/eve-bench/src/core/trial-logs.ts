import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import type { JobResult, TrialResult } from "./result.ts";

export const MAX_LOG_READ_BYTES = 32 * 1024 * 1024;
const MAX_LISTED_FILES = 2000;

export interface TrialLogs {
  readonly trial: {
    readonly harness: string;
    readonly task: string;
    readonly attempt: number;
    readonly directory: string;
  };
  readonly status: string;
  readonly error: string | null;
  readonly phase: string | null;
  readonly files: readonly { readonly path: string; readonly bytes: number }[];
  readonly agentTail: readonly string[];
  readonly failures: readonly { readonly type: string; readonly message: string }[];
  readonly verifierTail: readonly string[];
}

export interface TrialListing {
  readonly harness: string;
  readonly task: string;
  readonly attempt: number;
  readonly status: string;
  readonly error: string | null;
}

interface RunHarness {
  readonly harness: string;
  readonly result?: JobResult;
  /** Directories that may hold `<task>/<attempt>` for this harness, most specific first. */
  readonly roots: readonly string[];
}

const plainName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Harnesses present in a run directory: `jobs/<harness>` results (with local artifacts beside
 * them), sandbox archives under `trials/<harness>`, or a bare job directory.
 */
export async function runHarnesses(run: string): Promise<RunHarness[]> {
  const root = resolve(run);
  if ((await isDirectory(join(root, "jobs"))) || (await isDirectory(join(root, "trials"))))
    return discoverHarnesses(root);
  // A downloaded workflow run may hold several artifacts, each in its own directory.
  const artifacts: { name: string; harnesses: RunHarness[] }[] = [];
  for (const name of await subdirectories(root)) {
    if (name.startsWith(".")) continue;
    const dir = join(root, name);
    if (!(await isDirectory(join(dir, "jobs"))) && !(await isDirectory(join(dir, "trials"))))
      continue;
    artifacts.push({ name, harnesses: await discoverHarnesses(dir) });
  }
  if (artifacts.length === 0) return discoverHarnesses(root);
  const counts = new Map<string, number>();
  for (const artifact of artifacts)
    for (const entry of artifact.harnesses)
      counts.set(entry.harness, (counts.get(entry.harness) ?? 0) + 1);
  // The same harness in two artifacts stays addressable as <artifact>/<harness>.
  return artifacts.flatMap((artifact) =>
    artifact.harnesses.map((entry) =>
      (counts.get(entry.harness) ?? 0) > 1
        ? { ...entry, harness: `${artifact.name}/${entry.harness}` }
        : entry,
    ),
  );
}

async function discoverHarnesses(root: string): Promise<RunHarness[]> {
  const found = new Map<string, { result?: JobResult; roots: string[] }>();
  const add = (harness: string, dir: string, result?: JobResult) => {
    const entry = found.get(harness) ?? { roots: [] };
    if (result && !entry.result) entry.result = result;
    if (!entry.roots.includes(dir)) entry.roots.push(dir);
    found.set(harness, entry);
  };
  // The harness comes from result.json, not the directory name; baselines and references are not live runs.
  const order: string[] = [];
  for (const name of await subdirectories(join(root, "jobs"))) {
    if (name === "baselines" || name === "references" || !plainName.test(name)) continue;
    const result = await readResult(join(root, "jobs", name));
    if (result) {
      add(result.harness, join(root, "jobs", name), result);
      order.push(result.harness);
    }
  }
  for (const name of await subdirectories(join(root, "trials"))) {
    if (plainName.test(name) && (await listTrialDirs(join(root, "trials", name))).length > 0)
      add(name, join(root, "trials", name));
  }
  if (found.size === 0) {
    const bare = await readResult(root);
    if (bare || (await listTrialDirs(root)).length > 0) add(bare?.harness ?? "job", root, bare);
  }
  // Archives are the complete per-trial capture; local job copies come second.
  return [...found]
    .map(([harness, entry]) => ({
      harness,
      result: entry.result,
      roots: [...entry.roots].sort(
        (a, b) =>
          Number(b.includes(`${sep}trials${sep}`)) - Number(a.includes(`${sep}trials${sep}`)),
      ),
    }))
    .sort(
      (a, b) =>
        rank(order, a.harness) - rank(order, b.harness) || a.harness.localeCompare(b.harness),
    );
}

function rank(order: readonly string[], harness: string): number {
  const index = order.indexOf(harness);
  return index === -1 ? order.length : index;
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

export async function listTrials(run: string, harness?: string): Promise<TrialListing[]> {
  const listing = new Map<string, TrialListing>();
  for (const entry of await runHarnesses(run)) {
    if (harness && entry.harness !== harness) continue;
    for (const trial of entry.result?.trials ?? []) {
      listing.set(`${entry.harness}/${trial.task}#${trial.attempt}`, {
        harness: entry.harness,
        task: trial.task,
        attempt: trial.attempt,
        status: trialStatus(trial),
        error: trial.error ?? null,
      });
    }
    for (const root of entry.roots) {
      for (const { task, attempt } of await listTrialDirs(root)) {
        const key = `${entry.harness}/${task}#${attempt}`;
        if (!listing.has(key))
          listing.set(key, {
            harness: entry.harness,
            task,
            attempt,
            status: "logs-only",
            error: null,
          });
      }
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
  if (!plainName.test(task)) throw new Error("task must be a plain task name");
  if (
    harness !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/u.test(harness)
  )
    throw new Error(
      "harness must be a plain harness name, optionally prefixed by an artifact name",
    );
  if (!Number.isInteger(attempt) || attempt < 1)
    throw new Error("attempt must be a positive integer");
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
    const dir = join(root, task, String(attempt));
    if (await isDirectory(dir)) {
      directory = dir;
      break;
    }
  }
  const present = directory !== undefined;
  if (!present && !measured) return undefined;
  const base = resolve(run);
  const files = present ? await listFiles(directory!) : [];
  const phase = present
    ? ((await readText(join(directory!, "phase"), 20))?.join("\n").trim() ?? null)
    : null;
  const agentTail = present ? ((await readText(join(directory!, "agent.log"), tail)) ?? []) : [];
  const verifierTail = present
    ? ((await readText(join(directory!, "verifier.log"), tail)) ?? [])
    : [];
  const failures = present ? await collectFailures(directory!) : [];
  return {
    trial: {
      harness: entry.harness,
      task,
      attempt,
      directory: present ? relative(base, directory!).split(sep).join("/") : "",
    },
    status: measured ? trialStatus(measured) : "logs-only",
    error: measured?.error ?? null,
    phase,
    files,
    agentTail,
    failures,
    verifierTail,
  };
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

export function trialStatus(trial: TrialResult): string {
  if (!Number.isFinite(trial.reward)) return "incomplete";
  if (trial.agent.status !== "completed") return `agent-${trial.agent.status}`;
  if (trial.verifier.status !== "completed") return `verifier-${trial.verifier.status}`;
  return trial.reward === 1 ? "resolved" : "unresolved";
}

async function readResult(dir: string): Promise<JobResult | undefined> {
  const lines = await readText(join(dir, "result.json"), Number.POSITIVE_INFINITY);
  if (!lines) return undefined;
  try {
    const parsed = JSON.parse(lines.join("\n")) as JobResult;
    return Array.isArray(parsed?.trials) && typeof parsed.harness === "string" ? parsed : undefined;
  } catch {
    // A malformed result only removes the measured status; logs stay readable.
    return undefined;
  }
}

async function collectFailures(directory: string): Promise<{ type: string; message: string }[]> {
  const failures: { type: string; message: string }[] = [];
  const events = await readText(
    join(directory, "agent", "events.ndjson"),
    Number.POSITIVE_INFINITY,
  );
  for (const line of events ?? []) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "turn.failed" || type === "session.failed")
      failures.push({ type, message: describe(event.error ?? event.message ?? event) });
  }
  const result = await readText(join(directory, "agent", "result.json"), Number.POSITIVE_INFINITY);
  if (result) {
    try {
      const parsed = JSON.parse(result.join("\n")) as Record<string, unknown>;
      const failure = parsed.failure ?? parsed.error;
      if (failure) failures.push({ type: "agent.result", message: describe(failure) });
    } catch {
      failures.push({ type: "agent.result", message: "agent/result.json is not valid JSON" });
    }
  }
  return failures.slice(0, 50);
}

function describe(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 500);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = record.message ?? record.error ?? record.reason;
    if (typeof message === "string") return message.slice(0, 500);
    return JSON.stringify(value).slice(0, 500);
  }
  return String(value).slice(0, 500);
}

async function listTrialDirs(root: string): Promise<{ task: string; attempt: number }[]> {
  const found: { task: string; attempt: number }[] = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let attempts;
    try {
      attempts = await readdir(join(root, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const attempt of attempts) {
      if (attempt.isDirectory() && /^\d+$/u.test(attempt.name))
        found.push({ task: entry.name, attempt: Number(attempt.name) });
    }
  }
  return found;
}

async function listFiles(directory: string): Promise<{ path: string; bytes: number }[]> {
  const files: { path: string; bytes: number }[] = [];
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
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

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Bounded read of a regular file (no symlinks, at most MAX_LOG_READ_BYTES), returning its last `tail` lines. */
export async function readText(path: string, tail: number): Promise<string[] | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return undefined;
    const size = Math.min(info.size, MAX_LOG_READ_BYTES);
    // Read only the tail when the file exceeds the cap; a partial first line is dropped below.
    const start = info.size > MAX_LOG_READ_BYTES ? info.size - MAX_LOG_READ_BYTES : 0;
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const { bytesRead } = await file.read(buffer, read, size - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    let lines = buffer.subarray(0, read).toString("utf8").split(/\r?\n/u);
    if (start > 0) lines = lines.slice(1);
    if (lines.at(-1) === "") lines.pop();
    return Number.isFinite(tail) ? lines.slice(-tail) : lines;
  } finally {
    await file.close();
  }
}

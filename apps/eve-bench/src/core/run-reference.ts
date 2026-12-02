import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const COMPLETE_MARKER = ".complete";

export interface RunReference {
  readonly owner: string;
  readonly repo: string;
  readonly id: string;
  readonly url: string;
  /** Optional artifact-name filter; part of the cache key. */
  readonly artifact?: string;
}

/**
 * `https://github.com/<owner>/<repo>/actions/runs/<id>`, optionally followed by
 * `/attempts/<n>` or `/job/<id>` (ignored). Anything else is not a run reference.
 */
export function parseRunUrl(value: string): RunReference | null {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/actions\/runs\/(\d{1,20})(?:\/attempts\/\d+|\/job\/\d+)?\/?$/u.exec(
      value.trim(),
    );
  if (!match) return null;
  const [, owner, repo, id] = match;
  return {
    owner: owner!,
    repo: repo!,
    id: id!,
    url: `https://github.com/${owner}/${repo}/actions/runs/${id}`,
  };
}

export function runCacheDir(reference: RunReference, env: NodeJS.ProcessEnv = process.env): string {
  const root =
    env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim()
      ? env.XDG_CACHE_HOME
      : join(homedir(), ".cache");
  return join(
    root,
    "eve-bench",
    "runs",
    `${reference.owner}~${reference.repo}~${reference.id}${reference.artifact ? `~${reference.artifact}` : ""}`,
  );
}

export type RunDownloader = (
  reference: RunReference,
  destination: string,
  artifact?: string,
) => Promise<void>;

export class RunDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunDownloadError";
  }
}

/** `gh run download`, args only (no shell); failures map to precise, actionable errors. */
export const downloadRunArtifacts: RunDownloader = async (reference, destination, artifact) => {
  const needGh = () =>
    new RunDownloadError(
      `Install the GitHub CLI and run \`gh auth login\` with read access to ${reference.owner}/${reference.repo}; logs come from the run's workflow artifact.`,
    );
  try {
    await execFileAsync(
      "gh",
      [
        "run",
        "download",
        reference.id,
        "-R",
        `${reference.owner}/${reference.repo}`,
        "-D",
        destination,
        ...(artifact ? ["-n", artifact] : []),
      ],
      { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const stderr = String(failure.stderr ?? "");
    if (failure.code === "ENOENT") throw needGh();
    if (
      /not logged in|authentication|gh auth login|HTTP 401|HTTP 403|HTTP 404|Could not resolve to a Repository/iu.test(
        stderr,
      )
    )
      throw needGh();
    if (/no (valid )?artifacts? found|no artifacts/iu.test(stderr)) {
      throw new RunDownloadError(
        `Run ${reference.id} has no benchmark artifact (it may still be running, or artifacts expired).`,
      );
    }
    if (failure.killed)
      throw new RunDownloadError(
        `Downloading run ${reference.id} timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s.`,
      );
    throw new RunDownloadError(
      `gh run download failed for run ${reference.id}: ${stderr.trim().split("\n")[0] ?? "unknown error"}`,
    );
  }
};

/**
 * Turns a `run` argument into a local directory: run URLs are downloaded once into the cache
 * (temp dir, then rename, with a completion marker); anything else is used as a path.
 */
export async function resolveRunDirectory(
  run: string,
  options: {
    readonly artifact?: string;
    readonly download?: RunDownloader;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ directory: string; reference: RunReference | null; cached: boolean }> {
  const parsed = parseRunUrl(run);
  if (!parsed) {
    if (options.artifact)
      throw new RunDownloadError("--artifact only applies to a GitHub Actions run URL");
    return { directory: resolve(run), reference: null, cached: false };
  }
  const reference: { -readonly [K in keyof RunReference]: RunReference[K] } = { ...parsed };
  if (options.artifact) reference.artifact = options.artifact;
  const cache = runCacheDir(reference, options.env);
  if (await exists(join(cache, COMPLETE_MARKER)))
    return { directory: cache, reference, cached: true };
  await rm(cache, { recursive: true, force: true });
  await mkdir(dirname(cache), { recursive: true });
  const partial = await mkdtemp(`${cache}.partial-`);
  try {
    await (options.download ?? downloadRunArtifacts)(reference, partial, options.artifact);
    if ((await readdir(partial)).length === 0) {
      throw new RunDownloadError(
        `Run ${reference.id} has no benchmark artifact (it may still be running, or artifacts expired).`,
      );
    }
    await writeFile(join(partial, COMPLETE_MARKER), `${new Date().toISOString()}\n`);
    await rename(partial, cache);
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
  return { directory: cache, reference, cached: false };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

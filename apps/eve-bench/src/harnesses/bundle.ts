import { execFile } from "node:child_process";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

/** The Linux Node release every harness bundles for its runners and supervisors. */
export const NODE_VERSION = "24.19.0";

/** The container architectures every bundle is prepared for; the runner picks one after upload. */
export const ARCHES = ["x64", "arm64"] as const;
export type Arch = (typeof ARCHES)[number];

export type HashInput = string | Uint8Array | { readonly dir: string } | { readonly file: string };

const BUNDLE_LOCK_POLL_MS = 50;
const BUNDLE_LOCK_TIMEOUT_MS = 20 * 60 * 1000;

export async function buildBundle(
  cacheDir: string,
  key: string,
  build: (dir: string) => Promise<void>,
): Promise<string> {
  const bundlesDir = join(cacheDir, "bundles");
  const bundleDir = join(bundlesDir, key);
  const complete = join(bundleDir, ".complete");
  if (await exists(complete)) return bundleDir;

  await mkdir(bundlesDir, { recursive: true });
  const lock = `${bundleDir}.lock`;
  const startedAt = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) throw error;
      if (await exists(complete)) return bundleDir;
      if (Date.now() - startedAt >= BUNDLE_LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for bundle build lock: ${key}`);
      }
      await new Promise((resolve) => setTimeout(resolve, BUNDLE_LOCK_POLL_MS));
    }
  }
  let completed = false;
  try {
    if (await exists(complete)) return bundleDir;
    await rm(bundleDir, { recursive: true, force: true });
    await mkdir(bundleDir, { recursive: true });
    await build(bundleDir);
    await writeFile(complete, "ready\n");
    completed = true;
    return bundleDir;
  } finally {
    if (!completed && !(await exists(complete))) {
      await rm(bundleDir, { recursive: true, force: true });
    }
    await rm(lock, { recursive: true, force: true });
  }
}

export async function hashInputs(...inputs: readonly HashInput[]): Promise<string> {
  const hash = createHash("sha256");
  for (const input of inputs) {
    if (typeof input === "string" || input instanceof Uint8Array) {
      hash.update(input);
    } else if ("file" in input) {
      await hashFile(hash, input.file);
    } else {
      for (const file of await listFiles(input.dir)) {
        hash.update(file);
        await hashFile(hash, join(input.dir, file));
      }
    }
  }
  return hash.digest("hex");
}

export async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(join(dir, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files;
}

export async function hashFile(hash: Hash, path: string): Promise<void> {
  for await (const chunk of createReadStream(path)) hash.update(chunk);
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  await hashFile(hash, path);
  return hash.digest("hex");
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Runs `fn` for every architecture, keyed by architecture. */
export async function perArch<T>(fn: (arch: Arch) => Promise<T>): Promise<Record<Arch, T>> {
  const values = await Promise.all(ARCHES.map(fn));
  return { x64: values[0]!, arm64: values[1]! };
}

/** Bounds on one download: no redirects, a deadline over the whole transfer, and a body size cap. */
export interface DownloadLimits {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

async function download(url: string, limits?: DownloadLimits): Promise<Buffer> {
  const response = await fetch(
    url,
    limits && { signal: AbortSignal.timeout(limits.timeoutMs), redirect: "error" },
  );
  if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status}`);
  if (!limits) return Buffer.from(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limits.maxBytes)
      throw new Error(`Download exceeds ${limits.maxBytes} bytes: ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Downloads `url` to `path` and fails unless its SHA-256 is `expected`; `name` labels the mismatch. */
export async function downloadVerified(
  url: string,
  path: string,
  expected: string,
  name: string,
  limits?: DownloadLimits,
): Promise<void> {
  await writeFile(path, await download(url, limits));
  const actual = await fileSha256(path);
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${name}: expected ${expected}, received ${actual}`);
  }
}

/**
 * Ensures `dir` holds `binary`, building it with `build` in a sibling directory first. Concurrent
 * builds share the cache, so a directory another build published first is kept, never removed while
 * a third build may be copying from it; only one without the binary, left by an interrupted build,
 * is replaced.
 */
export async function ensureTool(
  dir: string,
  binary: string,
  build: (building: string) => Promise<void>,
): Promise<void> {
  if (await exists(join(dir, binary))) return;
  const building = `${dir}.${process.pid}.${randomUUID()}.building`;
  try {
    await mkdir(building, { recursive: true });
    await build(building);
    await chmod(join(building, binary), 0o755);
    try {
      await rename(building, dir);
      return;
    } catch (error) {
      if (await exists(join(dir, binary))) return;
      if (!(await exists(dir))) throw error;
    }
    await rm(dir, { recursive: true, force: true });
    await rename(building, dir);
  } finally {
    await rm(building, { recursive: true, force: true });
  }
}

/** Downloads a checksum-pinned archive and extracts it into `building` with `tar <mode> ... <args>`. */
export async function extractVerified(
  building: string,
  download: {
    readonly url: string;
    readonly sha256: string;
    readonly name: string;
    readonly limits?: DownloadLimits;
  },
  mode: "-xJf" | "-xzf",
  args: readonly string[],
): Promise<void> {
  const archive = `${building}.${randomUUID()}.download`;
  try {
    await downloadVerified(download.url, archive, download.sha256, download.name, download.limits);
    await execFileAsync("tar", [mode, archive, "-C", building, ...args]);
  } finally {
    await rm(archive, { force: true });
  }
}

/** Bounds on the SHASUMS256.txt and archive downloads of the Node runtime. */
export interface NodeDownloadLimits {
  readonly shasums: DownloadLimits;
  readonly archive: DownloadLimits;
}

export async function ensureNodeRuntime(
  cacheDir: string,
  version = NODE_VERSION,
  limits?: NodeDownloadLimits,
): Promise<Record<Arch, string>> {
  const nodeDir = join(cacheDir, `node-v${version}`);
  const runtimes = { x64: join(nodeDir, "x64"), arm64: join(nodeDir, "arm64") };
  if (
    (await Promise.all(ARCHES.map((arch) => exists(join(runtimes[arch], "node"))))).every(Boolean)
  )
    return runtimes;
  const sha256 = await nodeArchiveSha256(cacheDir, version, limits?.shasums);
  await perArch((arch) => {
    const name = `node-v${version}-linux-${arch}`;
    const download = {
      url: `https://nodejs.org/dist/v${version}/${name}.tar.xz`,
      sha256: sha256[arch],
      name: `${name}.tar.xz`,
      limits: limits?.archive,
    };
    return ensureTool(runtimes[arch], "node", (building) =>
      extractVerified(building, download, "-xJf", ["--strip-components=2", `${name}/bin/node`]),
    );
  });
  return runtimes;
}

/** The SHA-256 nodejs.org publishes for each architecture's Node archive. */
export async function nodeArchiveSha256(
  cacheDir: string,
  version = NODE_VERSION,
  limits?: DownloadLimits,
): Promise<Record<Arch, string>> {
  const nodeDir = join(cacheDir, `node-v${version}`);
  await mkdir(nodeDir, { recursive: true });
  const shasums = parseShasums(await ensureShasums(nodeDir, version, limits));
  return perArch(async (arch) => {
    const filename = `node-v${version}-linux-${arch}.tar.xz`;
    const sha256 = shasums.get(filename);
    if (!sha256) throw new Error(`${filename} is missing from Node v${version} SHASUMS256.txt`);
    return sha256;
  });
}

export function parseShasums(contents: string): ReadonlyMap<string, string> {
  const shasums = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match) shasums.set(match[2]!, match[1]!.toLowerCase());
  }
  return shasums;
}

async function ensureShasums(
  nodeDir: string,
  version: string,
  limits?: DownloadLimits,
): Promise<string> {
  const path = join(nodeDir, "SHASUMS256.txt");
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
  }
  const contents = (
    await download(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`, limits)
  ).toString("utf8");
  const temporary = `${path}.${process.pid}.${randomUUID()}.building`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return contents;
}

/** Per-architecture bundles `<name>-linux-<arch>` holding the bundled Node plus what `build` adds. */
export async function nodeArchBundles(
  cacheDir: string,
  name: string,
  build: (dir: string, arch: Arch) => Promise<void> = async () => {},
): Promise<Record<Arch, string>> {
  const node = await ensureNodeRuntime(cacheDir);
  return perArch((arch) =>
    buildBundle(cacheDir, `${name}-linux-${arch}`, async (dir) => {
      await build(dir, arch);
      await cp(join(node[arch], "node"), join(dir, "node"));
    }),
  );
}

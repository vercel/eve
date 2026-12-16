import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ARCHES = ["x64", "arm64"] as const;

export type NodeRuntimeArch = (typeof ARCHES)[number];

/** Node.js release bundled into benchmark task containers; 26.x Linux binaries dynamically link libatomic.so.1, which minimal task images omit. */
export const NODE_VERSION = "24.19.0";

export async function ensureNodeRuntime(
  cacheDir: string,
): Promise<Record<NodeRuntimeArch, string>> {
  const nodeDir = join(cacheDir, `node-v${NODE_VERSION}`);
  const runtimes = Object.fromEntries(ARCHES.map((arch) => [arch, join(nodeDir, arch)])) as Record<
    NodeRuntimeArch,
    string
  >;
  if (
    (await Promise.all(ARCHES.map((arch) => exists(join(runtimes[arch], "node"))))).every(Boolean)
  ) {
    return runtimes;
  }

  await mkdir(nodeDir, { recursive: true });
  const shasums = parseShasums(await ensureShasums(nodeDir));
  await Promise.all(ARCHES.map((arch) => ensureNode(nodeDir, arch, shasums)));
  return runtimes;
}

export function parseShasums(contents: string): ReadonlyMap<string, string> {
  const shasums = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    const checksum = match?.[1];
    const filename = match?.[2];
    if (checksum && filename) shasums.set(filename, checksum.toLowerCase());
  }
  return shasums;
}

async function ensureShasums(nodeDir: string): Promise<string> {
  const path = join(nodeDir, "SHASUMS256.txt");
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const url = `https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`;
  const contents = (await download(url, 1024 * 1024)).toString("utf8");
  const temporary = `${path}.${process.pid}.${randomUUID()}.building`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return contents;
}

async function ensureNode(
  nodeDir: string,
  arch: NodeRuntimeArch,
  shasums: ReadonlyMap<string, string>,
): Promise<void> {
  const archDir = join(nodeDir, arch);
  if (await exists(join(archDir, "node"))) return;

  const name = `node-v${NODE_VERSION}-linux-${arch}`;
  const filename = `${name}.tar.xz`;
  const expected = shasums.get(filename);
  if (!expected)
    throw new Error(`${filename} is missing from Node v${NODE_VERSION} SHASUMS256.txt`);

  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${filename}`;
  const archiveBytes = await download(url, 128 * 1024 * 1024);
  const actual = createHash("sha256").update(archiveBytes).digest("hex");
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${filename}: expected ${expected}, received ${actual}`);
  }

  const suffix = `${process.pid}.${randomUUID()}`;
  const archive = join(nodeDir, `${filename}.${suffix}.building`);
  const building = `${archDir}.${suffix}.building`;
  try {
    await writeFile(archive, archiveBytes);
    await mkdir(building, { recursive: true });
    await execFileAsync("tar", [
      "-xJf",
      archive,
      "--strip-components=2",
      "-C",
      building,
      `${name}/bin/node`,
    ]);
    await chmod(join(building, "node"), 0o755);
    await publish(building, archDir);
  } finally {
    await rm(building, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
}

async function download(url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "error" });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Failed to download ${url}: ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`Download ${url} exceeds ${limit} byte limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Moves a verified runtime into place. Concurrent bundle builds share it, so a runtime another
 * build published first is kept, never removed while a third build may be copying from it; only a
 * directory without a node binary, left by an interrupted build, is replaced.
 */
async function publish(building: string, archDir: string): Promise<void> {
  try {
    await rename(building, archDir);
    return;
  } catch (error) {
    if (await exists(join(archDir, "node"))) return;
    if (!(await exists(archDir))) throw error;
  }
  await rm(archDir, { recursive: true, force: true });
  await rename(building, archDir);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: string }).code === "ENOENT"
  );
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { hashFile, listFiles } from "../harnesses/bundle.ts";
import type { SubjectEveProvenance } from "./result.ts";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const CANARY_TARBALL_URL_RE = /^https:\/\/pkg\.eve\.dev\/[A-Za-z0-9._/-]+\/eve\.tgz$/u;

export interface ResolvedSubjectEve {
  readonly spec: string;
  readonly tarballPath?: string;
  readonly sha256?: string;
}

export function subjectEveProvenance(
  subjectEve: ResolvedSubjectEve | undefined,
): SubjectEveProvenance | undefined {
  if (!subjectEve) return undefined;
  return subjectEve.sha256
    ? { spec: subjectEve.spec, sha256: subjectEve.sha256 }
    : { spec: subjectEve.spec };
}

export function isAllowedEveCanaryUrl(value: string): boolean {
  if (!CANARY_TARBALL_URL_RE.test(value)) return false;
  const rawPath = value.slice("https://pkg.eve.dev/".length);
  return !rawPath
    .split("/")
    .some((segment) => segment === "" || segment === "." || segment === "..");
}

export function isRemoteEveSpec(value: string): boolean {
  return (
    value === "installed" ||
    value === "latest" ||
    SEMVER_RE.test(value) ||
    isAllowedEveCanaryUrl(value)
  );
}

/**
 * Resolves the `eve` package under test for tasks that run `environment/setup.sh`.
 * Accepts a semver release, `latest`, a pinned `https://pkg.eve.dev/.../eve.tgz` URL,
 * a local `.tgz` tarball, a monorepo checkout directory, or `installed` (which packs
 * `packages/eve` from the enclosing checkout or agent source).
 */
export async function resolveSubjectEve(
  eve: string,
  cacheDir: string,
): Promise<ResolvedSubjectEve> {
  if (eve === "latest" || SEMVER_RE.test(eve) || isAllowedEveCanaryUrl(eve)) {
    return { spec: eve };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(eve)) {
    throw new Error(
      `Unsupported --eve subject ${JSON.stringify(eve)}; pass installed, latest, a semver release, a https://pkg.eve.dev/.../eve.tgz URL, a local .tgz path, or a built eve checkout directory.`,
    );
  }
  if (eve.endsWith(".tgz")) {
    const tarballPath = resolve(eve);
    await stat(tarballPath);
    return {
      spec: "file:/tmp/eve-subject/eve.tgz",
      tarballPath,
      sha256: await sha256File(tarballPath),
    };
  }
  if (eve !== "installed" && eve !== "prebuilt") {
    const candidate = resolve(eve);
    if (await isDirectory(join(candidate, "packages", "eve", "dist"))) {
      const tarballPath = await packEveCheckout(candidate, cacheDir);
      return {
        spec: "file:/tmp/eve-subject/eve.tgz",
        tarballPath,
        sha256: await sha256File(tarballPath),
      };
    }
    throw new Error(
      `Unsupported --eve subject ${JSON.stringify(eve)}; pass installed, latest, a semver release, a https://pkg.eve.dev/.../eve.tgz URL, a local .tgz path, or a built eve checkout directory.`,
    );
  }

  for (const root of candidateCheckoutRoots()) {
    if (await isDirectory(join(root, "packages", "eve", "dist"))) {
      const tarballPath = await packEveCheckout(root, cacheDir);
      return {
        spec: "file:/tmp/eve-subject/eve.tgz",
        tarballPath,
        sha256: await sha256File(tarballPath),
      };
    }
  }

  throw new Error(
    "Authoring tasks require a built packages/eve checkout or an explicit --eve spec (semver, latest, local .tgz, or https://pkg.eve.dev/.../eve.tgz). Run `pnpm --filter eve build` or pass --eve.",
  );
}

function candidateCheckoutRoots(): string[] {
  const roots: string[] = [];
  if (process.env.EVE_BENCH_AGENT_SOURCE_ROOT) {
    roots.push(resolve(process.env.EVE_BENCH_AGENT_SOURCE_ROOT));
  }
  roots.push(resolve(packageRoot, "../.."));
  return roots;
}

async function packEveCheckout(repoRoot: string, cacheDir: string): Promise<string> {
  const evePackage = join(repoRoot, "packages", "eve");
  const hash = createHash("sha256");
  for (const file of ["package.json", "README.md"]) {
    const filePath = join(evePackage, file);
    if (await isFile(filePath)) {
      hash.update(`${file}\0`).update(await readFile(filePath));
    }
  }
  for (const dirName of ["bin", "dist", "docs"]) {
    const dirPath = join(evePackage, dirName);
    if (!(await isDirectory(dirPath))) continue;
    for (const file of await listFiles(dirPath)) {
      hash.update("\0").update(dirName).update("/").update(file).update("\0");
      await hashFile(hash, join(dirPath, file));
    }
  }
  const key = hash.digest("hex").slice(0, 16);
  const destinationDir = join(cacheDir, "subject-eve", key);
  const cachedTarball = join(destinationDir, "eve.tgz");
  if (await isFile(cachedTarball)) return cachedTarball;

  await mkdir(destinationDir, { recursive: true });
  const { stdout } = await execFileAsync(
    "pnpm",
    ["--filter", "eve", "pack", "--pack-destination", destinationDir, "--json"],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  const jsonStart = stdout.indexOf("{");
  if (jsonStart < 0) throw new Error(`pnpm pack did not report an artifact: ${stdout.trim()}`);
  const packed = JSON.parse(stdout.slice(jsonStart)) as { filename: string };
  const packedPath = resolve(destinationDir, packed.filename);
  if (packedPath !== cachedTarball) {
    await rename(packedPath, cachedTarball);
  }
  return cachedTarball;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await hashFile(hash, path);
  return hash.digest("hex");
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );
}

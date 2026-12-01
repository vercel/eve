import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import * as tar from "tar";

import { pathExists } from "../core/fs.ts";

const DEFAULT_PNPM_SPEC = "pnpm@12.21.0";
const NPM_CI_ARGS = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];

/**
 * A deterministic tar.gz of the runner at `revision`: `git archive` of the checkout's subtree, or
 * the extracted action directory when there is no git metadata. A workspace package gets a
 * standalone, lockfile-pinned manifest so the Sandbox can install it on its own.
 */
export async function createRunnerArchive(
  checkout: string,
  revision: string,
  requireHead: boolean = false,
): Promise<Buffer> {
  const cwd = resolve(checkout);
  const gitRoot = await capture("git", ["rev-parse", "--show-toplevel"], cwd)
    .then((out) => out.toString("utf8").trim())
    .catch(() => undefined);
  if (!gitRoot) return archiveExtractedAction(cwd, revision);
  const subpath = (await git(["rev-parse", "--show-prefix"], cwd)).replace(/\/+$/u, "");
  const resolvedRevision = await git(
    ["rev-parse", "--verify", `${revision}^{commit}`],
    gitRoot,
  ).catch((error: unknown) => {
    throw new Error(`runner revision ${revision} is not present in the local checkout ${cwd}`, {
      cause: error,
    });
  });
  if (resolvedRevision !== revision) {
    throw new Error(`runner revision resolved to ${resolvedRevision}, expected ${revision}`);
  }
  const head = await git(["rev-parse", "HEAD"], gitRoot);
  if (requireHead && head !== revision) {
    throw new Error(
      `action checkout HEAD ${head} differs from requested runner revision ${revision}`,
    );
  }
  const treeish = subpath ? `${revision}:${subpath}` : revision;
  const archive = await capture("git", ["archive", "--format=tar.gz", treeish], gitRoot).catch(
    (error: unknown) => {
      throw new Error(`failed to archive runner revision ${revision} from ${cwd}`, {
        cause: error,
      });
    },
  );
  const manifestPath = subpath ? `${subpath}/package.json` : "package.json";
  const manifest = await git(["show", `${revision}:${manifestPath}`], gitRoot, false).catch(
    () => undefined,
  );
  if (manifest === undefined) return archive;
  return withStandaloneManifest(archive, manifest, {
    deployRoot: head === revision ? gitRoot : undefined,
    workspaceYaml: () => git(["show", `${revision}:pnpm-workspace.yaml`], gitRoot, false),
  });
}

async function archiveExtractedAction(cwd: string, revision: string): Promise<Buffer> {
  for (const required of ["package.json", "src/sandbox-worker.ts"]) {
    await stat(join(cwd, required)).catch((error: unknown) => {
      throw new Error(`extracted runner action is missing ${required} in ${cwd}`, { cause: error });
    });
  }
  const archive = await capture(
    "tar",
    ["-czf", "-", "--exclude=./.git", "--exclude=./node_modules", "--exclude=./.generated", "."],
    cwd,
  ).catch((error: unknown) => {
    throw new Error(
      `failed to archive extracted runner action at ${cwd} for revision ${revision}`,
      {
        cause: error,
      },
    );
  });
  const manifest = await readFile(join(cwd, "package.json"), "utf8");
  const workspaceRoot = await findWorkspaceRoot(cwd);
  if (!workspaceRoot) return archive;
  return withStandaloneManifest(archive, manifest, {
    deployRoot: workspaceRoot,
    workspaceYaml: () => readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8"),
  });
}

/** Prefers a `pnpm deploy` overlay; otherwise inlines `catalog:` versions into package.json. */
async function withStandaloneManifest(
  archive: Buffer,
  manifest: string,
  workspace: { readonly deployRoot?: string; readonly workspaceYaml: () => Promise<string> },
): Promise<Buffer> {
  const name = packageName(manifest);
  const deployed =
    workspace.deployRoot && name
      ? await deployWorkspaceOverlay(workspace.deployRoot, name)
      : undefined;
  if (deployed) return archiveWithOverlay(archive, deployed);
  const yaml = await workspace.workspaceYaml().catch(() => undefined);
  const resolved = yaml ? resolveCatalogManifest(manifest, yaml) : undefined;
  return resolved ? archiveWithOverlay(archive, { "package.json": resolved }) : archive;
}

/** `npm` arguments that install the runner's production dependencies inside the Sandbox. */
export async function runnerDependencyInstallArgs(checkout: string | undefined): Promise<string[]> {
  if (!checkout) return NPM_CI_ARGS;
  const cwd = resolve(checkout);
  if (await pathExists(join(cwd, "package-lock.json"))) return NPM_CI_ARGS;
  const workspaceRoot = await findWorkspaceRoot(cwd);
  if (workspaceRoot && (await pathExists(join(workspaceRoot, "pnpm-lock.yaml")))) {
    const pnpm = await readPnpmSpec(workspaceRoot);
    return [
      "exec",
      "--yes",
      "--",
      pnpm,
      "install",
      "--frozen-lockfile",
      "--prod",
      "--ignore-scripts",
    ];
  }
  return ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
}

const deployOverlayInFlight = new Map<string, Promise<Record<string, string> | undefined>>();

/**
 * Pruned, lockfile-pinned production manifests from `pnpm deploy --prod --ignore-scripts`, so the
 * Sandbox installs the exact dependency graph and the workspace's release-age policy.
 */
function deployWorkspaceOverlay(
  workspaceRoot: string,
  packageName: string,
): Promise<Record<string, string> | undefined> {
  const key = `${resolve(workspaceRoot)}\0${packageName}`;
  const pending = deployOverlayInFlight.get(key);
  if (pending) return pending;
  const run = deployOverlay(workspaceRoot, packageName).finally(() =>
    deployOverlayInFlight.delete(key),
  );
  deployOverlayInFlight.set(key, run);
  return run;
}

async function deployOverlay(
  workspaceRoot: string,
  packageName: string,
): Promise<Record<string, string> | undefined> {
  if (!(await pathExists(join(workspaceRoot, "pnpm-lock.yaml")))) return undefined;
  const policy = workspacePolicyBlocks(
    await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8").catch(() => ""),
  );
  return withStage("eve-bench-deploy-", async (stage) => {
    const outDir = join(stage, "out");
    const deployArgs = ["deploy", "--filter", packageName, "--prod", "--ignore-scripts", outDir];
    try {
      await capture("pnpm", deployArgs, workspaceRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      const pnpm = await readPnpmSpec(workspaceRoot);
      await capture("npm", ["exec", "--yes", "--", pnpm, ...deployArgs], workspaceRoot);
    }
    const files: Record<string, string> = {};
    for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
      const content = await readFile(join(outDir, name), "utf8").catch(() => undefined);
      if (content !== undefined) files[name] = content;
    }
    const workspace = files["pnpm-workspace.yaml"];
    if (workspace && policy) {
      files["pnpm-workspace.yaml"] =
        `${workspace.endsWith("\n") ? workspace : `${workspace}\n`}${policy}`;
    }
    return files["package.json"] && files["pnpm-lock.yaml"] ? files : undefined;
  });
}

function archiveWithOverlay(
  archive: Buffer,
  overlay: Readonly<Record<string, string>>,
): Promise<Buffer> {
  return withStage("eve-bench-archive-", async (stage) => {
    const archiveFile = join(stage, "source.tar.gz");
    const tree = join(stage, "tree");
    await writeFile(archiveFile, archive);
    await mkdir(tree, { recursive: true });
    await tar.extract({ file: archiveFile, cwd: tree });
    for (const [name, content] of Object.entries(overlay)) {
      await writeFile(join(tree, name), content, "utf8");
    }
    const chunks: Buffer[] = [];
    const stream = tar.create(
      { cwd: tree, portable: true, mtime: new Date(0), noPax: true },
      (await readdir(tree)).sort(),
    );
    for await (const chunk of stream)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return gzipSync(Buffer.concat(chunks));
  });
}

function resolveCatalogManifest(rawManifest: string, workspaceYaml: string): string | undefined {
  const pkg = JSON.parse(rawManifest) as {
    dependencies?: Record<string, string>;
    [key: string]: unknown;
  };
  const deps = pkg.dependencies;
  if (!deps || !Object.values(deps).includes("catalog:")) return undefined;
  const catalog = parseWorkspaceCatalog(workspaceYaml);
  const dependencies = Object.fromEntries(
    Object.entries(deps).map(([name, version]) => {
      if (version !== "catalog:") return [name, version];
      const concrete = catalog[name];
      if (!concrete) throw new Error(`pnpm-workspace.yaml catalog is missing entry for ${name}`);
      return [name, concrete];
    }),
  );
  const standalone: Record<string, unknown> = { ...pkg, dependencies };
  delete standalone.devDependencies;
  return `${JSON.stringify(standalone, null, 2)}\n`;
}

function parseWorkspaceCatalog(yaml: string): Record<string, string> {
  const catalog: Record<string, string> = {};
  let inCatalog = false;
  for (const line of yaml.split(/\r?\n/u)) {
    if (!inCatalog) {
      inCatalog = /^catalog:\s*(?:#.*)?$/u.test(line);
      continue;
    }
    if (/^\S/u.test(line)) break;
    const match =
      /^ {2}(?:"([^"]+)"|'([^']+)'|([^:\s#]+)):\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/u.exec(line);
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    const version = match?.[4] ?? match?.[5] ?? match?.[6];
    if (name && version) catalog[name] = version;
  }
  return catalog;
}

function workspacePolicyBlocks(workspaceYaml: string): string {
  const blocks: string[] = [];
  const lines = workspaceYaml.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^minimumReleaseAge:\s/u.test(line)) blocks.push(line);
    else if (/^minimumReleaseAgeExclude:\s*(?:#.*)?$/u.test(line)) {
      blocks.push(line);
      while (i + 1 < lines.length && (/^\s/u.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++;
        if (lines[i]!.trim() !== "") blocks.push(lines[i]!);
      }
    }
  }
  return blocks.length > 0 ? `${blocks.join("\n")}\n` : "";
}

function packageName(rawManifest: string): string | undefined {
  try {
    const { name } = JSON.parse(rawManifest) as { name?: unknown };
    return typeof name === "string" && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

async function readPnpmSpec(workspaceRoot: string): Promise<string> {
  try {
    const { packageManager } = JSON.parse(
      await readFile(join(workspaceRoot, "package.json"), "utf8"),
    ) as { packageManager?: unknown };
    if (typeof packageManager === "string" && /^pnpm@\d+\.\d+\.\d+/u.test(packageManager)) {
      return packageManager.split("+")[0]!;
    }
  } catch {}
  return DEFAULT_PNPM_SPEC;
}

async function findWorkspaceRoot(startDir: string): Promise<string | undefined> {
  for (let current = resolve(startDir); ; current = dirname(current)) {
    if (await pathExists(join(current, "pnpm-workspace.yaml"))) return current;
    if (dirname(current) === current) return undefined;
  }
}

async function withStage<T>(prefix: string, run: (stage: string) => Promise<T>): Promise<T> {
  const stage = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function git(args: readonly string[], cwd: string, trim = true): Promise<string> {
  const out = (await capture("git", args, cwd)).toString("utf8");
  return trim ? out.trim() : out;
}

function capture(command: string, args: readonly string[], cwd: string): Promise<Buffer> {
  return new Promise((resolveCapture, reject) => {
    const child = spawn(command, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) return resolveCapture(Buffer.concat(stdout));
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      reject(
        new Error(`${command} ${args.join(" ")} failed (${signal ?? `exit ${code}`}): ${detail}`),
      );
    });
  });
}

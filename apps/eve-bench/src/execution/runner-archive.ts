import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import * as tar from "tar";

const DEFAULT_PNPM_SPEC = "pnpm@12.28.0";

async function findWorkspaceRoot(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir);
  for (;;) {
    const hasWorkspace = await stat(join(current, "pnpm-workspace.yaml")).then(
      () => true,
      () => false,
    );
    if (hasWorkspace) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function readPnpmSpec(workspaceRoot: string): Promise<string> {
  const raw = await readFile(join(workspaceRoot, "package.json"), "utf8").catch(() => undefined);
  if (!raw) return DEFAULT_PNPM_SPEC;
  try {
    const parsed = JSON.parse(raw) as { packageManager?: unknown };
    if (
      typeof parsed.packageManager === "string" &&
      /^pnpm@\d+\.\d+\.\d+/u.test(parsed.packageManager)
    ) {
      return parsed.packageManager.split("+")[0]!;
    }
  } catch {
    // Fall back to default pnpm version.
  }
  return DEFAULT_PNPM_SPEC;
}

export async function runnerDependencyInstallArgs(checkout: string): Promise<string[]> {
  const cwd = resolve(checkout);
  const hasNpmLock = await stat(join(cwd, "package-lock.json")).then(
    () => true,
    () => false,
  );
  if (hasNpmLock) return ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  const workspaceRoot = await findWorkspaceRoot(cwd);
  if (workspaceRoot) {
    const hasPnpmLock = await stat(join(workspaceRoot, "pnpm-lock.yaml")).then(
      () => true,
      () => false,
    );
    if (hasPnpmLock) {
      const pnpmSpec = await readPnpmSpec(workspaceRoot);
      return [
        "exec",
        "--yes",
        "--",
        pnpmSpec,
        "install",
        "--frozen-lockfile",
        "--prod",
        "--ignore-scripts",
      ];
    }
  }
  return ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
}

function parseWorkspaceCatalog(yaml: string): Record<string, string> {
  const catalog: Record<string, string> = {};
  const lines = yaml.split(/\r?\n/u);
  let inCatalog = false;
  for (const line of lines) {
    if (!inCatalog) {
      if (/^catalog:\s*(?:#.*)?$/u.test(line)) inCatalog = true;
      continue;
    }
    if (/^\S/u.test(line)) break;
    const match =
      /^ {2}(?:"([^"]+)"|'([^']+)'|([^:\s#]+)):\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/u.exec(line);
    if (!match) continue;
    const name = match[1] ?? match[2] ?? match[3];
    const version = match[4] ?? match[5] ?? match[6];
    if (name && version) catalog[name] = version;
  }
  return catalog;
}

function resolveCatalogManifest(rawManifest: string, workspaceYaml: string): string | undefined {
  const pkg = JSON.parse(rawManifest) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    [key: string]: unknown;
  };
  const deps = pkg.dependencies;
  if (!deps || !Object.values(deps).some((version) => version === "catalog:")) return undefined;
  const catalog = parseWorkspaceCatalog(workspaceYaml);
  const resolvedDeps: Record<string, string> = {};
  for (const [name, version] of Object.entries(deps)) {
    if (version !== "catalog:") {
      resolvedDeps[name] = version;
      continue;
    }
    const concrete = catalog[name];
    if (!concrete) throw new Error(`pnpm-workspace.yaml catalog is missing entry for ${name}`);
    resolvedDeps[name] = concrete;
  }
  const standalone: Record<string, unknown> = { ...pkg, dependencies: resolvedDeps };
  delete standalone.devDependencies;
  return `${JSON.stringify(standalone, null, 2)}\n`;
}

function extractWorkspacePolicyBlocks(workspaceYaml: string): string {
  const blocks: string[] = [];
  const lines = workspaceYaml.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^minimumReleaseAge:\s/u.test(line)) {
      blocks.push(line);
    } else if (/^minimumReleaseAgeExclude:\s*(?:#.*)?$/u.test(line)) {
      blocks.push(line);
      while (i + 1 < lines.length && (/^\s/u.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++;
        if (lines[i]!.trim() !== "") blocks.push(lines[i]!);
      }
    }
  }
  return blocks.length > 0 ? `${blocks.join("\n")}\n` : "";
}

const deployOverlayInFlight = new Map<string, Promise<Record<string, string> | undefined>>();

/**
 * Generates pruned, lockfile-pinned production manifests (`package.json`, `pnpm-lock.yaml`,
 * `pnpm-workspace.yaml`) via `pnpm deploy --prod --ignore-scripts` so the Sandbox installs the
 * exact transitive dependency graph and workspace security policies (`overrides`, `minimumReleaseAge`).
 */
async function deployWorkspaceOverlay(
  workspaceRoot: string,
  packageName: string,
): Promise<Record<string, string> | undefined> {
  const key = `${resolve(workspaceRoot)}\0${packageName}`;
  const pending = deployOverlayInFlight.get(key);
  if (pending) return pending;
  const run = (async () => {
    const hasLockfile = await stat(join(workspaceRoot, "pnpm-lock.yaml")).then(
      () => true,
      () => false,
    );
    if (!hasLockfile) return undefined;
    const rootWorkspaceYaml = await readFile(
      join(workspaceRoot, "pnpm-workspace.yaml"),
      "utf8",
    ).catch(() => "");
    const policyBlocks = extractWorkspacePolicyBlocks(rootWorkspaceYaml);
    const stage = await mkdtemp(join(tmpdir(), "eve-bench-deploy-"));
    try {
      const outDir = join(stage, "out");
      const deployArgs = ["deploy", "--filter", packageName, "--prod", "--ignore-scripts", outDir];
      try {
        await commandCapture("pnpm", deployArgs, workspaceRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
        const pnpmSpec = await readPnpmSpec(workspaceRoot);
        await commandCapture(
          "npm",
          ["exec", "--yes", "--", pnpmSpec, ...deployArgs],
          workspaceRoot,
        );
      }
      const files: Record<string, string> = {};
      for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
        const content = await readFile(join(outDir, name), "utf8").catch(() => undefined);
        if (content !== undefined) files[name] = content;
      }
      if (files["pnpm-workspace.yaml"] && policyBlocks) {
        const base = files["pnpm-workspace.yaml"].endsWith("\n")
          ? files["pnpm-workspace.yaml"]
          : `${files["pnpm-workspace.yaml"]}\n`;
        files["pnpm-workspace.yaml"] = `${base}${policyBlocks}`;
      }
      return files["package.json"] && files["pnpm-lock.yaml"] ? files : undefined;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  })();
  deployOverlayInFlight.set(key, run);
  try {
    return await run;
  } finally {
    deployOverlayInFlight.delete(key);
  }
}

async function archiveWithFilesOverlay(
  archive: Buffer,
  overlay: Readonly<Record<string, string>>,
): Promise<Buffer> {
  const stage = await mkdtemp(join(tmpdir(), "eve-bench-archive-"));
  try {
    const archiveFile = join(stage, "source.tar.gz");
    const extractDir = join(stage, "tree");
    await writeFile(archiveFile, archive);
    await commandCapture("mkdir", ["-p", extractDir], stage);
    await tar.extract({ file: archiveFile, cwd: extractDir });
    for (const [name, content] of Object.entries(overlay)) {
      await writeFile(join(extractDir, name), content, "utf8");
    }
    const entries = (await readdir(extractDir)).sort();
    const chunks: Buffer[] = [];
    const stream = tar.create(
      { cwd: extractDir, portable: true, mtime: new Date(0), noPax: true },
      entries,
    );
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return gzipSync(Buffer.concat(chunks));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function packageNameFromManifest(rawManifest: string): string | undefined {
  try {
    const parsed = JSON.parse(rawManifest) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

export async function createRunnerArchive(
  checkout: string,
  revision: string,
  requireHead: boolean = false,
): Promise<Buffer> {
  const cwd = resolve(checkout);
  const gitRoot = await gitCapture(["rev-parse", "--show-toplevel"], cwd)
    .then((buf) => buf.toString("utf8").trim())
    .catch(() => undefined);
  if (!gitRoot) {
    for (const required of ["package.json", "src/sandbox-worker.ts"]) {
      await stat(join(cwd, required)).catch((error) => {
        throw new Error(`extracted runner action is missing ${required} in ${cwd}`, {
          cause: error,
        });
      });
    }
    let archive: Buffer;
    try {
      archive = await commandCapture(
        "tar",
        [
          "-czf",
          "-",
          "--exclude=./.git",
          "--exclude=./node_modules",
          "--exclude=./.generated",
          ".",
        ],
        cwd,
      );
    } catch (error) {
      throw new Error(
        `failed to archive extracted runner action at ${cwd} for revision ${revision}`,
        {
          cause: error,
        },
      );
    }
    const rawManifest = await readFile(join(cwd, "package.json"), "utf8");
    const workspaceRoot = await findWorkspaceRoot(cwd);
    if (!workspaceRoot) return archive;
    const pkgName = packageNameFromManifest(rawManifest);
    const deployed = pkgName ? await deployWorkspaceOverlay(workspaceRoot, pkgName) : undefined;
    if (deployed) return archiveWithFilesOverlay(archive, deployed);
    const workspaceYaml = await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8").catch(
      () => undefined,
    );
    const resolved = workspaceYaml ? resolveCatalogManifest(rawManifest, workspaceYaml) : undefined;
    return resolved ? archiveWithFilesOverlay(archive, { "package.json": resolved }) : archive;
  }
  const subpath = (await gitCapture(["rev-parse", "--show-prefix"], cwd))
    .toString("utf8")
    .trim()
    .replace(/\/+$/u, "");
  let resolvedRevision: string;
  try {
    resolvedRevision = (
      await gitCapture(["rev-parse", "--verify", `${revision}^{commit}`], gitRoot)
    )
      .toString("utf8")
      .trim();
  } catch (error) {
    throw new Error(`runner revision ${revision} is not present in the local checkout ${cwd}`, {
      cause: error,
    });
  }
  if (resolvedRevision !== revision) {
    throw new Error(`runner revision resolved to ${resolvedRevision}, expected ${revision}`);
  }
  const head = (await gitCapture(["rev-parse", "HEAD"], gitRoot)).toString("utf8").trim();
  if (requireHead && head !== revision) {
    throw new Error(
      `action checkout HEAD ${head} differs from requested runner revision ${revision}`,
    );
  }
  let archive: Buffer;
  try {
    const treeish = subpath ? `${revision}:${subpath}` : revision;
    archive = await gitCapture(["archive", "--format=tar.gz", treeish], gitRoot);
  } catch (error) {
    throw new Error(`failed to archive runner revision ${revision} from ${cwd}`, { cause: error });
  }
  const manifestSpec = subpath ? `${revision}:${subpath}/package.json` : `${revision}:package.json`;
  const rawManifest = await gitCapture(["show", manifestSpec], gitRoot)
    .then((buf) => buf.toString("utf8"))
    .catch(() => undefined);
  if (!rawManifest) return archive;
  if (head === revision) {
    const pkgName = packageNameFromManifest(rawManifest);
    const deployed = pkgName ? await deployWorkspaceOverlay(gitRoot, pkgName) : undefined;
    if (deployed) return archiveWithFilesOverlay(archive, deployed);
  }
  const workspaceYaml = await gitCapture(["show", `${revision}:pnpm-workspace.yaml`], gitRoot)
    .then((buf) => buf.toString("utf8"))
    .catch(() => undefined);
  const resolved = workspaceYaml ? resolveCatalogManifest(rawManifest, workspaceYaml) : undefined;
  return resolved ? archiveWithFilesOverlay(archive, { "package.json": resolved }) : archive;
}

async function gitCapture(args: readonly string[], cwd: string): Promise<Buffer> {
  return commandCapture("git", args, cwd);
}

async function commandCapture(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<Buffer> {
  return new Promise((resolveCapture, reject) => {
    const child = spawn(command, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolveCapture(Buffer.concat(stdout));
      else
        reject(
          new Error(
            `${command} ${args.join(" ")} failed (${signal ?? `exit ${code}`}): ${Buffer.concat(stderr).toString("utf8").trim()}`,
          ),
        );
    });
  });
}

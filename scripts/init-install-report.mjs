import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

import { comparePaths, pathExists, readJson, walkRegularFiles } from "./lib/files.mjs";
import { runPack } from "./package-publish-report.mjs";

const execFile = promisify(execFileCallback);
const INIT_PROJECT_NAME = "my-agent";

function installedPackageName(relativePath) {
  const parts = relativePath.split("/");
  const start = parts.slice(0, -1).lastIndexOf("node_modules") + 1;
  const name = parts[start];
  if (!name || name.startsWith(".")) return null;
  if (!name.startsWith("@")) return name;
  return parts[start + 1] ? `${name}/${parts[start + 1]}` : null;
}

function dependencyBreakdown(block, packageSizes, packageSpec) {
  return Object.entries(block ?? {})
    .filter(([, range]) => typeof range === "string")
    .sort(([left], [right]) => comparePaths(left, right))
    .map(([name, range]) => ({
      name,
      range: name === "eve" && range.startsWith("file:") ? packageSpec : range,
      bytes: packageSizes.get(name) ?? 0,
    }));
}

async function assertCompleteNpmTree(projectRoot) {
  try {
    await execFile("npm", ["ls", "--all"], {
      cwd: projectRoot,
      maxBuffer: 32 * 1024 * 1024,
      shell: process.platform === "win32",
    });
  } catch (error) {
    const problems = String(error?.stderr ?? "")
      .split("\n")
      .filter((line) => /\b(missing|invalid):/.test(line));
    throw new Error(
      [
        "`npm ls --all` found problems in the `eve init` install. Add each missing required peer to the scaffold's dependencies.",
        ...(problems.length > 0 ? problems : [String(error?.message ?? error)]),
      ].join("\n"),
    );
  }
}

export async function collectInitInstallReportFromTarball(options) {
  const packageRoot = resolve(options.packageRoot);
  const initDirectory = await mkdtemp(join(tmpdir(), "eve-init-install-"));
  try {
    const cliPath = join(packageRoot, "bin", "eve.js");
    if (!(await pathExists(cliPath))) return null;
    await execFile(process.execPath, [cliPath, "init", INIT_PROJECT_NAME], {
      cwd: initDirectory,
      env: {
        ...process.env,
        CODEX_CI: "1",
        EVE_INIT_PACKAGE_SPEC: `file:${options.tarballPath}`,
        npm_config_user_agent: `npm/? node/${process.versions.node} ${process.platform} ${process.arch}`,
      },
      maxBuffer: 32 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
    const projectRoot = join(initDirectory, INIT_PROJECT_NAME);
    await assertCompleteNpmTree(projectRoot);
    const packageJson = await readJson(join(projectRoot, "package.json"));
    const root = join(projectRoot, "node_modules");
    const files = (await pathExists(root)) ? await walkRegularFiles(root) : [];
    const packageSizes = new Map();
    let installedSizeBytes = 0;
    for (const { relativePath, bytes } of files) {
      installedSizeBytes += bytes;
      const name = installedPackageName(relativePath);
      if (name) packageSizes.set(name, (packageSizes.get(name) ?? 0) + bytes);
    }
    const packageSpec = `file:${basename(options.tarballPath)}`;
    const dependencies = dependencyBreakdown(packageJson.dependencies, packageSizes, packageSpec);
    const devDependencies = dependencyBreakdown(
      packageJson.devDependencies,
      packageSizes,
      packageSpec,
    );
    const directNames = new Set(dependencies.map(({ name }) => name));
    const sumBytes = (packages) => packages.reduce((sum, entry) => sum + entry.bytes, 0);
    const dependencyPackageBytes = sumBytes(dependencies);
    const devDependencyPackageBytes = sumBytes(
      devDependencies.filter(({ name }) => !directNames.has(name)),
    );
    const declared = new Set([...directNames, ...devDependencies.map(({ name }) => name)]);
    return {
      dependencyCount: dependencies.length,
      dependencyPackageBytes,
      dependencies,
      devDependencies,
      devDependencyCount: devDependencies.length,
      devDependencyPackageBytes,
      installedFileCount: files.length,
      installedPackageCount: packageSizes.size,
      installedSizeBytes,
      packageLabel: options.packageLabel ?? basename(packageRoot),
      packageRoot,
      packageSpec,
      packageManager: "npm",
      projectName: INIT_PROJECT_NAME,
      topInstalledPackages: [...packageSizes.entries()]
        .sort(([a, left], [b, right]) => right - left || comparePaths(a, b))
        .filter(([, bytes], index) => index < 6 || bytes > 5_000_000)
        .map(([name, bytes]) => ({ bytes, name })),
      transitivePackageBytes: Math.max(
        0,
        installedSizeBytes - dependencyPackageBytes - devDependencyPackageBytes,
      ),
      unclassifiedInstalledPackageCount: [...packageSizes.keys()].filter(
        (name) => !declared.has(name),
      ).length,
    };
  } finally {
    await rm(initDirectory, { force: true, recursive: true });
  }
}

export async function collectInitInstallReport(options) {
  const packageRoot = resolve(options.packageRoot);
  const packDirectory = await mkdtemp(join(tmpdir(), "eve-init-package-pack-"));
  try {
    const { filename } = await runPack(packageRoot, packDirectory);
    if (typeof filename !== "string" || !filename) {
      throw new Error(`npm pack did not report a tarball filename for "${packageRoot}".`);
    }
    return collectInitInstallReportFromTarball({
      ...options,
      packageRoot,
      tarballPath: join(packDirectory, filename),
    });
  } finally {
    await rm(packDirectory, { force: true, recursive: true });
  }
}

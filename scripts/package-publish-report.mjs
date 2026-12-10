import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveCatalogReferences } from "./package-catalog.mjs";

const execFile = promisify(execFileCallback);

function normalizePath(path) {
  return path.replaceAll("\\", "/");
}

function comparePaths(left, right) {
  return left.localeCompare(right, "en");
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson(path) {
  const source = await readFile(path, "utf8");

  return JSON.parse(source);
}

function readRuntimeDependencies(packageJson) {
  return Object.entries(packageJson.dependencies ?? {})
    .map(([name, range]) => ({
      name,
      range,
    }))
    .sort((left, right) => comparePaths(left.name, right.name));
}

function readPeerDependencies(packageJson) {
  return Object.entries(packageJson.peerDependencies ?? {})
    .map(([name, range]) => ({
      name,
      optional: packageJson.peerDependenciesMeta?.[name]?.optional === true,
      range,
    }))
    .sort((left, right) => comparePaths(left.name, right.name));
}

const INSTALLED_PACKAGE_BREAKDOWN_MAX_ENTRIES = 6;
const INSTALLED_PACKAGE_BREAKDOWN_MIN_BYTES = 5_000_000;

function summarizeTopPublishedFiles(files, count) {
  return [...files]
    .sort((left, right) => right.size - left.size || comparePaths(left.path, right.path))
    .slice(0, count)
    .map((file) => ({
      bytes: file.size,
      path: file.path,
    }));
}

function readInstalledPackageName(relativePath) {
  const pathSegments = normalizePath(relativePath).split("/");
  let packageStartIndex = 0;

  for (const [index, segment] of pathSegments.entries()) {
    if (segment === "node_modules" && index + 1 < pathSegments.length) {
      packageStartIndex = index + 1;
    }
  }

  const packageStart = pathSegments[packageStartIndex];

  if (!packageStart || packageStart.startsWith(".")) {
    return null;
  }

  if (packageStart.startsWith("@")) {
    const scopedName = pathSegments[packageStartIndex + 1];

    return scopedName ? `${packageStart}/${scopedName}` : null;
  }

  return packageStart;
}

async function walkRegularFiles(root) {
  /** @type {{ relativePath: string; size: number }[]} */
  const files = [];

  async function visit(currentPath) {
    const entries = await readdir(currentPath, {
      withFileTypes: true,
    });
    entries.sort((left, right) => comparePaths(left.name, right.name));

    for (const entry of entries) {
      const entryPath = join(currentPath, entry.name);

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        await visit(entryPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const entryStats = await stat(entryPath);
      files.push({
        relativePath: normalizePath(relative(root, entryPath)),
        size: entryStats.size,
      });
    }
  }

  await visit(root);
  files.sort((left, right) => comparePaths(left.relativePath, right.relativePath));

  return files;
}

function readManifestDependencyNames(manifest, field) {
  const dependencies = manifest[field];

  return dependencies && typeof dependencies === "object" && !Array.isArray(dependencies)
    ? Object.keys(dependencies)
    : [];
}

async function collectInstalledPackageGraph(nodeModulesRoot) {
  // npm package roots are direct children of a node_modules directory (or one
  // of its scope directories). Following only those roots keeps embedded
  // package.json files from becoming false package instances or graph edges.
  /** @type {{ manifest: Record<string, unknown>; root: string }[]} */
  const packageInstances = [];

  async function visitPackageRoot(packageRoot) {
    const manifest = await readJson(join(packageRoot, "package.json"));

    if (typeof manifest.name !== "string" || manifest.name.length === 0) {
      throw new Error(`Installed package at "${packageRoot}" has no package name.`);
    }

    packageInstances.push({
      manifest,
      root: packageRoot,
    });

    const nestedNodeModulesRoot = join(packageRoot, "node_modules");

    if (await pathExists(nestedNodeModulesRoot)) {
      await visitNodeModulesRoot(nestedNodeModulesRoot);
    }
  }

  async function visitNodeModulesRoot(currentNodeModulesRoot) {
    const entries = await readdir(currentNodeModulesRoot, {
      withFileTypes: true,
    });
    entries.sort((left, right) => comparePaths(left.name, right.name));

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }

      const entryPath = join(currentNodeModulesRoot, entry.name);

      if (!entry.name.startsWith("@")) {
        await visitPackageRoot(entryPath);
        continue;
      }

      const scopedEntries = await readdir(entryPath, {
        withFileTypes: true,
      });
      scopedEntries.sort((left, right) => comparePaths(left.name, right.name));

      for (const scopedEntry of scopedEntries) {
        if (!scopedEntry.isDirectory() || scopedEntry.name.startsWith(".")) {
          continue;
        }

        await visitPackageRoot(join(entryPath, scopedEntry.name));
      }
    }
  }

  if (await pathExists(nodeModulesRoot)) {
    await visitNodeModulesRoot(nodeModulesRoot);
  }

  const distinctPackageNames = new Set();
  let dependencyEdgeCount = 0;
  let optionalPeerEdgeCount = 0;

  for (const { manifest } of packageInstances) {
    distinctPackageNames.add(manifest.name);

    dependencyEdgeCount += new Set([
      ...readManifestDependencyNames(manifest, "dependencies"),
      ...readManifestDependencyNames(manifest, "optionalDependencies"),
    ]).size;

    const peerDependencyNames = readManifestDependencyNames(manifest, "peerDependencies");
    const peerDependenciesMeta = manifest.peerDependenciesMeta;

    optionalPeerEdgeCount += peerDependencyNames.filter(
      (name) =>
        peerDependenciesMeta &&
        typeof peerDependenciesMeta === "object" &&
        !Array.isArray(peerDependenciesMeta) &&
        peerDependenciesMeta[name]?.optional === true,
    ).length;
  }

  return {
    installedDependencyEdgeCount: dependencyEdgeCount,
    installedDistinctPackageNameCount: distinctPackageNames.size,
    installedOptionalPeerEdgeCount: optionalPeerEdgeCount,
    installedPackageInstanceCount: packageInstances.length,
  };
}

function summarizeInstalledPackages(files, options) {
  /** @type {Map<string, number>} */
  const packageSizes = new Map();

  for (const file of files) {
    const packageName = readInstalledPackageName(file.relativePath);

    if (!packageName) {
      continue;
    }

    packageSizes.set(packageName, (packageSizes.get(packageName) ?? 0) + file.size);
  }

  const sortedPackages = [...packageSizes.entries()]
    .sort((left, right) => right[1] - left[1] || comparePaths(left[0], right[0]))
    .map(([name, bytes]) => ({
      bytes,
      name,
    }));

  if (sortedPackages.length <= options.maxEntries) {
    return sortedPackages;
  }

  let retainedCount = options.maxEntries;

  while (
    retainedCount < sortedPackages.length &&
    sortedPackages[retainedCount] &&
    sortedPackages[retainedCount].bytes > options.minBytes
  ) {
    retainedCount += 1;
  }

  return sortedPackages.slice(0, retainedCount);
}

function parsePackOutput(stdout, stderr, packageRoot) {
  const trimmedStdout = stdout.trim();
  const directJsonSource = trimmedStdout === "" ? "[]" : trimmedStdout;

  try {
    return JSON.parse(directJsonSource);
  } catch (directParseError) {
    const trailingJsonMatch = trimmedStdout.match(/(\[\s*\{[\s\S]*\}\s*\])\s*$/);

    if (trailingJsonMatch?.[1]) {
      return JSON.parse(trailingJsonMatch[1]);
    }

    const stderrText = stderr.trim();
    throw new Error(
      [
        `Failed to parse npm pack output for "${packageRoot}".`,
        directParseError instanceof Error ? directParseError.message : String(directParseError),
        stderrText === "" ? null : stderrText,
      ]
        .filter((value) => value !== null)
        .join("\n"),
    );
  }
}

/*
 * Replaces `catalog:` references inside an already-packed npm tarball with
 * concrete versions from the workspace catalog. The tarball is extracted to
 * a temp dir, its `package/package.json` is rewritten, and the tarball is
 * recreated in place. The source `package.json` on disk is never touched —
 * earlier attempts that rewrote it before pack sometimes leaked resolved
 * specifiers into pnpm-lock.yaml when a concurrent pnpm command happened to
 * read the manifest mid-rewrite.
 */
async function rewriteCatalogReferencesInTarball(tarballPath, packageRoot) {
  const stagingDirectory = await mkdtemp(join(tmpdir(), "eve-package-rewrite-"));

  try {
    await execFile("tar", ["-xzf", tarballPath, "-C", stagingDirectory], {
      maxBuffer: 16 * 1024 * 1024,
    });

    const packageDirectory = join(stagingDirectory, "package");
    const manifestPath = join(packageDirectory, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const { manifest: resolvedManifest, rewrote } = await resolveCatalogReferences(
      packageRoot,
      manifest,
    );

    if (!rewrote) {
      return;
    }

    await writeFile(manifestPath, `${JSON.stringify(resolvedManifest, null, 2)}\n`, "utf8");
    await execFile("tar", ["-czf", tarballPath, "-C", stagingDirectory, "package"], {
      maxBuffer: 16 * 1024 * 1024,
    });
  } finally {
    await rm(stagingDirectory, {
      force: true,
      recursive: true,
    });
  }
}

function parsePnpmPackOutput(stdout, stderr, packageRoot) {
  const trimmedStdout = stdout.trim();

  try {
    const parsed = JSON.parse(trimmedStdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}

  for (
    let index = trimmedStdout.lastIndexOf("{");
    index >= 0;
    index = trimmedStdout.lastIndexOf("{", index - 1)
  ) {
    if (index > 0 && trimmedStdout[index - 1] !== "\n" && trimmedStdout[index - 1] !== "\r") {
      continue;
    }

    try {
      const parsed = JSON.parse(trimmedStdout.slice(index));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}
  }

  const stderrText = stderr.trim();
  throw new Error(
    [
      `Failed to parse pnpm pack output for "${packageRoot}".`,
      stderrText === "" ? null : stderrText,
    ]
      .filter((value) => value !== null)
      .join("\n"),
  );
}

export async function runPack(packageRoot, packDirectory, { skipPrepack = false } = {}) {
  const packagePath = resolve(packageRoot);
  const manifest = await readJson(join(packagePath, "package.json"));
  const stagingDirectory = manifest.publishConfig?.directory;

  if (stagingDirectory) {
    const stagingRoot = resolve(packagePath, stagingDirectory);
    if (skipPrepack) {
      const stageMarkerPath = join(stagingRoot, ".eve-package-stage");
      if (!(await pathExists(stageMarkerPath))) {
        throw new Error(
          `Cannot skip prepack for "${packagePath}": missing staging marker "${stageMarkerPath}".`,
        );
      }
    }

    const packageName =
      typeof manifest.name === "string" && manifest.name.length > 0
        ? manifest.name
        : basename(packagePath);
    const packageVersion =
      typeof manifest.version === "string" && manifest.version.length > 0
        ? manifest.version
        : "0.0.0";
    const normalizedName = packageName.replace(/^@/, "").replaceAll("/", "-");
    const tarballFilename = `${normalizedName}-${packageVersion}.tgz`;
    const tarballPath = resolve(packDirectory, tarballFilename);
    await mkdir(resolve(packDirectory), { recursive: true });

    const pnpmArgs = [
      "pack",
      ...(skipPrepack ? ["--config.ignore-scripts=true"] : []),
      "--out",
      tarballPath,
      "--json",
    ];
    const output = await execFile("pnpm", pnpmArgs, {
      cwd: packagePath,
      maxBuffer: 16 * 1024 * 1024,
    });
    const pnpmResult = parsePnpmPackOutput(output.stdout, output.stderr, packagePath);
    const rawFiles = Array.isArray(pnpmResult.files) ? pnpmResult.files : [];
    const files = await Promise.all(
      rawFiles
        .filter((file) => file && typeof file === "object" && typeof file.path === "string")
        .map(async (file) => {
          const fileStats = await stat(join(stagingRoot, file.path));
          return {
            path: file.path,
            size: fileStats.size,
          };
        }),
    );
    const unpackedSize = files.reduce((total, file) => total + file.size, 0);
    const bytes = await readFile(tarballPath);
    const name = typeof pnpmResult.name === "string" ? pnpmResult.name : packageName;
    const version = typeof pnpmResult.version === "string" ? pnpmResult.version : packageVersion;

    return {
      entryCount: files.length,
      filename: tarballFilename,
      files,
      id: `${name}@${version}`,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      name,
      shasum: createHash("sha1").update(bytes).digest("hex"),
      size: bytes.length,
      unpackedSize,
      version,
    };
  }

  const output = await execFile("npm", ["pack", "--json", "--pack-destination", packDirectory], {
    cwd: packagePath,
    maxBuffer: 16 * 1024 * 1024,
  });
  const { stderr, stdout } = output;
  const results = parsePackOutput(stdout, stderr, packagePath);
  const packResult = Array.isArray(results) ? results[0] : null;

  if (!packResult || typeof packResult !== "object") {
    throw new Error(`Expected one pack result for "${packagePath}".`);
  }

  /*
   * `npm pack` doesn't understand pnpm's `catalog:` protocol, so any
   * `catalog:` ranges in the source manifest end up verbatim inside the
   * tarball — which then breaks `npm install` of that tarball with
   * `EUNSUPPORTEDPROTOCOL`. Rewrite the tarball's manifest to use the
   * concrete versions from the workspace catalog. When the source manifest
   * has no `catalog:` references this is a no-op.
   */
  if (typeof packResult.filename === "string") {
    const tarballPath = resolve(packDirectory, packResult.filename);

    await rewriteCatalogReferencesInTarball(tarballPath, packagePath);
    /*
     * Re-stat the tarball — rewriting the bundled manifest can change the
     * gzipped size that npm originally reported.
     */
    try {
      packResult.size = (await stat(tarballPath)).size;
    } catch {}
  }

  return packResult;
}

async function collectInstalledPackageSnapshot(input) {
  const installRoot = input.installRoot;
  await mkdir(installRoot, {
    recursive: true,
  });
  await writeFile(
    join(installRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "eve-package-install-footprint",
        private: true,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await execFile(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--no-save",
      "--prefer-offline",
      resolve(input.tarballPath),
    ],
    {
      cwd: installRoot,
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  const nodeModulesRoot = join(installRoot, "node_modules");
  const installedFiles = (await pathExists(nodeModulesRoot))
    ? await walkRegularFiles(nodeModulesRoot)
    : [];
  const installedPackageGraph = await collectInstalledPackageGraph(nodeModulesRoot);
  const installedSizeBytes = installedFiles.reduce((total, file) => total + file.size, 0);
  const installedPackageBytes = installedFiles.reduce((total, file) => {
    return readInstalledPackageName(file.relativePath) === input.packageName
      ? total + file.size
      : total;
  }, 0);

  return {
    installedDependencyBytes: installedSizeBytes - installedPackageBytes,
    installedDependencyEdgeCount: installedPackageGraph.installedDependencyEdgeCount,
    installedDistinctPackageNameCount: installedPackageGraph.installedDistinctPackageNameCount,
    installedFileCount: installedFiles.length,
    installedOptionalPeerEdgeCount: installedPackageGraph.installedOptionalPeerEdgeCount,
    installedPackageBytes,
    installedPackageInstanceCount: installedPackageGraph.installedPackageInstanceCount,
    installedSizeBytes,
    topInstalledPackages: summarizeInstalledPackages(installedFiles, {
      maxEntries: INSTALLED_PACKAGE_BREAKDOWN_MAX_ENTRIES,
      minBytes: INSTALLED_PACKAGE_BREAKDOWN_MIN_BYTES,
    }),
  };
}

export async function collectPublishedPackageReportFromPack(options) {
  const packageRoot = resolve(options.packageRoot);
  const packageJson = await readJson(resolve(packageRoot, "package.json"));
  const packageName =
    typeof packageJson.name === "string" ? packageJson.name : basename(packageRoot);
  const runtimeDependencies = readRuntimeDependencies(packageJson);
  const peerDependencies = readPeerDependencies(packageJson);
  const packResult = options.packResult;
  const tarballFilename = typeof packResult.filename === "string" ? packResult.filename : null;

  if (!tarballFilename) {
    throw new Error(`npm pack did not report a tarball filename for "${packageRoot}".`);
  }

  const packedFiles = Array.isArray(packResult.files)
    ? packResult.files
        .filter(
          (file) =>
            file &&
            typeof file === "object" &&
            typeof file.path === "string" &&
            typeof file.size === "number",
        )
        .map((file) => ({
          path: file.path,
          size: file.size,
        }))
    : [];
  const installedSnapshot = await collectInstalledPackageSnapshot({
    installRoot: options.installDirectory,
    packageName,
    tarballPath: options.tarballPath,
  });

  return {
    installedDependencyBytes: installedSnapshot.installedDependencyBytes,
    installedDependencyEdgeCount: installedSnapshot.installedDependencyEdgeCount,
    installedDistinctPackageNameCount: installedSnapshot.installedDistinctPackageNameCount,
    installedFileCount: installedSnapshot.installedFileCount,
    installedOptionalPeerEdgeCount: installedSnapshot.installedOptionalPeerEdgeCount,
    installedPackageBytes: installedSnapshot.installedPackageBytes,
    installedPackageInstanceCount: installedSnapshot.installedPackageInstanceCount,
    installedSizeBytes: installedSnapshot.installedSizeBytes,
    packageLabel: options.packageLabel ?? basename(packageRoot),
    packageName,
    packageRoot,
    packedSizeBytes: typeof packResult.size === "number" ? packResult.size : 0,
    peerDependencies,
    publishedFileCount: typeof packResult.entryCount === "number" ? packResult.entryCount : 0,
    tarballFilename,
    topInstalledPackages: installedSnapshot.topInstalledPackages,
    topPublishedFiles: summarizeTopPublishedFiles(packedFiles, 5),
    unpackedSizeBytes: typeof packResult.unpackedSize === "number" ? packResult.unpackedSize : 0,
    version: typeof packageJson.version === "string" ? packageJson.version : "0.0.0",
    runtimeDependencies,
  };
}

/**
 * Collects one package publish report from the package manifest and an
 * isolated pack/install snapshot.
 */
export async function collectPublishedPackageReport(options) {
  const packageRoot = resolve(options.packageRoot);
  const packDirectory = await mkdtemp(join(tmpdir(), "eve-package-pack-"));
  const installDirectory = await mkdtemp(join(tmpdir(), "eve-package-install-"));

  try {
    const packResult = await runPack(packageRoot, packDirectory, {
      skipPrepack: options.skipPrepack === true,
    });
    const tarballFilename = typeof packResult.filename === "string" ? packResult.filename : null;

    if (!tarballFilename) {
      throw new Error(`npm pack did not report a tarball filename for "${packageRoot}".`);
    }

    return collectPublishedPackageReportFromPack({
      installDirectory,
      packageLabel: options.packageLabel,
      packageRoot,
      packResult,
      tarballPath: join(packDirectory, tarballFilename),
    });
  } finally {
    await Promise.all([
      rm(packDirectory, {
        force: true,
        recursive: true,
      }),
      rm(installDirectory, {
        force: true,
        recursive: true,
      }),
    ]);
  }
}

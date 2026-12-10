import { cp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { createCompileMetadata } from "#compiler/artifacts.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import { compileAgent } from "#compiler/compile-agent.js";
import {
  assertPortableAgentEntryCode,
  assertPortableMetadata,
  canonicalHostRoots,
} from "#internal/portable/portable-guard.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { prepareAuthoredRuntimeModules } from "#internal/authored-runtime-modules.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { resolveRuntimeCompilerArtifactPaths } from "#runtime/loaders/bundled-artifacts.js";
import { copyJustBashSandboxTemplates } from "#internal/just-bash-template-staging.js";
import { prewarmAppSandboxes } from "#runtime/sandbox/prewarm.js";

type PrewarmAppSandboxesInput = Parameters<typeof prewarmAppSandboxes>[0];

/** Options for `compilePortableBundle`. */
export interface CompilePortableBundleInput {
  /** A path inside the authored app: its root (the directory with `agent/` and `package.json`) or any directory below it. */
  readonly startPath: string;
  /** Directory that receives `.eve/compile/`. Must not be the app root. */
  readonly outDir: string;
  readonly log?: (message: string) => void;
  /** Prepare the sandbox templates and write `sandbox-prepared-artifacts.json`. Defaults to `true`. */
  readonly prewarmSandboxes?: boolean;
  /** Replaces each sandbox provider's prepare step. For tests. */
  readonly prewarmDispatch?: PrewarmAppSandboxesInput["dispatch"];
}

/** Where `compilePortableBundle` wrote the bundle. */
export interface PortableBundle {
  readonly bundleFormatVersion: number;
  /** `<outDir>/.eve/compile`: copy it next to the app's `node_modules` to run the bundle. */
  readonly compileDirectoryPath: string;
  readonly agentName: string;
}

/**
 * Compiles an app into a bundle that runs from any directory: it contains no host-local
 * path, and its only imports are bare package specifiers resolved from where it is installed.
 */
export async function compilePortableBundle(
  input: CompilePortableBundleInput,
): Promise<PortableBundle> {
  const outDir = resolve(input.outDir);
  const compiled = await compileAgent({ startPath: input.startPath });
  const target = resolveRuntimeCompilerArtifactPaths(outDir).compileDirectoryPath;
  if (await outputReplacesSource(target, compiled.paths.compileDirectoryPath)) {
    throw new Error(
      "compilePortableBundle: outDir must not resolve to the app's own .eve/compile.",
    );
  }
  const prepared = await prepareAuthoredRuntimeModules({
    agentEntryPath: compiled.paths.agentEntryPath,
    appRoot: compiled.project.appRoot,
    graph: compiled.graph,
    hostMetadata: compiled.hostMetadata,
    portable: true,
  });
  const hostRoots = await canonicalHostRoots([compiled.project.appRoot, resolvePackageRoot()]);
  await assertPortableAgentEntryCode(prepared.agentEntryCode, hostRoots);

  await writeFile(compiled.paths.agentEntryPath, prepared.agentEntryCode);
  const metadata = {
    ...createCompileMetadata({
      agentEntrySource: prepared.agentEntryCode,
      appRoot: compiled.project.appRoot,
      diagnosticsArtifactJson: await readFile(compiled.paths.diagnosticsPath, "utf8"),
      diagnosticsSummary: compiled.metadata.discovery.summary,
      discoveryManifestJson: await readFile(compiled.paths.discoveryManifestPath, "utf8"),
      paths: compiled.paths,
    }),
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
  };
  await writeFile(compiled.paths.compileMetadataPath, `${JSON.stringify(metadata, null, 2)}\n`);

  if (input.prewarmSandboxes !== false) {
    await prewarmAppSandboxes({
      appRoot: compiled.project.appRoot,
      dispatch: input.prewarmDispatch,
      log: input.log,
    });
  }

  await rm(target, { force: true, recursive: true });
  await mkdir(join(target, ".."), { recursive: true });
  await cp(compiled.paths.compileDirectoryPath, target, {
    recursive: true,
    verbatimSymlinks: true,
  });
  await copyJustBashSandboxTemplates({
    compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(compiled.project.appRoot),
    sourceAppRoot: compiled.project.appRoot,
    targetAppRoots: [outDir],
  });
  await assertPortableMetadata(target, hostRoots);

  return {
    agentName: compiled.hostMetadata.agentName,
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
    compileDirectoryPath: target,
  };
}

async function outputReplacesSource(target: string, source: string): Promise<boolean> {
  const canonicalTarget = await canonicalPath(target);
  const canonicalSource = await realpath(source);
  const fromTarget = relative(canonicalTarget, canonicalSource);
  return !fromTarget.startsWith("..") && !isAbsolute(fromTarget);
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalPath(parent), relative(parent, path));
  }
}

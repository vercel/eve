import { execFile } from "node:child_process";
import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";

import { EXTENSION_COMPATIBILITY_MANIFEST_FILENAME } from "#compiler/extension-compatibility.js";
import {
  isAuthoredTestPath,
  SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS,
} from "#discover/filesystem.js";
import { type AgentSourceManifest, sourcesOf } from "#discover/manifest.js";
import {
  bundleExtensionDistributionGraph,
  type ExtensionDistributionGraphEntry,
} from "#internal/authored-module-loader.js";
import { isErrnoCode } from "#shared/guards.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export async function emitExtensionDistribution(input: {
  readonly appRoot: string;
  readonly declarationModule: ModuleSourceRef;
  readonly declarationsRoot: string;
  readonly manifest: AgentSourceManifest;
  readonly runtimeDependencies: readonly string[];
  readonly shortName: string;
  readonly sourceRoot: string;
  readonly stagedDistRoot: string;
  readonly stagedOutDir: string;
  readonly transactionRoot: string;
}): Promise<readonly string[]> {
  const resourceRoots = collectExtensionResourceRoots(input.manifest).map((root) =>
    relative(input.sourceRoot, root).replaceAll("\\", "/"),
  );
  const sourceFiles = await collectExtensionSourceFiles(input.sourceRoot, resourceRoots);
  const authoredModules = sourceFiles.filter((file) => isAuthoredModule(file.logicalPath));
  const moduleFiles = authoredModules.filter(
    (file) => !resourceRoots.some((root) => file.logicalPath.startsWith(`${root}/`)),
  );
  await copyDistributionDataFiles({
    files: sourceFiles,
    moduleLogicalPaths: new Set(moduleFiles.map((file) => file.logicalPath)),
    stagedDistRoot: input.stagedDistRoot,
  });
  const entries = await createDistributionEntries({ ...input, moduleFiles });
  const [bundle, declarations] = await Promise.allSettled([
    bundleExtensionDistributionGraph({
      entries,
      packageRoot: input.appRoot,
      runtimeDependencies: input.runtimeDependencies,
    }),
    emitExtensionDeclarations({
      appRoot: input.appRoot,
      declarationsRoot: input.declarationsRoot,
      inputs: authoredModules.map((file) => file.absolutePath),
      moduleLogicalPaths: moduleFiles.map((file) => file.logicalPath),
      sourceRoot: input.sourceRoot,
    }),
  ]);
  if (bundle.status === "rejected") throw bundle.reason;
  if (declarations.status === "rejected") throw declarations.reason;
  const emitted = bundle.value;
  for (const [fileName, code] of emitted.files) {
    const outputPath = join(input.stagedOutDir, fileName);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, code, "utf8");
  }

  if (moduleFiles.length > 0) {
    await cp(
      join(input.declarationsRoot, relative(input.appRoot, input.sourceRoot)),
      input.stagedDistRoot,
      { recursive: true },
    );
  }
  await emitDeclarationBarrels(input);
  return emitted.imports;
}

function collectExtensionResourceRoots(manifest: AgentSourceManifest): string[] {
  return [
    ...manifest.sandboxWorkspaces.map((workspace) => workspace.sourcePath),
    ...sourcesOf(manifest, "skill").flatMap((skill) =>
      skill.sourceKind === "skill-package" ? [skill.rootPath] : [],
    ),
    ...manifest.subagents.flatMap((subagent) => collectExtensionResourceRoots(subagent.manifest)),
  ];
}

export class ExtensionOutputRestoreError extends Error {
  readonly preservedOutputPath: string;

  constructor(preservedOutputPath: string, options: { cause: unknown }) {
    super(
      `Publishing the extension build output failed, and the previous output could not be restored. It is preserved at "${preservedOutputPath}".`,
      options,
    );
    this.name = "ExtensionOutputRestoreError";
    this.preservedOutputPath = preservedOutputPath;
  }
}

export async function replaceExtensionBuildOutput(input: {
  readonly outDir: string;
  readonly stagedOutDir: string;
  readonly transactionRoot: string;
}): Promise<void> {
  await mkdir(dirname(input.outDir), { recursive: true });
  const previousOutDir = join(input.transactionRoot, "previous-output");
  let hadPreviousOutput = false;
  try {
    await rename(input.outDir, previousOutDir);
    hadPreviousOutput = true;
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  try {
    await rename(input.stagedOutDir, input.outDir);
  } catch (error) {
    if (hadPreviousOutput) {
      try {
        await rename(previousOutDir, input.outDir);
      } catch {
        throw new ExtensionOutputRestoreError(previousOutDir, { cause: error });
      }
    }
    throw error;
  }
}

interface ExtensionSourceFile {
  readonly absolutePath: string;
  readonly logicalPath: string;
}

interface BarrelReexport {
  readonly name: string;
  readonly specifier: string;
}

async function collectExtensionSourceFiles(
  sourceRoot: string,
  resourceRoots: readonly string[],
  directory = sourceRoot,
): Promise<ExtensionSourceFile[]> {
  const files: ExtensionSourceFile[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolutePath = join(directory, entry.name);
    const logicalPath = relative(sourceRoot, absolutePath).replaceAll("\\", "/");
    if (
      isAuthoredTestPath(logicalPath) &&
      !resourceRoots.some((root) => logicalPath.startsWith(`${root}/`))
    ) {
      continue;
    }
    if (entry.isDirectory()) {
      files.push(...(await collectExtensionSourceFiles(sourceRoot, resourceRoots, absolutePath)));
    } else if (entry.isFile()) {
      if (logicalPath === EXTENSION_COMPATIBILITY_MANIFEST_FILENAME) {
        throw new Error(
          `The extension source cannot contain "${EXTENSION_COMPATIBILITY_MANIFEST_FILENAME}"; eve reserves it for generated compatibility metadata.`,
        );
      }
      files.push({ absolutePath, logicalPath });
    } else {
      throw new Error(
        `Extension source entry "${absolutePath}" must be a regular file or directory.`,
      );
    }
  }
  return files.sort((left, right) => left.logicalPath.localeCompare(right.logicalPath));
}

function isAuthoredModule(logicalPath: string): boolean {
  return (
    !/\.d\.[cm]?ts$/.test(logicalPath) &&
    SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS.some((extension) => logicalPath.endsWith(extension))
  );
}

async function copyDistributionDataFiles(input: {
  readonly files: readonly ExtensionSourceFile[];
  readonly moduleLogicalPaths: ReadonlySet<string>;
  readonly stagedDistRoot: string;
}): Promise<void> {
  await Promise.all(
    input.files
      .filter((file) => !input.moduleLogicalPaths.has(file.logicalPath))
      .map(async (file) => {
        const outputPath = join(input.stagedDistRoot, file.logicalPath);
        await mkdir(dirname(outputPath), { recursive: true });
        await cp(file.absolutePath, outputPath);
      }),
  );
}

async function createDistributionEntries(input: {
  readonly declarationModule: ModuleSourceRef;
  readonly manifest: AgentSourceManifest;
  readonly moduleFiles: readonly ExtensionSourceFile[];
  readonly shortName: string;
  readonly sourceRoot: string;
  readonly stagedDistRoot: string;
  readonly stagedOutDir: string;
  readonly transactionRoot: string;
}): Promise<ExtensionDistributionGraphEntry[]> {
  const outputPrefix = relative(input.stagedOutDir, input.stagedDistRoot).replaceAll("\\", "/");
  const entries = input.moduleFiles.map((file) => ({
    name: `${outputPrefix}/${stripAuthoredModuleExtension(file.logicalPath)}`,
    path: file.absolutePath,
  }));
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) {
      throw new Error(`Multiple extension modules emit the same path "${entry.name}.mjs".`);
    }
    names.add(entry.name);
  }

  const barrelRoot = join(input.transactionRoot, "barrels");
  const declarationSpecifier = join(input.sourceRoot, input.declarationModule.logicalPath);
  entries.push(
    await stageBarrel({
      path: join(barrelRoot, "index.mjs"),
      name: "index",
      reexports: [
        { name: "default", specifier: declarationSpecifier },
        { name: input.shortName, specifier: declarationSpecifier },
      ],
    }),
    await stageBarrel({
      path: join(barrelRoot, "tools.mjs"),
      name: "tools/index",
      reexports: sourcesOf(input.manifest, "tool").map((tool) => ({
        name: toolExportName(tool.logicalPath),
        specifier: join(input.sourceRoot, tool.logicalPath),
      })),
    }),
  );
  return entries;
}

async function stageBarrel(input: {
  readonly path: string;
  readonly name: string;
  readonly reexports: readonly BarrelReexport[];
}): Promise<ExtensionDistributionGraphEntry> {
  const fromDirectory = dirname(input.path);
  await writeBarrelModule({
    path: input.path,
    reexports: input.reexports.map((reexport) => ({
      name: reexport.name,
      specifier: relativeImport(fromDirectory, reexport.specifier),
    })),
  });
  return { name: input.name, path: input.path };
}

async function emitDeclarationBarrels(input: {
  readonly declarationModule: ModuleSourceRef;
  readonly manifest: AgentSourceManifest;
  readonly shortName: string;
  readonly stagedDistRoot: string;
  readonly stagedOutDir: string;
}): Promise<void> {
  const declarationSpecifier = toDeclarationSpecifier(
    relativeImport(
      input.stagedOutDir,
      join(input.stagedDistRoot, input.declarationModule.logicalPath),
    ),
  );
  const toolsOutDir = join(input.stagedOutDir, "tools");
  await writeBarrelModule({
    path: join(input.stagedOutDir, "index.d.ts"),
    reexports: [
      { name: "default", specifier: declarationSpecifier },
      { name: input.shortName, specifier: declarationSpecifier },
    ],
  });
  await writeBarrelModule({
    path: join(toolsOutDir, "index.d.ts"),
    reexports: sourcesOf(input.manifest, "tool").map((tool) => ({
      name: toolExportName(tool.logicalPath),
      specifier: toDeclarationSpecifier(
        relativeImport(toolsOutDir, join(input.stagedDistRoot, tool.logicalPath)),
      ),
    })),
  });
}

async function writeBarrelModule(input: {
  readonly path: string;
  readonly reexports: readonly BarrelReexport[];
}): Promise<void> {
  await mkdir(dirname(input.path), { recursive: true });
  const lines = input.reexports.map(({ name, specifier }) =>
    name === "default"
      ? `export { default } from ${JSON.stringify(specifier)};`
      : `export { default as ${name} } from ${JSON.stringify(specifier)};`,
  );
  const header = input.path.endsWith(".d.ts")
    ? ["// Generated by eve. Do not edit by hand.", ""]
    : [];
  await writeFile(input.path, [...header, ...lines, ""].join("\n"), "utf8");
}

export function toJsIdentifier(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

function stripAuthoredModuleExtension(logicalPath: string): string {
  for (const extension of SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS) {
    if (logicalPath.endsWith(extension)) {
      return logicalPath.slice(0, logicalPath.length - extension.length);
    }
  }
  return logicalPath;
}

function toolExportName(logicalPath: string): string {
  return toJsIdentifier(stripAuthoredModuleExtension(logicalPath).replace(/^tools\//, ""));
}

function relativeImport(fromDir: string, targetPath: string): string {
  const rel = relative(fromDir, targetPath).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function toDeclarationSpecifier(specifier: string): string {
  return specifier
    .replace(/\.mts$/, ".mjs")
    .replace(/\.cts$/, ".cjs")
    .replace(/\.tsx?$/, ".js");
}

async function emitExtensionDeclarations(input: {
  readonly appRoot: string;
  readonly declarationsRoot: string;
  readonly inputs: readonly string[];
  readonly moduleLogicalPaths: readonly string[];
  readonly sourceRoot: string;
}): Promise<void> {
  const tsconfigPath = join(input.appRoot, "tsconfig.json");
  const hasTsConfig = await stat(tsconfigPath)
    .then((entry) => entry.isFile())
    .catch(() => false);
  const sharedArguments = [
    "--declaration",
    "--emitDeclarationOnly",
    "--noEmit",
    "false",
    "--noEmitOnError",
    "true",
    "--rootDir",
    input.appRoot,
    "--outDir",
    input.declarationsRoot,
    "--pretty",
    "false",
  ];
  const arguments_ = hasTsConfig
    ? ["--project", tsconfigPath, ...sharedArguments]
    : [
        ...sharedArguments,
        "--allowJs",
        "--checkJs",
        "false",
        "--module",
        "esnext",
        "--moduleResolution",
        "bundler",
        "--target",
        "ES2022",
        "--skipLibCheck",
        "true",
        ...input.inputs,
      ];

  try {
    await promisify(execFile)(
      process.execPath,
      [await resolveTypeScriptBinary(input.appRoot), ...arguments_],
      { cwd: input.appRoot, maxBuffer: 10 * 1024 * 1024 },
    );
  } catch (error) {
    const output = declarationEmitOutput(error);
    throw new Error(
      `Cannot emit extension declarations${output.length > 0 ? `:\n${output}` : "."}`,
      { cause: error },
    );
  }

  await assertModuleDeclarationsEmitted(input);
}

async function assertModuleDeclarationsEmitted(input: {
  readonly appRoot: string;
  readonly declarationsRoot: string;
  readonly moduleLogicalPaths: readonly string[];
  readonly sourceRoot: string;
}): Promise<void> {
  const sourceRelativePath = relative(input.appRoot, input.sourceRoot);
  const missing = (
    await Promise.all(
      input.moduleLogicalPaths.map(async (logicalPath) => {
        const declarationPath = join(
          input.declarationsRoot,
          sourceRelativePath,
          declarationLogicalPath(logicalPath),
        );
        const emitted = await stat(declarationPath)
          .then((entry) => entry.isFile())
          .catch(() => false);
        return emitted ? undefined : logicalPath;
      }),
    )
  ).filter((logicalPath): logicalPath is string => logicalPath !== undefined);

  if (missing.length === 0) return;
  if (missing.length === input.moduleLogicalPaths.length) {
    throw new Error(
      `TypeScript emitted no declarations for "${sourceRelativePath}". Ensure the package tsconfig.json \`include\` covers every module under \`eve.extension.source\`.`,
    );
  }

  const label = missing.length === 1 ? "module" : "modules";
  throw new Error(
    `TypeScript emitted no declaration for extension ${label} ${missing.map((logicalPath) => JSON.stringify(logicalPath)).join(", ")}. Include ${missing.length === 1 ? "it" : "them"} in the package tsconfig.json before publishing the extension.`,
  );
}

function declarationLogicalPath(logicalPath: string): string {
  if (logicalPath.endsWith(".mts") || logicalPath.endsWith(".mjs")) {
    return `${logicalPath.slice(0, -4)}.d.mts`;
  }
  if (logicalPath.endsWith(".cts") || logicalPath.endsWith(".cjs")) {
    return `${logicalPath.slice(0, -4)}.d.cts`;
  }
  if (logicalPath.endsWith(".ts") || logicalPath.endsWith(".js")) {
    return `${logicalPath.slice(0, -3)}.d.ts`;
  }
  throw new Error(`Unsupported extension module path "${logicalPath}".`);
}

function declarationEmitOutput(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const processError = error as Error & { stdout?: string; stderr?: string };
  return [processError.stdout, processError.stderr, processError.message]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n")
    .trim();
}

async function resolveTypeScriptBinary(appRoot: string): Promise<string> {
  for (const from of [join(appRoot, "package.json"), import.meta.url]) {
    let manifestPath: string;
    try {
      manifestPath = createRequire(from).resolve("typescript/package.json");
    } catch {
      continue;
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const binField = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.tsc;
    if (binField !== undefined) {
      return join(dirname(manifestPath), binField);
    }
  }
  throw new Error(
    "Cannot build an eve extension without TypeScript. Add `typescript` to the package's devDependencies.",
  );
}

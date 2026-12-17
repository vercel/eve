import { cp, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { EXTENSION_COMPATIBILITY_MANIFEST_FILENAME } from "#shared/extension-compatibility.js";
import {
  isAuthoredTestPath,
  SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS,
} from "#discover/filesystem.js";
import { type AgentSourceManifest, sourcesOf } from "#discover/manifest.js";
import {
  bundleExtensionDistributionGraph,
  type ExtensionDistributionGraphEntry,
} from "#internal/authored-module-loader.js";
import { parseWithRolldownAst } from "#internal/bundler/rolldown.js";
import { emitExtensionDeclarations } from "#internal/nitro/host/extension-declarations.js";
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
  const candidateModuleFiles = sourceFiles.filter(
    (file) =>
      isAuthoredModule(file.logicalPath) &&
      !resourceRoots.some((root) => file.logicalPath.startsWith(`${root}/`)),
  );
  const rawOnlyLogicalPaths = await collectRawOnlyAssetLogicalPaths({
    candidateModuleFiles,
    declarationLogicalPath: input.declarationModule.logicalPath,
    manifest: input.manifest,
    sourceRoot: input.sourceRoot,
  });
  const moduleFiles = candidateModuleFiles.filter(
    (file) => !rawOnlyLogicalPaths.has(file.logicalPath),
  );
  await copyDistributionDataFiles({
    files: sourceFiles,
    moduleLogicalPaths: new Set(candidateModuleFiles.map((file) => file.logicalPath)),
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

  const sourceRelativePath = relative(input.appRoot, input.sourceRoot);
  try {
    await cp(join(input.declarationsRoot, sourceRelativePath), input.stagedDistRoot, {
      recursive: true,
    });
  } catch (error) {
    if (!isFileSystemError(error, "ENOENT")) throw error;
    throw new Error(
      `TypeScript emitted no declarations for "${sourceRelativePath}". Ensure the package tsconfig.json \`include\` covers every module under \`eve.extension.source\`.`,
      { cause: error },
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
    if (!isFileSystemError(error, "ENOENT")) throw error;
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
    )
      continue;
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

type RelativeImport = { readonly asset: boolean; readonly path: string };

type AstNode = { readonly type: string; readonly [key: string]: unknown };

const IMPORT_SOURCE_NODE_TYPES = new Set([
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "ImportDeclaration",
]);

function isAstNode(value: unknown): value is AstNode {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { readonly type?: unknown }).type === "string"
  );
}

function stringLiteral(node: unknown): string | undefined {
  return isAstNode(node) && node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
}

function keyName(node: unknown): string | undefined {
  if (isAstNode(node) && node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return stringLiteral(node);
}

function hasAssetTypeEntry(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!isAstNode(entry) || keyName(entry.key) !== "type") return false;
    const type = stringLiteral(entry.value);
    return type === "text" || type === "bytes";
  });
}

function importOptionsWithEntries(options: unknown): unknown {
  if (!isAstNode(options) || options.type !== "ObjectExpression") return undefined;
  if (!Array.isArray(options.properties)) return undefined;
  const withProperty = options.properties.find(
    (property) => isAstNode(property) && keyName(property.key) === "with",
  );
  if (!isAstNode(withProperty) || !isAstNode(withProperty.value)) return undefined;
  return withProperty.value.type === "ObjectExpression" ? withProperty.value.properties : undefined;
}

function addRelativeImport(imports: RelativeImport[], source: unknown, attributed: boolean): void {
  const specifier = stringLiteral(source);
  if (!specifier?.startsWith(".")) return;
  if (specifier.endsWith("?raw")) {
    imports.push({ asset: true, path: specifier.slice(0, -4) });
    return;
  }
  imports.push({ asset: attributed, path: specifier });
}

function collectRelativeImportsFromAst(node: unknown, imports: RelativeImport[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectRelativeImportsFromAst(child, imports);
    return;
  }
  if (!isAstNode(node)) return;
  if (IMPORT_SOURCE_NODE_TYPES.has(node.type)) {
    addRelativeImport(imports, node.source, hasAssetTypeEntry(node.attributes));
  } else if (node.type === "ImportExpression") {
    addRelativeImport(
      imports,
      node.source,
      hasAssetTypeEntry(importOptionsWithEntries(node.options)),
    );
  }
  for (const value of Object.values(node)) {
    if (value !== null && typeof value === "object") collectRelativeImportsFromAst(value, imports);
  }
}

async function collectRelativeImports(file: ExtensionSourceFile): Promise<RelativeImport[]> {
  const code = await readFile(file.absolutePath, "utf8");
  let ast: unknown;
  try {
    ast = await parseWithRolldownAst(file.absolutePath, code);
  } catch {
    return [];
  }
  const imports: RelativeImport[] = [];
  collectRelativeImportsFromAst(ast, imports);
  return imports;
}

async function collectRawOnlyAssetLogicalPaths(input: {
  readonly candidateModuleFiles: readonly ExtensionSourceFile[];
  readonly declarationLogicalPath: string;
  readonly manifest: AgentSourceManifest;
  readonly sourceRoot: string;
}): Promise<ReadonlySet<string>> {
  const candidateByLogicalPath = new Map(
    input.candidateModuleFiles.map((file) => [file.logicalPath, file]),
  );
  const sources = await Promise.all(
    input.candidateModuleFiles.map(async (file) => ({
      file,
      imports: await collectRelativeImports(file),
    })),
  );
  const rawTargets = new Set<string>();
  for (const { file, imports } of sources) {
    for (const specifier of imports) {
      if (!specifier.asset) continue;
      const target = relative(
        input.sourceRoot,
        resolve(dirname(file.absolutePath), specifier.path),
      ).replaceAll("\\", "/");
      if (candidateByLogicalPath.has(target)) rawTargets.add(target);
    }
  }
  if (rawTargets.size === 0) return rawTargets;

  const protectedLogicalPaths = new Set<string>([
    input.declarationLogicalPath,
    ...collectManifestModuleLogicalPaths(input.manifest, input.sourceRoot),
  ]);
  for (const { file, imports } of sources) {
    if (rawTargets.has(file.logicalPath)) continue;
    for (const specifier of imports) {
      if (specifier.asset) continue;
      const target = relative(
        input.sourceRoot,
        resolve(dirname(file.absolutePath), specifier.path),
      ).replaceAll("\\", "/");
      if (candidateByLogicalPath.has(target)) protectedLogicalPaths.add(target);
    }
  }

  for (const target of protectedLogicalPaths) rawTargets.delete(target);
  return rawTargets;
}

function collectManifestModuleLogicalPaths(
  manifest: AgentSourceManifest,
  sourceRoot: string,
): string[] {
  const paths: string[] = [];
  for (const kind of [
    "channel",
    "connection",
    "hook",
    "instructions",
    "schedule",
    "skill",
    "tool",
  ] as const) {
    for (const entry of sourcesOf(manifest, kind)) {
      if ("absolutePath" in entry && typeof entry.absolutePath === "string") {
        paths.push(relative(sourceRoot, entry.absolutePath).replaceAll("\\", "/"));
      }
    }
  }
  for (const subagent of manifest.subagents) {
    paths.push(...collectManifestModuleLogicalPaths(subagent.manifest, sourceRoot));
  }
  return paths;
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
  entries.push(
    await stageExtensionEntryBarrel({
      barrelPath: join(barrelRoot, "index.mjs"),
      declarationPath: join(input.sourceRoot, input.declarationModule.logicalPath),
      name: "index",
      outputPrefix,
      shortName: input.shortName,
    }),
    await stageRuntimeBarrel({
      barrelPath: join(barrelRoot, "tools.mjs"),
      name: "tools/index",
      reexports: sourcesOf(input.manifest, "tool").map((tool) => ({
        name: toolExportName(tool.logicalPath),
        path: join(input.sourceRoot, tool.logicalPath),
      })),
    }),
  );
  return entries;
}

async function stageExtensionEntryBarrel(input: {
  readonly barrelPath: string;
  readonly declarationPath: string;
  readonly name: string;
  readonly outputPrefix: string;
  readonly shortName: string;
}): Promise<ExtensionDistributionGraphEntry> {
  await mkdir(dirname(input.barrelPath), { recursive: true });
  const specifier = relativeImport(dirname(input.barrelPath), input.declarationPath);
  const lines = [
    `import _ext from ${JSON.stringify(specifier)};`,
    `const _extUrl = typeof import.meta.url === "string" ? new URL(${JSON.stringify(`./${input.outputPrefix}`)}, import.meta.url) : undefined;`,
    `const _extRoot = _extUrl?.protocol === "file:" ? decodeURIComponent(_extUrl.pathname).replace(/^\\/([A-Za-z]:\\/)/, "$1") : undefined;`,
    `if (_extRoot !== undefined && (typeof _ext === "function" || (typeof _ext === "object" && _ext !== null))) {`,
    `  Object.defineProperty(_ext, Symbol.for("eve.extension-source-root"), {`,
    `    configurable: true,`,
    `    enumerable: false,`,
    `    value: _extRoot,`,
    `  });`,
    `}`,
    `export default _ext;`,
    `export { _ext as ${input.shortName} };`,
  ];
  await writeFile(input.barrelPath, `${lines.join("\n")}\n`, "utf8");
  return { name: input.name, path: input.barrelPath };
}

async function stageRuntimeBarrel(input: {
  readonly barrelPath: string;
  readonly name: string;
  readonly reexports: readonly { readonly name: string; readonly path: string }[];
}): Promise<ExtensionDistributionGraphEntry> {
  await mkdir(dirname(input.barrelPath), { recursive: true });
  const lines = input.reexports.map((reexport) =>
    reexportLine(reexport.name, relativeImport(dirname(input.barrelPath), reexport.path)),
  );
  await writeFile(input.barrelPath, `${lines.join("\n")}\n`, "utf8");
  return { name: input.name, path: input.barrelPath };
}

async function emitDeclarationBarrels(input: {
  readonly declarationModule: ModuleSourceRef;
  readonly manifest: AgentSourceManifest;
  readonly shortName: string;
  readonly stagedDistRoot: string;
  readonly stagedOutDir: string;
}): Promise<void> {
  await mkdir(join(input.stagedOutDir, "tools"), { recursive: true });
  const declarationSpecifier = relativeImport(
    input.stagedOutDir,
    join(input.stagedDistRoot, input.declarationModule.logicalPath),
  );
  await writeDeclarationBarrel({
    path: join(input.stagedOutDir, "index.d.ts"),
    reexports: [
      { name: "default", specifier: declarationSpecifier },
      { name: input.shortName, specifier: declarationSpecifier },
    ],
  });
  await writeDeclarationBarrel({
    path: join(input.stagedOutDir, "tools", "index.d.ts"),
    reexports: sourcesOf(input.manifest, "tool").map((tool) => ({
      name: toolExportName(tool.logicalPath),
      specifier: relativeImport(
        join(input.stagedOutDir, "tools"),
        join(input.stagedDistRoot, tool.logicalPath),
      ),
    })),
  });
}

async function writeDeclarationBarrel(input: {
  readonly path: string;
  readonly reexports: readonly { readonly name: string; readonly specifier: string }[];
}): Promise<void> {
  const lines = input.reexports.map((reexport) =>
    reexportLine(reexport.name, toDeclarationSpecifier(reexport.specifier)),
  );
  await writeFile(
    input.path,
    ["// Generated by eve. Do not edit by hand.", "", ...lines, ""].join("\n"),
    "utf8",
  );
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
  const name = stripAuthoredModuleExtension(logicalPath).replace(/^tools\//, "");
  const sanitized = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

function relativeImport(fromDir: string, targetPath: string): string {
  const rel = relative(fromDir, targetPath).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function reexportLine(name: string, specifier: string): string {
  return name === "default"
    ? `export { default } from ${JSON.stringify(specifier)};`
    : `export { default as ${name} } from ${JSON.stringify(specifier)};`;
}

function toDeclarationSpecifier(specifier: string): string {
  return specifier
    .replace(/\.mts$/, ".mjs")
    .replace(/\.cts$/, ".cjs")
    .replace(/\.tsx?$/, ".js");
}

function isFileSystemError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

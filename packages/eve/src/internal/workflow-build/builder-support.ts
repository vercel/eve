import { WORKFLOW_REGISTRY_GLOBAL } from "#hosts/workflow/runtime/workflow-registry.js";
import { builtinModules } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

import { type AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { resolveEffectiveWorkflowVm } from "#shared/workflow-vm.js";
import type { ExtensionMountMetadata } from "#shared/host-metadata.js";
import { atomicWriteFile } from "#shared/atomic-write-file.js";

import {
  normalizeEsmImportSpecifier,
  stringifyNitroDataImportSpecifier,
} from "#internal/application/import-specifier.js";
import { resolvePackageRoot, resolveWorkflowModulePath } from "#internal/application/package.js";
import {
  extensionModuleType,
  parseExtensionMountId,
  resolveExtensionMountForId,
  tagExtensionMountId,
  type WorkflowExtensionMount,
} from "#internal/bundler/extension-mount-plugin.js";
import { stripUnusedNodeEsmCompatBanner } from "#internal/node-esm-compat-banner.js";
import { workflowTransformFilename } from "#internal/workflow-build/workflow-file-identity.js";
import {
  applyWorkflowTransform,
  getImportPath,
  type WorkflowManifest,
} from "#internal/workflow-build/workflow-builders.js";

export const WORKFLOW_VIRTUAL_ENTRY_ID = "\0eve-workflow-entry";
export const WORKFLOW_FLOW_ASSETS_DIR = "__workflow_assets";
export const WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER = "__EVE_WORKFLOW_ASSETS_DIR__";

export interface AuthoredWorkflowModules {
  readonly directiveModules: readonly string[];
  readonly workflowModules: readonly string[];
}

export interface WorkflowBundleBuilderOptions {
  readonly authoredWorkflowModules?: AuthoredWorkflowModules;
  readonly extensionMounts?: readonly ExtensionMountMetadata[];
  readonly extensionOverridePaths?: ReadonlyMap<string, string>;
  readonly workflowVm?: AgentWorkflowVmDefinition;
  agentName: string;
  appRoot: string;
  compiledArtifactsBootstrapPath: string;
  outDir: string;
  rootDir: string;
  includeTestFixtures?: boolean;
  inlineSourcemap?: boolean;
}
const NODE_BUILTIN_MODULES = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => `node:${moduleName}`),
]);
export const WORKFLOW_SOURCE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

export function isWorkflowSourceFile(fileName: string): boolean {
  return WORKFLOW_SOURCE_EXTENSIONS.includes(extname(fileName));
}
const IGNORED_INPUT_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".vercel",
  ".workflow-vitest",
  ".well-known",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".yarn",
  ".pnpm-store",
]);

export interface WorkflowBundleBuilderConfig {
  readonly dirs: readonly string[];
  readonly projectRoot: string;
  readonly workingDir: string;
}

export interface WorkflowBundleDiscoveredEntries {
  readonly discoveredSerdeFiles: string[];
  readonly discoveredSteps: string[];
  readonly discoveredWorkflows: string[];
}

export interface WorkflowBundleCreateWorkflowsBundleOptions {
  readonly appWorkflowFiles: readonly string[];
  readonly frameworkSerdeFiles: readonly string[];
  readonly frameworkWorkflowFiles: readonly string[];
  readonly outfile: string;
  readonly stepRegistrationsPath: string;
}

export interface WorkflowBundleCreateWorkflowsBundleResult {
  readonly manifest: WorkflowManifest;
  readonly quickjsAssetsDir?: string;
}

interface WorkflowGraph {
  readonly edges: readonly unknown[];
  readonly nodes: readonly unknown[];
}

interface WorkflowRolldownPlugin {
  readonly name: string;
  readonly resolveId?: (source: string, importer?: string) => unknown;
  readonly load?: (id: string) => unknown;
  readonly transform?: (code: string, id: string) => unknown;
}

export async function collectWorkflowInputFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(directory: string): Promise<void> {
    let entries: Array<{
      isDirectory(): boolean;
      isFile(): boolean;
      name: string;
    }>;

    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return;
      }

      throw error;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_INPUT_DIRECTORIES.has(entry.name)) {
          await visit(join(directory, entry.name));
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (isWorkflowSourceFile(entry.name)) {
        files.push(join(directory, entry.name));
      }
    }
  }

  await visit(root);
  return files;
}

export function createWorkflowImport(filePath: string, workingDir: string): string {
  const parsed = parseExtensionMountId(filePath);
  if (parsed.mountId !== undefined) {
    return `import ${JSON.stringify(tagExtensionMountId(parsed.filePath, parsed.mountId))};`;
  }

  const { importPath, isPackage } = getImportPath(filePath, workingDir);

  if (isPackage) {
    return `import ${JSON.stringify(importPath)};`;
  }

  return `import ${JSON.stringify(toRelativeImportSpecifier(workingDir, filePath))};`;
}

export function createWorkflowVirtualEntryPlugin(source: string): WorkflowRolldownPlugin {
  return {
    name: "eve-workflow-virtual-entry",
    resolveId(id: string) {
      if (id === WORKFLOW_VIRTUAL_ENTRY_ID) {
        return { id };
      }

      return undefined;
    },
    load(id: string) {
      if (id !== WORKFLOW_VIRTUAL_ENTRY_ID) {
        return undefined;
      }

      return {
        code: source,
        moduleSideEffects: true,
        moduleType: "js",
      };
    },
  };
}

export function createWorkflowDriverAliasPlugin(workingDir: string): WorkflowRolldownPlugin {
  return {
    name: "eve-workflow-driver-aliases",
    resolveId(source: string, importer?: string) {
      if (source === "workflow/errors") {
        return resolveWorkflowModulePath(source);
      }

      if (
        source === "eve/workflow/api" ||
        source === "workflow/api" ||
        source === "workflow/runtime"
      ) {
        const via = importer ? ` (imported by "${importer}")` : "";
        throw new Error(
          `Workflow bundle cannot import "${source}"${via}: the runtime API is not available ` +
            `inside a workflow body. Call it from a "use step" function and await that step from the body.`,
        );
      }

      if (source === "eve/extension") {
        return resolveFirstExistingPath([
          join(workingDir, "src", "public", "extension", "index.ts"),
          join(workingDir, "dist", "src", "public", "extension", "index.js"),
        ]);
      }

      if (
        source !== "eve/workflow" &&
        source !== "eve/experimental/workflow" &&
        source !== "workflow"
      ) {
        return undefined;
      }

      return resolveFirstExistingPath([
        join(workingDir, "src", "internal", "workflow-build", "workflow-core-shim.ts"),
        join(workingDir, "dist", "src", "internal", "workflow-build", "workflow-core-shim.js"),
      ]);
    },
  };
}

export function createEvePackageImportsPlugin(workingDir: string): WorkflowRolldownPlugin {
  const roots = [...new Set([workingDir, resolvePackageRoot()])];
  const resolveWorkflowCoreShim = () =>
    resolveFirstExistingPath(
      roots.flatMap((root) => [
        join(root, "src", "internal", "workflow-build", "workflow-core-shim.ts"),
        join(root, "dist", "src", "internal", "workflow-build", "workflow-core-shim.js"),
      ]),
    );
  const resolveWorkflowErrors = () =>
    resolveFirstExistingPath(
      roots.map((root) => join(root, "dist", "vendor", "workflow-errors.js")),
    );
  return {
    name: "eve-package-imports",
    resolveId(source: string, importer?: string) {
      if (source === "@workflow/core") {
        return resolveWorkflowCoreShim();
      }
      if (source === "@workflow/errors") {
        return resolveWorkflowErrors();
      }
      if (source.startsWith(".") && typeof importer === "string") {
        const cleanImporter = importer.split(/[?#]/u, 1)[0] ?? importer;
        const resolved = resolve(dirname(cleanImporter), source).replaceAll("\\", "/");
        if (resolved.endsWith("/dist/vendor/workflow-core.js")) {
          return resolveWorkflowCoreShim();
        }
      }

      const sourceSubpath = source.match(/^#(.+)\.js$/)?.[1];

      if (sourceSubpath === undefined) {
        return undefined;
      }

      return resolveFirstExistingPath(
        roots.flatMap((root) =>
          WORKFLOW_SOURCE_EXTENSIONS.flatMap((extension) => [
            join(root, "src", `${sourceSubpath}${extension}`),
            join(root, "dist", "src", `${sourceSubpath}${extension}`),
          ]),
        ),
      );
    },
  };
}

export function createWorkflowTransformPlugin(input: {
  extensionMounts?: readonly WorkflowExtensionMount[];
  manifest: WorkflowManifest;
  projectRoot: string;
  sideEffectFiles?: readonly string[];
}): WorkflowRolldownPlugin {
  const sideEffectFiles = new Set(
    input.sideEffectFiles?.map((filePath) => normalizeWorkflowModuleKey(filePath)) ?? [],
  );

  return {
    name: "eve-workflow-transform",
    async load(id: string) {
      if (id.startsWith("\0")) {
        return undefined;
      }
      const { filePath, mountId } = parseExtensionMountId(id);
      if (!isJavaScriptLikePath(filePath)) {
        return undefined;
      }

      const code = await readFile(filePath, "utf8");
      const relativeFilepath = workflowTransformFilename(
        input.projectRoot,
        filePath,
        resolvePackageRoot(),
      );
      const extensionMount = resolveExtensionMountForId(id, input.extensionMounts);
      const transformed = await applyWorkflowTransform(
        relativeFilepath,
        code
          .replace(/require\(\s*(['"])server-only\1\s*\)/g, "void 0")
          .replace(/require\(\s*(['"])client-only\1\s*\)/g, "void 0"),
        "workflow",
        filePath,
        input.projectRoot,
        undefined,
        extensionMount,
      );

      mergeWorkflowManifest(input.manifest, transformed.workflowManifest);

      const transformedCode = await stripUnusedNodeEsmCompatBanner(filePath, transformed.code);

      const result: {
        code: string;
        map: null;
        moduleSideEffects?: true;
        moduleType?: ReturnType<typeof extensionModuleType>;
      } = {
        code: transformedCode,
        map: null,
      };
      if (sideEffectFiles.has(normalizeWorkflowModuleKey(id))) {
        result.moduleSideEffects = true;
      }
      if (mountId !== undefined) {
        result.moduleType = extensionModuleType(filePath);
      }
      return result;
    },
  };
}

function normalizeWorkflowModuleKey(id: string): string {
  const { filePath, mountId } = parseExtensionMountId(id);
  const normalized = filePath.replaceAll("\\", "/");
  return mountId === undefined ? normalized : tagExtensionMountId(normalized, mountId);
}

export function createWorkflowNodeBuiltinGuardPlugin(): WorkflowRolldownPlugin {
  return {
    name: "eve-workflow-node-builtins",
    resolveId(source: string, importer?: string) {
      const moduleName = source.startsWith("node:") ? source.slice("node:".length) : source;

      if (!NODE_BUILTIN_MODULES.has(source) && !NODE_BUILTIN_MODULES.has(moduleName)) {
        return undefined;
      }

      const via = importer ? ` (imported by "${importer}")` : "";
      throw new Error(
        `Workflow bundle cannot import Node.js builtin "${source}"${via}. ` +
          `Move Node.js APIs behind a "use step" function, or keep the importing ` +
          `module out of the workflow driver body (only reachable through a "use step").`,
      );
    },
  };
}

export interface WorkflowQuickJSAssets {
  readonly assetsDir: string;
  readonly baselineHeaderPath?: string;
}

function shouldPrebuildQuickJSBaseline(effectiveVm: AgentWorkflowVmDefinition): boolean {
  const override = process.env.WORKFLOW_QUICKJS_PREBUILT_BASELINE?.trim().toLowerCase();
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  return effectiveVm === "quickjs";
}

export function hasQuickJSFlowAssets(workflowVm?: AgentWorkflowVmDefinition): boolean {
  const effectiveVm = resolveEffectiveWorkflowVm(workflowVm);
  return effectiveVm === "quickjs" || shouldPrebuildQuickJSBaseline(effectiveVm);
}

async function prepareQuickJSFlowAssets(input: {
  readonly code: string;
  readonly outfile: string;
  readonly workflowVm?: AgentWorkflowVmDefinition;
}): Promise<WorkflowQuickJSAssets | undefined> {
  const effectiveVm = resolveEffectiveWorkflowVm(input.workflowVm);
  const prebuildBaseline = shouldPrebuildQuickJSBaseline(effectiveVm);

  const assetsDir = join(dirname(input.outfile), WORKFLOW_FLOW_ASSETS_DIR);
  const baselineHeaderPath = join(
    dirname(input.outfile),
    `${basename(input.outfile, extname(input.outfile))}.quickjs-baseline.json`,
  );
  await Promise.all([
    rm(assetsDir, { force: true, recursive: true }),
    rm(baselineHeaderPath, { force: true }),
  ]);

  if (!hasQuickJSFlowAssets(input.workflowVm)) {
    return undefined;
  }

  const { readQuickJSFlowAssets, createQuickJSFlowBaseline } =
    await import("#hosts/workflow/runtime/quickjs-assets.js");
  const files = await readQuickJSFlowAssets();
  await mkdir(assetsDir, { recursive: true });
  await Promise.all(
    Object.entries(files).map(([name, bytes]) => writeFile(join(assetsDir, name), bytes)),
  );

  if (!prebuildBaseline) {
    return { assetsDir };
  }

  const prebuilt = await createQuickJSFlowBaseline(input.code);
  if (prebuilt === undefined) {
    return { assetsDir };
  }
  const { assetName, built } = prebuilt;

  if (built.error !== undefined) {
    const detail = `${built.error.name ?? "Error"}: ${built.error.message}${built.error.stack ? `\n${built.error.stack}` : ""}`;
    if (effectiveVm === "quickjs") {
      throw new Error(
        `The workflow bundle threw while evaluating in the QuickJS engine, so every QuickJS run would fail:\n${detail}`,
      );
    }
    console.warn(`[eve] QuickJS baseline not prebuilt; workflow bundle threw:\n${detail}`);
    return { assetsDir };
  }

  if (built.header.ineligible !== undefined) {
    console.warn(
      `[eve] QuickJS baseline not prebuilt: ${built.header.ineligible}. QuickJS runs will evaluate the workflow bundle on startup.`,
    );
  }

  if (built.asset !== undefined) {
    await writeFile(join(assetsDir, assetName), built.asset);
  }
  await writeWorkflowBundleAtomically(baselineHeaderPath, `${JSON.stringify(built.header)}\n`);
  return { assetsDir, baselineHeaderPath };
}

export async function bundleFinalWorkflowOutput(input: {
  code: string;
  outfile: string;
  queueNamespace: string;
  stepRegistrationsPath?: string;
  workflowVm?: AgentWorkflowVmDefinition;
}): Promise<{ readonly quickjsAssetsDir?: string }> {
  const codePath = workflowDriverCodePath(input.outfile);
  const normalizedCode = input.code.endsWith("\n") ? input.code : `${input.code}\n`;
  await writeWorkflowBundleAtomically(codePath, normalizedCode);
  const quickjsAssets = await prepareQuickJSFlowAssets({
    code: normalizedCode,
    outfile: input.outfile,
    workflowVm: input.workflowVm,
  });
  const workflowFunctionCode = createWorkflowEntrypointSource({
    codePath,
    queueNamespace: input.queueNamespace,
    quickjsAssets,
    stepRegistrationsImport:
      input.stepRegistrationsPath === undefined
        ? undefined
        : toRelativeImportSpecifier(dirname(input.outfile), input.stepRegistrationsPath),
  });

  await writeWorkflowBundleAtomically(input.outfile, workflowFunctionCode);
  return quickjsAssets === undefined ? {} : { quickjsAssetsDir: quickjsAssets.assetsDir };
}

export function workflowDriverCodePath(outfile: string): string {
  return join(dirname(outfile), `${basename(outfile, extname(outfile))}.code.txt`);
}

const WORKFLOW_REGISTRY_BANNER = `globalThis.${WORKFLOW_REGISTRY_GLOBAL} = new Map();`;

export function composeWorkflowDriverCode(chunks: readonly string[]): string {
  const bodies = chunks
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
    .map((chunk) => `(function () {\n${chunk}\n})();`);
  return [WORKFLOW_REGISTRY_BANNER, ...bodies].join("\n");
}

export function createWorkflowEntrypointSource(input: {
  readonly codePath: string;
  readonly queueNamespace: string;
  readonly quickjsAssets?: WorkflowQuickJSAssets;
  readonly stepRegistrationsImport?: string;
}): string {
  const workflowRuntimePath = normalizeEsmImportSpecifier(
    resolveWorkflowModulePath("workflow/runtime"),
  );

  const lines = [
    "// Generated by eve. Do not edit by hand.",
    `import { workflowEntrypoint } from ${JSON.stringify(workflowRuntimePath)};`,
    `import workflowCode from ${stringifyNitroDataImportSpecifier("text", input.codePath)};`,
  ];

  if (input.quickjsAssets !== undefined) {
    lines.push('import { readFile as __eveReadFlowAsset } from "node:fs/promises";');
    if (input.quickjsAssets.baselineHeaderPath !== undefined) {
      lines.push(
        `import __eveQuickjsBaselineJson from ${stringifyNitroDataImportSpecifier("text", input.quickjsAssets.baselineHeaderPath)};`,
      );
    }
  }

  if (input.stepRegistrationsImport !== undefined) {
    lines.push(
      `import { __steps_registered as __eveWorkflowStepsRegistered } from ${JSON.stringify(input.stepRegistrationsImport)};`,
      "void __eveWorkflowStepsRegistered;",
    );
  }

  lines.push("");

  if (input.quickjsAssets === undefined) {
    lines.push(
      `export const POST = workflowEntrypoint(workflowCode, { namespace: ${JSON.stringify(input.queueNamespace)} });`,
    );
  } else {
    lines.push(
      `const __eveWorkflowAssetsDir = ${JSON.stringify(`${WORKFLOW_FLOW_ASSETS_DIR_PLACEHOLDER}/`)};`,
      `const __eveWorkflowLoadAsset = (name) => __eveWorkflowAssetsDir.startsWith(${JSON.stringify("__EVE_WORKFLOW_")}) ? __eveReadFlowAsset(new URL(${JSON.stringify(`./${WORKFLOW_FLOW_ASSETS_DIR}/`)} + name, import.meta.url)) : __eveReadFlowAsset(new URL(__eveWorkflowAssetsDir + name, import.meta.url));`,
    );
    const optionEntries = [
      `namespace: ${JSON.stringify(input.queueNamespace)}`,
      "loadAsset: __eveWorkflowLoadAsset",
    ];
    if (input.quickjsAssets.baselineHeaderPath !== undefined) {
      optionEntries.push("quickjsBaseline: JSON.parse(__eveQuickjsBaselineJson)");
    }
    lines.push(
      `export const POST = workflowEntrypoint(workflowCode, { ${optionEntries.join(", ")} });`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export function convertStepsManifest(steps: WorkflowManifest["steps"]): Record<string, unknown> {
  const result: Record<string, Record<string, { stepId: string }>> = {};

  for (const [filePath, entries] of Object.entries(steps ?? {})) {
    result[filePath] = {};

    for (const [name, data] of Object.entries(entries)) {
      result[filePath][name] = { stepId: data.stepId };
    }
  }

  return result;
}

export function convertWorkflowsManifest(
  workflows: WorkflowManifest["workflows"],
): Record<string, unknown> {
  const result: Record<string, Record<string, { graph: WorkflowGraph; workflowId: string }>> = {};

  for (const [filePath, entries] of Object.entries(workflows ?? {})) {
    result[filePath] = {};

    for (const [name, data] of Object.entries(entries)) {
      result[filePath][name] = {
        graph: { edges: [], nodes: [] },
        workflowId: data.workflowId,
      };
    }
  }

  return result;
}

export function convertClassesManifest(
  classes: WorkflowManifest["classes"],
): Record<string, unknown> {
  const result: Record<string, Record<string, { classId: string }>> = {};

  for (const [filePath, entries] of Object.entries(classes ?? {})) {
    result[filePath] = {};

    for (const [name, data] of Object.entries(entries)) {
      result[filePath][name] = { classId: data.classId };
    }
  }

  return result;
}

function toRelativeImportSpecifier(fromDirectory: string, targetPath: string): string {
  const relativePath = relative(fromDirectory, targetPath).replaceAll("\\", "/");

  if (relativePath.startsWith("./") || relativePath.startsWith("../")) {
    return relativePath;
  }

  return `./${relativePath}`;
}

function resolveFirstExistingPath(paths: readonly string[]): { id: string } | undefined {
  for (const path of paths) {
    if (existsSync(path)) {
      return { id: resolve(path) };
    }
  }

  return undefined;
}

async function writeWorkflowBundleAtomically(outfile: string, source: string): Promise<void> {
  await mkdir(dirname(outfile), { recursive: true });
  await atomicWriteFile(outfile, source);
}

export function mergeWorkflowManifest(target: WorkflowManifest, source: WorkflowManifest): void {
  target.steps = mergeWorkflowManifestSection(target.steps, source.steps);
  target.workflows = mergeWorkflowManifestSection(target.workflows, source.workflows);
  target.classes = mergeWorkflowManifestSection(target.classes, source.classes);
}

function mergeWorkflowManifestSection<
  TSection extends Record<string, Record<string, object>> | undefined,
>(target: TSection, source: TSection): TSection {
  if (source === undefined) {
    return target;
  }

  const nextSection = {
    ...target,
  } as Record<string, Record<string, object>>;

  for (const [relativeFileName, entries] of Object.entries(source)) {
    nextSection[relativeFileName] = {
      ...nextSection[relativeFileName],
      ...entries,
    };
  }

  return nextSection as TSection;
}

function isJavaScriptLikePath(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?)$/.test(path);
}

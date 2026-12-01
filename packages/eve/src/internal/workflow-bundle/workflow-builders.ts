import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { PROGRAM_AGENT_CALL_WORKFLOW_NAME } from "#execution/code-mode/agent-call-reference.js";
import { BASH_JOB_TASK_WORKFLOW_NAME } from "#execution/sandbox/bash-job-reference.js";
import { STABLE_WORKFLOW_NAMES } from "#execution/stable-workflow-names.js";
import {
  EXTENSION_CHUNK_DIRECTORY,
  type WorkflowExtensionMount,
} from "#internal/bundler/extension-mount-plugin.js";
import { EVE_PACKAGE_NAME } from "#internal/package-name.js";
import { prepareAuthoredWorkflowDirectives } from "#internal/workflow-bundle/authored-workflow-directives.js";
import {
  findWorkflowDirectiveFunctions,
  stripJavaScriptExtension,
  transformWorkflowDirectives,
} from "#internal/workflow-bundle/workflow-transformer.js";
import { AGENT_TOOL_SERVE_WORKFLOW_NAME } from "#runtime/subagents/workflow-reference.js";

export type WorkflowManifest = {
  steps?: Record<string, Record<string, { stepId: string }>>;
  workflows?: Record<string, Record<string, { workflowId: string }>>;
  classes?: Record<string, Record<string, { classId: string }>>;
};

type PackageInfo = {
  dir: string;
  exports?: unknown;
  main?: unknown;
  module?: unknown;
  name: string;
  version: string;
};

type PackageContext = {
  readonly inNodeModules: boolean;
  readonly inWorkspace: boolean;
  readonly pkg: PackageInfo | null;
};

type ModuleSpecifier = {
  readonly moduleSpecifier: string | undefined;
  readonly stableModuleSpecifier: string | undefined;
};

const DEFAULT_STABLE_WORKFLOW_NAMES: ReadonlySet<string> = new Set([
  ...STABLE_WORKFLOW_NAMES,
  AGENT_TOOL_SERVE_WORKFLOW_NAME,
  BASH_JOB_TASK_WORKFLOW_NAME,
  PROGRAM_AGENT_CALL_WORKFLOW_NAME,
]);

const packageJsonCache = new Map<string, PackageInfo | null>();
const projectDepsCache = new Map<string, Set<string>>();
const packageRootCache = new Map<string, string | null>();

export async function applyWorkflowTransform(
  filename: string,
  source: string,
  mode: "workflow" | "step" | "client" | "metadata" | false,
  absolutePath?: string,
  projectRoot?: string,
  stableWorkflowNames: ReadonlySet<string> = DEFAULT_STABLE_WORKFLOW_NAMES,
  extensionMount?: WorkflowExtensionMount,
): Promise<{
  code: string;
  workflowManifest: WorkflowManifest;
}> {
  const resolvedProjectRoot = projectRoot ?? process.cwd();
  const absoluteFilename =
    absolutePath === undefined
      ? isAbsolute(filename)
        ? filename
        : join(resolvedProjectRoot, filename)
      : absolutePath;

  if (absolutePath !== undefined) {
    const authoredTarget = resolveAuthoredWorkflowTarget(
      absolutePath,
      resolvedProjectRoot,
      extensionMount,
    );
    if (authoredTarget !== undefined) {
      const prepared =
        mode === false
          ? undefined
          : await prepareAuthoredWorkflowDirectives({ filePath: absolutePath, source });
      return await transformWorkflowDirectives({
        authored: true,
        authorizeSteps: true,
        filename: authoredTarget.filename,
        mode: prepared?.hasDirectives === true ? mode : false,
        moduleSpecifier: authoredTarget.moduleSpecifier,
        source: prepared?.source ?? source,
        stableModuleSpecifier: undefined,
        stableWorkflowNames,
      });
    }
  }

  return await transformWorkflowDirectives({
    authorizeSteps: isPackageTestFixtureModule(absoluteFilename),
    filename,
    mode,
    source,
    stableWorkflowNames,
    ...resolveModuleSpecifier(absoluteFilename, resolvedProjectRoot, mode === "metadata"),
  });
}

function resolveAuthoredWorkflowTarget(
  absolutePath: string,
  appRoot: string,
  extensionMount: WorkflowExtensionMount | undefined,
): { readonly filename: string; readonly moduleSpecifier: string } | undefined {
  if (extensionMount !== undefined && isAbsolute(absolutePath)) {
    const normalizedPath = toRealPath(absolutePath).replace(/\\/g, "/");
    const realRoot = toRealPath(extensionMount.sourceRoot);
    const bases: readonly (readonly [string, string])[] = [
      [realRoot, ""],
      [join(dirname(realRoot), EXTENSION_CHUNK_DIRECTORY), "(chunks)"],
    ];
    for (const [root, suffix] of bases) {
      const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
      if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
        const rel = normalizedPath.slice(normalizedRoot.length + 1);
        const prefix = `@eve-mount/[${extensionMount.mountId}]${suffix}/`;
        return {
          filename: `${prefix}${rel}`,
          moduleSpecifier: `${prefix}${stripJavaScriptExtension(rel)}`,
        };
      }
    }
  }
  if (isAuthoredApplicationModule(absolutePath, appRoot)) {
    return {
      filename: authoredRelativePath(absolutePath, appRoot),
      moduleSpecifier: authoredModuleIdBase(absolutePath, appRoot),
    };
  }
  return undefined;
}

function isPackageTestFixtureModule(absolutePath: string): boolean {
  return absolutePath.replace(/\\/g, "/").includes("/src/internal/testing/");
}

export function isAuthoredApplicationModule(absolutePath: string, appRoot: string): boolean {
  if (!isAbsolute(absolutePath)) return false;
  const normalizedRoot = toRealPath(appRoot).replace(/\\/g, "/").replace(/\/$/, "");
  const normalizedPath = toRealPath(absolutePath).replace(/\\/g, "/");
  if (isInNodeModules(normalizedPath)) return false;
  if (!normalizedPath.startsWith(`${normalizedRoot}/`)) {
    const appPackageRoot = findPackageRoot(normalizedRoot);
    if (appPackageRoot === null || findPackageRoot(dirname(normalizedPath)) !== appPackageRoot) {
      return false;
    }
  }
  return findPackageJson(normalizedPath)?.name !== EVE_PACKAGE_NAME;
}

function authoredRelativePath(absolutePath: string, appRoot: string): string {
  return toRelativeImportPath(toRealPath(absolutePath), toRealPath(appRoot)).replace(/^\.\//, "");
}

function authoredModuleIdBase(absolutePath: string, appRoot: string): string {
  const idBase = stripJavaScriptExtension(authoredRelativePath(absolutePath, appRoot));
  return idBase.startsWith("../") ? idBase : `./${idBase}`;
}

function findPackageRoot(directory: string): string | null {
  const cached = packageRootCache.get(directory);
  if (cached !== undefined) return cached;
  const parent = dirname(directory);
  const packageRoot = existsSync(join(directory, "package.json"))
    ? directory
    : parent === directory
      ? null
      : findPackageRoot(parent);
  packageRootCache.set(directory, packageRoot);
  return packageRoot;
}

function toRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export async function findWorkflowPatterns(
  filename: string,
  source: string,
): Promise<{
  hasSerde: boolean;
  hasUseStep: boolean;
  hasUseWorkflow: boolean;
}> {
  const directives = await findWorkflowDirectiveFunctions(filename, source);
  return {
    hasSerde:
      source.includes("workflow.serde") ||
      source.includes("@serde") ||
      source.includes("workflowSerde") ||
      source.includes("__workflow_serde"),
    hasUseStep: directives.some((fn) => fn.directive === "use step"),
    hasUseWorkflow: directives.some((fn) => fn.directive === "use workflow"),
  };
}

export function resolvePackageImportSpecifier(
  filePath: string,
  projectRoot: string,
): string | undefined {
  const { inNodeModules, inWorkspace, pkg } = readPackageContext(filePath, projectRoot);
  if (pkg === null || (!inNodeModules && !inWorkspace)) return undefined;
  if (!inWorkspace && !getProjectDependencies(projectRoot).has(pkg.name)) return undefined;

  const subpath = resolveExportSubpath(filePath, pkg);
  if (subpath !== undefined) return `${pkg.name}${subpath}`;
  return isRootEntrypointFile(filePath, pkg) ? pkg.name : undefined;
}

function resolveModuleSpecifier(
  filePath: string,
  projectRoot: string,
  packageBuild: boolean,
): ModuleSpecifier {
  const { inNodeModules, inWorkspace, pkg } = readPackageContext(filePath, projectRoot);

  if (packageBuild && pkg !== null) {
    return { moduleSpecifier: `${pkg.name}@${pkg.version}`, stableModuleSpecifier: pkg.name };
  }

  if (!inNodeModules && !inWorkspace) {
    return {
      moduleSpecifier: undefined,
      stableModuleSpecifier: pkg?.name === EVE_PACKAGE_NAME ? EVE_PACKAGE_NAME : undefined,
    };
  }

  if (pkg === null) return { moduleSpecifier: undefined, stableModuleSpecifier: undefined };

  const subpath = resolveExportSubpath(filePath, pkg);
  const specifier = subpath === undefined ? pkg.name : `${pkg.name}${subpath}`;
  return { moduleSpecifier: `${specifier}@${pkg.version}`, stableModuleSpecifier: specifier };
}

function readPackageContext(filePath: string, projectRoot: string): PackageContext {
  const inNodeModules = isInNodeModules(filePath);
  return {
    inNodeModules,
    inWorkspace: !inNodeModules && isWorkspacePackage(filePath, projectRoot),
    pkg: findPackageJson(filePath),
  };
}

function findPackageJson(filePath: string): PackageInfo | null {
  let dir = dirname(filePath);
  const visitedDirs: string[] = [];

  while (dir !== dirname(dir)) {
    const cached = packageJsonCache.get(dir);
    if (cached !== undefined) {
      for (const visitedDir of visitedDirs) packageJsonCache.set(visitedDir, cached);
      return cached;
    }

    visitedDirs.push(dir);
    const packageJsonPath = join(dir, "package.json");
    if (existsSync(packageJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
          exports?: unknown;
          main?: unknown;
          module?: unknown;
          name?: unknown;
          version?: unknown;
        };
        if (typeof parsed.name === "string" && typeof parsed.version === "string") {
          const result: PackageInfo = {
            dir,
            exports: parsed.exports,
            main: parsed.main,
            module: parsed.module,
            name: parsed.name,
            version: parsed.version,
          };
          packageJsonCache.set(dir, result);
          for (const visitedDir of visitedDirs) packageJsonCache.set(visitedDir, result);
          return result;
        }
      } catch {}
    }

    dir = dirname(dir);
  }

  for (const visitedDir of visitedDirs) packageJsonCache.set(visitedDir, null);
  return null;
}

function resolveExportSubpath(filePath: string, pkg: PackageInfo): string | undefined {
  if (pkg.exports === null || typeof pkg.exports !== "object" || Array.isArray(pkg.exports)) {
    return undefined;
  }

  const normalizedFilePath = filePath.replace(/\\/g, "/");
  const normalizedPkgDir = pkg.dir.replace(/\\/g, "/");
  if (!normalizedFilePath.startsWith(`${normalizedPkgDir}/`)) return undefined;
  const relativePath = `./${normalizedFilePath.substring(normalizedPkgDir.length + 1)}`;

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const resolvedTarget = resolveExportTarget(target);
    if (resolvedTarget !== null && normalizeExportPath(resolvedTarget) === relativePath) {
      return subpath === "." ? undefined : subpath.substring(1);
    }
  }

  return undefined;
}

function resolveExportTarget(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveExportTarget(item);
      if (resolved !== null) return resolved;
    }
    return null;
  }
  if (target !== null && typeof target === "object") {
    for (const condition of ["workflow", "default", "require", "import", "node"]) {
      const resolved = resolveExportTarget((target as Record<string, unknown>)[condition]);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

function normalizeExportPath(path: string): string {
  return path.startsWith("./") ? path : `./${path}`;
}

function isInNodeModules(filePath: string): boolean {
  return filePath.split(sep).join("/").includes("/node_modules/");
}

function getProjectDependencies(projectRoot: string): Set<string> {
  const cached = projectDepsCache.get(projectRoot);
  if (cached !== undefined) return cached;

  const deps = new Set<string>();
  const pkgPath = join(projectRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      for (const depType of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        const depObj = parsed[depType];
        if (depObj !== null && typeof depObj === "object" && !Array.isArray(depObj)) {
          for (const name of Object.keys(depObj)) deps.add(name);
        }
      }
    } catch {}
  }

  projectDepsCache.set(projectRoot, deps);
  return deps;
}

function isWorkspacePackage(filePath: string, projectRoot: string): boolean {
  if (isInNodeModules(filePath)) return false;
  const pkg = findPackageJson(filePath);
  if (pkg === null) return false;
  if (resolve(pkg.dir) === resolve(projectRoot)) return false;
  return getProjectDependencies(projectRoot).has(pkg.name);
}

function toRelativeImportPath(filePath: string, projectRoot: string): string {
  const normalizedProjectRoot = projectRoot.replace(/\\/g, "/");
  const normalizedFilePath = filePath.replace(/\\/g, "/");
  let relativePath = normalizedFilePath.startsWith(`${normalizedProjectRoot}/`)
    ? normalizedFilePath.substring(normalizedProjectRoot.length + 1)
    : relative(projectRoot, filePath).replace(/\\/g, "/");

  if (!relativePath.startsWith(".")) relativePath = `./${relativePath}`;
  return relativePath;
}

function hasRootExport(exportsField: unknown): boolean {
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return true;
  if (exportsField === null || typeof exportsField !== "object") return false;
  const keys = Object.keys(exportsField);
  if (keys.length > 0 && keys.every((key) => !key.startsWith("."))) return true;
  return "." in exportsField;
}

function normalizePackageTargetPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("./")) return normalized.substring(2);
  if (normalized.startsWith("/")) return normalized.substring(1);
  return normalized;
}

function isRootEntrypointFile(filePath: string, pkg: PackageInfo): boolean {
  const normalizedFilePath = filePath.replace(/\\/g, "/");
  const normalizedPkgDir = pkg.dir.replace(/\\/g, "/");
  if (!normalizedFilePath.startsWith(`${normalizedPkgDir}/`)) return false;
  const relativeFilePath = normalizedFilePath.substring(normalizedPkgDir.length + 1);

  if (pkg.exports !== undefined) {
    const rootTarget =
      pkg.exports !== null && typeof pkg.exports === "object" && "." in pkg.exports
        ? (pkg.exports as Record<string, unknown>)["."]
        : hasRootExport(pkg.exports)
          ? pkg.exports
          : undefined;
    if (rootTarget === undefined) return false;
    const resolvedTarget = resolveExportTarget(rootTarget);
    return (
      resolvedTarget !== null && normalizePackageTargetPath(resolvedTarget) === relativeFilePath
    );
  }

  const rootCandidates = [
    pkg.module,
    pkg.main,
    "index.js",
    "index.mjs",
    "index.cjs",
    "index.ts",
    "index.mts",
    "index.cts",
  ].flatMap((candidate) =>
    typeof candidate === "string" ? [normalizePackageTargetPath(candidate)] : [],
  );

  return rootCandidates.includes(relativeFilePath);
}

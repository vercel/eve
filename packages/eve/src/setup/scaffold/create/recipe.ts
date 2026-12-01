import { mkdir, readdir } from "node:fs/promises";
import { basename, resolve } from "node:path";

import type { PackageManagerKind } from "../../package-manager.js";
import { pinnedNodeEngineMajor } from "../../node-engine.js";
import { blockingCreateInPlaceEntries } from "../create-in-place.js";
import { pathExists, writeTextFile } from "../files.js";
import {
  DEFAULT_AI_PACKAGE_VERSION,
  DEFAULT_CONNECT_PACKAGE_VERSION,
  DEFAULT_TYPESCRIPT_PACKAGE_VERSION,
  DEFAULT_ZOD_PACKAGE_VERSION,
  formatEveDependencySpecifier,
  resolveEvePackageContract,
  resolvePackageVersion,
  type EvePackageContract,
} from "../version-tokens.js";
import {
  applyPackageManagerWorkspaceConfiguration,
  isPackageManagerWorkspaceMember,
  patchWorkspaceRootPackageJson,
  type WorkspaceRootMutation,
} from "../workspace-root.js";

export const CURRENT_DIRECTORY_PROJECT_NAME = ".";

export interface ScaffoldTargetOptions {
  projectName: string;
  packageManager?: PackageManagerKind;
  targetDirectory?: string;
  overwriteExisting?: boolean;
  evePackage?: EvePackageContract;
  workspaceProbeDirectory?: string;
}

export interface ScaffoldTarget {
  targetRoot: string;
  createInPlace: boolean;
  overwriteExisting: boolean;
  packageManager: PackageManagerKind;
  evePackage: EvePackageContract;
  nodeEngine: string;
  workspaceProbeRoot: string;
  workspaceMember: boolean;
}

export interface ScaffoldTemplateContext {
  appName: string;
  packageVersion: string;
  aiPackageVersion?: string;
  connectPackageVersion?: string;
  zodPackageVersion: string;
  typescriptPackageVersion: string;
  nodeTypesVersion: string;
  nodeEngine: string;
}

type ScaffoldTemplateInput = Omit<
  ScaffoldTemplateContext,
  "appName" | "packageVersion" | "typescriptPackageVersion" | "nodeTypesVersion" | "nodeEngine"
> & { packageVersion?: string; typescriptPackageVersion?: string };

const TEMPLATE_TOKENS: Readonly<Record<string, (ctx: ScaffoldTemplateContext) => string>> = {
  __EVE_INIT_APP_NAME__: (ctx) => ctx.appName,
  __EVE_INIT_PACKAGE_VERSION__: (ctx) => ctx.packageVersion,
  __EVE_INIT_AI_SDK_VERSION__: (ctx) => ctx.aiPackageVersion ?? "",
  __EVE_INIT_CONNECT_VERSION__: (ctx) => ctx.connectPackageVersion ?? "",
  __EVE_INIT_ZOD_VERSION__: (ctx) => ctx.zodPackageVersion,
  __EVE_INIT_TYPESCRIPT_VERSION__: (ctx) => ctx.typescriptPackageVersion,
  __EVE_INIT_TYPES_NODE_VERSION__: (ctx) => ctx.nodeTypesVersion,
  __EVE_INIT_NODE_ENGINE__: (ctx) => ctx.nodeEngine,
};

export function renderScaffoldTemplate(content: string, context: ScaffoldTemplateContext): string {
  let rendered = content;
  for (const [token, value] of Object.entries(TEMPLATE_TOKENS)) {
    rendered = rendered.replaceAll(token, value(context));
  }
  return rendered;
}

const TSCONFIG_COMPILER_OPTIONS = {
  target: "ES2022",
  module: "esnext",
  moduleResolution: "bundler",
  types: ["node"],
  strict: true,
  esModuleInterop: true,
  skipLibCheck: true,
  noEmit: true,
} as const;

export function tsconfigTemplate(include: readonly string[]): string {
  return `${JSON.stringify({ compilerOptions: TSCONFIG_COMPILER_OPTIONS, include }, null, 2)}\n`;
}

export function agentPackageVersions(input: {
  evePackage?: EvePackageContract;
  aiPackageVersion?: string;
  connectPackageVersion?: string;
  zodPackageVersion?: string;
}) {
  const evePackage = resolveEvePackageContract(input.evePackage);
  return {
    evePackage,
    dependencies: {
      "@vercel/connect": resolvePackageVersion(
        "connectPackageVersion",
        input.connectPackageVersion,
        DEFAULT_CONNECT_PACKAGE_VERSION,
      ),
      ai: resolvePackageVersion(
        "aiPackageVersion",
        input.aiPackageVersion,
        DEFAULT_AI_PACKAGE_VERSION,
      ),
      eve: formatEveDependencySpecifier(evePackage.version),
      zod: resolvePackageVersion(
        "zodPackageVersion",
        input.zodPackageVersion,
        DEFAULT_ZOD_PACKAGE_VERSION,
      ),
    } satisfies Record<string, string>,
  };
}

export function scaffoldTemplateContext(
  target: ScaffoldTarget,
  input: ScaffoldTemplateInput,
): ScaffoldTemplateContext {
  return {
    ...input,
    appName: basename(target.targetRoot),
    packageVersion: input.packageVersion ?? target.evePackage.version,
    typescriptPackageVersion: resolvePackageVersion(
      "typescriptPackageVersion",
      input.typescriptPackageVersion,
      DEFAULT_TYPESCRIPT_PACKAGE_VERSION,
    ),
    nodeTypesVersion: target.nodeEngine,
    nodeEngine: target.nodeEngine,
  };
}

async function assertCreateInPlaceAvailable(
  targetRoot: string,
  overwriteExisting: boolean,
): Promise<void> {
  if (!(await pathExists(targetRoot))) return;

  const blocking = blockingCreateInPlaceEntries(await readdir(targetRoot));
  if (blocking.length > 0 && !overwriteExisting) {
    const visible = blocking.slice(0, 5).join(", ");
    const suffix = blocking.length > 5 ? `, and ${blocking.length - 5} more` : "";
    throw new Error(
      `Cannot create project in current directory because it is not empty. Found: ${visible}${suffix}. Use an empty directory.`,
    );
  }
}

export async function prepareScaffoldTarget(
  options: ScaffoldTargetOptions,
): Promise<ScaffoldTarget> {
  const targetRoot = resolve(options.targetDirectory ?? process.cwd(), options.projectName);
  const createInPlace = options.projectName === CURRENT_DIRECTORY_PROJECT_NAME;
  const overwriteExisting = options.overwriteExisting ?? false;
  const packageManager = options.packageManager ?? "pnpm";
  const evePackage = resolveEvePackageContract(options.evePackage);
  const nodeEngine = pinnedNodeEngineMajor(evePackage.nodeEngine);
  const workspaceProbeRoot = resolve(options.workspaceProbeDirectory ?? targetRoot);
  const workspaceMember = isPackageManagerWorkspaceMember(packageManager, workspaceProbeRoot);

  if (createInPlace) {
    await assertCreateInPlaceAvailable(targetRoot, overwriteExisting);
  } else if (await pathExists(targetRoot)) {
    throw new Error(`Cannot create project because "${targetRoot}" already exists.`);
  }

  return {
    targetRoot,
    createInPlace,
    overwriteExisting,
    packageManager,
    evePackage,
    nodeEngine,
    workspaceProbeRoot,
    workspaceMember,
  };
}

export async function runScaffoldRecipe(input: {
  target: ScaffoldTarget;
  files: Record<string, string>;
  context: ScaffoldTemplateContext;
  onOverwriteFile?: (filePath: string) => void | Promise<void>;
  onWorkspaceRootMutation?: (mutation: WorkspaceRootMutation) => void | Promise<void>;
}): Promise<void> {
  await mkdir(input.target.targetRoot, { recursive: true });

  for (const [relativePath, content] of Object.entries(input.files)) {
    const filePath = `${input.target.targetRoot}/${relativePath}`;
    const existed = await pathExists(filePath);
    await writeTextFile(filePath, renderScaffoldTemplate(content, input.context), {
      force: input.target.createInPlace && input.target.overwriteExisting,
    });
    if (existed) await input.onOverwriteFile?.(filePath);
  }

  await applyPackageManagerWorkspaceConfiguration({
    packageManager: input.target.packageManager,
    projectRoot: input.target.targetRoot,
    workspaceProbeRoot: input.target.workspaceProbeRoot,
    onWorkspaceRootMutation: input.onWorkspaceRootMutation,
  });

  await patchWorkspaceRootPackageJson(
    input.target.packageManager,
    input.target.workspaceProbeRoot,
    {
      nodeEngineRequirement: input.target.evePackage.nodeEngine,
      onWorkspaceRootMutation: input.onWorkspaceRootMutation,
    },
  );
}

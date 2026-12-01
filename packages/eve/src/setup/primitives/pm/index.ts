import { extname } from "node:path";

import type { PackageManagerKind } from "../../package-manager.js";
import { pnpmPackageManager } from "./pnpm.js";

export interface PackageManagerInvocation {
  readonly args: readonly string[];
  readonly command: string;
  readonly shell?: boolean;
}

export interface PackageManagerConfigurationResult {
  readonly filesSkipped: readonly string[];
  readonly filesWritten: readonly string[];
}

export interface PackageManagerConfigurationOptions {
  readonly workspaceProbeRoot?: string;
}

export interface PackageManagerInstallOptions {
  readonly autoApprove?: boolean;
  readonly bypassMinimumReleaseAge?: boolean;
  readonly ignoreWorkspace?: boolean;
  readonly progressDetails?: boolean;
  readonly skipPeerDependencyResolution?: boolean;
}

export interface PackageManagerStrategy {
  readonly kind: PackageManagerKind;
  readonly scaffoldFiles: Readonly<Record<string, string>>;
  applyProjectConfiguration(
    projectRoot: string,
    options?: PackageManagerConfigurationOptions,
  ): Promise<PackageManagerConfigurationResult>;
  devArguments(): readonly string[];
  installArguments(options: PackageManagerInstallOptions): readonly string[];
  prepareArguments(projectRoot: string, args: readonly string[]): readonly string[];
  resolveInvocation(args: readonly string[]): PackageManagerInvocation;
}

function resolveStandardInvocation(
  kind: "bun" | "npm" | "yarn",
  args: readonly string[],
): PackageManagerInvocation {
  const exec = process.env.npm_execpath;
  const lowered = exec?.toLowerCase();
  const matches =
    lowered !== undefined &&
    (kind === "npm"
      ? lowered.includes("npm") && !lowered.includes("pnpm")
      : lowered.includes(kind));
  if (exec !== undefined && matches) {
    const ext = extname(exec).toLowerCase();
    if (ext === ".cjs" || ext === ".js")
      return { args: [exec, ...args], command: process.execPath };
    return { args, command: exec, shell: process.platform === "win32" };
  }
  return { args, command: kind, shell: process.platform === "win32" };
}

function standardManager(
  kind: "bun" | "npm" | "yarn",
  devArgs: readonly string[],
  installArguments: (options: PackageManagerInstallOptions) => readonly string[],
): PackageManagerStrategy {
  return {
    kind,
    scaffoldFiles: {},
    applyProjectConfiguration: async () => ({ filesSkipped: [], filesWritten: [] }),
    devArguments: () => devArgs,
    installArguments,
    prepareArguments: (_projectRoot, args) => args,
    resolveInvocation: (args) => resolveStandardInvocation(kind, args),
  };
}

export const bunPackageManager = standardManager("bun", ["x", "eve", "dev"], (o) => [
  "install",
  ...(o.bypassMinimumReleaseAge === true ? ["--minimum-release-age=0"] : []),
]);

export const npmPackageManager = standardManager("npm", ["exec", "--", "eve", "dev"], (o) => [
  "install",
  ...(o.autoApprove === true ? ["--yes"] : []),
  ...(o.bypassMinimumReleaseAge === true ? ["--min-release-age=0"] : []),
  ...(o.skipPeerDependencyResolution === true ? ["--legacy-peer-deps"] : []),
  ...(o.progressDetails === true ? ["--loglevel=silly"] : []),
]);

export const yarnPackageManager = standardManager("yarn", ["eve", "dev"], () => ["install"]);

const STRATEGIES: Record<PackageManagerKind, PackageManagerStrategy> = {
  bun: bunPackageManager,
  npm: npmPackageManager,
  pnpm: pnpmPackageManager,
  yarn: yarnPackageManager,
};

export function getPackageManagerStrategy(kind: PackageManagerKind): PackageManagerStrategy {
  return STRATEGIES[kind];
}

export { pnpmPackageManager };
export { PNPM_WORKSPACE_CONTENT, PNPM_WORKSPACE_PATH } from "./pnpm.js";

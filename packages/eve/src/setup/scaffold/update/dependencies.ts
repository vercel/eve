import { join } from "node:path";

import { ensurePackageJsonDependencies, type PackageJsonMutation } from "./package-json.js";

export interface EnsurePackageDependenciesOptions {
  readonly dependencies: Readonly<Record<string, string>>;
  readonly projectRoot: string;
}

export type PackageDependencyMutation = PackageJsonMutation;

export async function ensurePackageDependencies(
  options: EnsurePackageDependenciesOptions,
): Promise<readonly PackageDependencyMutation[]> {
  return ensurePackageJsonDependencies(
    join(options.projectRoot, "package.json"),
    options.dependencies,
  );
}

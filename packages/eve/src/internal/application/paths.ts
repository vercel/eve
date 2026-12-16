import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import { workflowEntryReference } from "#hosts/workflow/references.js";
import {
  resolvePackageRoot,
  resolvePackageSourceDirectoryPath,
} from "#internal/application/package.js";

export {
  EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY_ENV,
  EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY_ENV,
} from "#internal/application/build-output-environment.js";

export interface ApplicationInfo {
  appRoot: string;
  outputDir: string;
  workflowId: string;
  workflowBuildDir: string;
  workflowSourceDir: string;
}

export function resolveApplicationRoot(cwd: string = process.cwd()): string {
  return resolve(cwd);
}

function getWorkflowBuildCacheKey(appRoot: string): string {
  return createHash("sha256").update(appRoot).digest("hex").slice(0, 12);
}

function isVercelBuildEnvironment(): boolean {
  return Boolean(process.env.VERCEL);
}

export function resolveWorkflowBuildDirectory(appRoot: string): string {
  const workflowCacheRoot = join(resolvePackageRoot(), ".eve", "workflow-cache");
  return join(workflowCacheRoot, getWorkflowBuildCacheKey(appRoot));
}

export function resolveSandboxCacheDirectory(appRoot: string): string {
  return join(appRoot, ".eve", "sandbox-cache");
}

export function resolveOutputDirectory(appRoot: string): string {
  if (isVercelBuildEnvironment()) {
    return join(appRoot, ".vercel", "output");
  }

  return join(appRoot, ".output");
}

export function getApplicationInfo(appRoot: string): ApplicationInfo {
  return {
    appRoot,
    outputDir: resolveOutputDirectory(appRoot),
    workflowId: workflowEntryReference.workflowId,
    workflowBuildDir: resolveWorkflowBuildDirectory(appRoot),
    workflowSourceDir: resolvePackageSourceDirectoryPath("src/execution"),
  };
}

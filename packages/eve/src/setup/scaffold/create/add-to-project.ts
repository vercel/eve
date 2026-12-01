import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { PackageManagerKind } from "../../package-manager.js";
import type { NodeEngineOverride } from "../../node-engine.js";
import type { AgentReasoningDefinition } from "../../../shared/agent-definition.js";
import { pathExists, writeTextFile } from "../files.js";
import {
  declaresDependency,
  patchPackageJson,
  type PackageJsonPatch,
} from "../update/package-json.js";
import {
  applyPackageManagerWorkspaceConfiguration,
  isPackageManagerWorkspaceMember,
  patchWorkspaceRootPackageJson,
} from "../workspace-root.js";
import { agentTemplateFiles, type EvePackageContract } from "./project.js";
import { agentPackageVersions } from "./recipe.js";

export interface AddAgentToProjectOptions {
  projectRoot: string;
  model: string;
  reasoning?: AgentReasoningDefinition;
  packageManager?: PackageManagerKind;
  evePackage?: EvePackageContract;
  aiPackageVersion?: string;
  connectPackageVersion?: string;
  zodPackageVersion?: string;
}

interface AddAgentToProjectResult {
  filesWritten: string[];
  configurationFilesChanged: string[];
  dependenciesAdded: string[];
  nodeEngineOverride?: NodeEngineOverride;
}

export async function addAgentToProject(
  options: AddAgentToProjectOptions,
): Promise<AddAgentToProjectResult> {
  const packageManager = options.packageManager ?? "pnpm";
  const packageJsonPath = join(options.projectRoot, "package.json");
  if (!(await pathExists(packageJsonPath))) {
    throw new Error(
      `Cannot add an eve agent to "${options.projectRoot}" because it has no package.json. ` +
        "Run `eve init <name>` to create a new project instead.",
    );
  }

  let packageJson: unknown;
  try {
    packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot add an eve agent because "${packageJsonPath}" is not valid JSON. No files were changed. Fix the file, then retry eve init. ${detail}`,
    );
  }

  const files = agentTemplateFiles(options.model, options.reasoning);
  const conflicts: string[] = [];
  for (const relativePath of Object.keys(files)) {
    if (await pathExists(join(options.projectRoot, relativePath))) {
      conflicts.push(relativePath);
    }
  }
  if (conflicts.length === 0 && (await pathExists(join(options.projectRoot, "agent")))) {
    conflicts.push("agent/");
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot add an eve agent to "${options.projectRoot}" because it already has: ` +
        `${conflicts.join(", ")}.`,
    );
  }

  const { evePackage, dependencies } = agentPackageVersions(options);

  const filesWritten: string[] = [];
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(options.projectRoot, relativePath);
    await writeTextFile(filePath, content);
    filesWritten.push(filePath);
  }

  const additions: Record<string, string> = {};
  for (const [name, version] of Object.entries(dependencies)) {
    if (!declaresDependency(packageJson, name)) {
      additions[name] = version;
    }
  }
  const patch: PackageJsonPatch = {};
  if (Object.keys(additions).length > 0) {
    patch.dependencies = additions;
  }
  const workspaceMember = isPackageManagerWorkspaceMember(packageManager, options.projectRoot);
  if (!workspaceMember) {
    patch.nodeEngineRequirement = evePackage.nodeEngine;
  }
  const patchResult = await patchPackageJson(packageJsonPath, patch);

  const workspacePatchResult = await patchWorkspaceRootPackageJson(
    packageManager,
    options.projectRoot,
    {
      nodeEngineRequirement: evePackage.nodeEngine,
    },
  );
  const nodeEngineOverride =
    workspacePatchResult.nodeEngineOverride ?? patchResult.nodeEngineOverride;

  const workspaceConfiguration = await applyPackageManagerWorkspaceConfiguration({
    packageManager,
    projectRoot: options.projectRoot,
  });

  return {
    filesWritten,
    dependenciesAdded: Object.keys(additions).sort(),
    nodeEngineOverride,
    configurationFilesChanged: [
      ...(patchResult.changed ? [packageJsonPath] : []),
      ...(workspacePatchResult.changed && workspacePatchResult.path !== undefined
        ? [workspacePatchResult.path]
        : []),
      ...workspaceConfiguration.filesWritten,
    ],
  };
}

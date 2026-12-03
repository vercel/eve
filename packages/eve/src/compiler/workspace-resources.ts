import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, posix as pathPosix, relative } from "node:path";

import type {
  CompiledAgentManifest,
  CompiledAgentResources,
  CompiledSkillDefinition,
  CompiledWorkspaceResourceRoot,
} from "#compiler/manifest.js";
import { deriveResourceRootEntries, ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import { normalizeSkillPackage } from "#shared/skill-package.js";
import { writeSkillPackageDirectory } from "#shared/skill-package-directory.js";

const RESOURCES_DIRECTORY = "workspace-resources";
const RESOURCE_WORKSPACE_DIRECTORY = "workspace";
const RESOURCE_SKILLS_DIRECTORY = "skills";

export async function materializeWorkspaceResources(input: {
  readonly compileDirectoryPath: string;
  readonly manifest: CompiledAgentManifest;
}): Promise<CompiledAgentManifest> {
  const resourcesRoot = join(input.compileDirectoryPath, RESOURCES_DIRECTORY);
  await rm(resourcesRoot, { force: true, recursive: true });
  const canonicalAppRoot = await realpath(input.manifest.appRoot).catch(
    () => input.manifest.appRoot,
  );

  const rootAgent = await materializeNode({
    canonicalAppRoot,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    resourcesRoot,
    manifest: input.manifest,
  });
  const subagents = await Promise.all(
    input.manifest.subagents.map(async (subagent) => {
      if (subagent.configResolver === undefined) {
        return {
          ...subagent,
          agent: await materializeNode({
            canonicalAppRoot,
            nodeId: subagent.nodeId,
            resourcesRoot,
            manifest: subagent.agent,
          }),
        };
      }
      return {
        ...subagent,
        agent: await materializeNode({
          canonicalAppRoot,
          nodeId: subagent.nodeId,
          resourcesRoot,
          manifest: subagent.agent,
        }),
        configResolver: subagent.configResolver,
      };
    }),
  );

  return {
    ...rootAgent,
    kind: input.manifest.kind,
    extensionMounts: input.manifest.extensionMounts,
    subagents,
    version: input.manifest.version,
  };
}

function resourceDirectoryName(nodeId: string): string {
  return encodeURIComponent(nodeId);
}

function createResourceRoot(
  manifest: CompiledAgentResources,
  nodeId: string,
  contentHash: string | undefined,
): CompiledWorkspaceResourceRoot {
  return {
    contentHash,
    logicalPath: normalizeLogicalPath(join(RESOURCES_DIRECTORY, resourceDirectoryName(nodeId))),
    rootEntries: deriveResourceRootEntries(manifest.sandboxWorkspaces),
  };
}

async function materializeNode<TManifest extends CompiledAgentResources>(input: {
  readonly canonicalAppRoot: string;
  readonly manifest: TManifest;
  readonly nodeId: string;
  readonly resourcesRoot: string;
}): Promise<TManifest> {
  const nodeRoot = join(input.resourcesRoot, resourceDirectoryName(input.nodeId));
  await mkdir(nodeRoot, { recursive: true });

  const workspaceRoot = join(nodeRoot, RESOURCE_WORKSPACE_DIRECTORY);
  await Promise.all([
    mkdir(workspaceRoot, { recursive: true }),
    mkdir(join(nodeRoot, RESOURCE_SKILLS_DIRECTORY), { recursive: true }),
  ]);
  for (const workspace of input.manifest.sandboxWorkspaces) {
    await copyDirectoryContents({
      sourcePath: workspace.sourcePath,
      targetPath: workspaceRoot,
    });
  }

  for (const skill of input.manifest.skills) {
    await materializeSkill({
      canonicalAppRoot: input.canonicalAppRoot,
      nodeRoot,
      skill,
    });
  }

  const contentHash = await hashWorkspaceResourceRoot(nodeRoot);

  return {
    ...input.manifest,
    skills: input.manifest.skills.map(stripSkillPackageFiles),
    workspaceResourceRoot: createResourceRoot(input.manifest, input.nodeId, contentHash),
  };
}

async function materializeSkill(input: {
  readonly canonicalAppRoot: string;
  readonly nodeRoot: string;
  readonly skill: CompiledSkillDefinition;
}): Promise<void> {
  const skillRoot = join(input.nodeRoot, RESOURCE_SKILLS_DIRECTORY, input.skill.name);

  if (input.skill.sourceKind === "skill-package") {
    await copySkillPackageDirectory({
      canonicalAppRoot: input.canonicalAppRoot,
      sourcePath: input.skill.rootPath,
      targetPath: skillRoot,
    });
    return;
  }

  await writeSkillPackageDirectory({
    rootPath: input.nodeRoot,
    skill: normalizeSkillPackage(input.skill),
  });
}

async function copySkillPackageDirectory(input: {
  readonly canonicalAppRoot: string;
  readonly sourcePath: string;
  readonly targetPath: string;
}): Promise<void> {
  const rootStats = await lstat(input.sourcePath);
  const canonicalSourceRoot = await realpath(input.sourcePath);
  if (
    rootStats.isSymbolicLink() &&
    isOutsideDirectory(input.canonicalAppRoot, canonicalSourceRoot)
  ) {
    throw new Error(
      `Skill package symlink "${input.sourcePath}" resolves outside the application root.`,
    );
  }
  const sourceRoot = rootStats.isSymbolicLink() ? canonicalSourceRoot : input.sourcePath;
  const entries = await readdir(sourceRoot, { withFileTypes: true });
  await mkdir(input.targetPath, { recursive: true });
  for (const entry of entries) {
    const entryPath = join(sourceRoot, entry.name);
    let copyFrom = entryPath;
    if (entry.isSymbolicLink()) {
      const resolvedTarget = await realpath(entryPath).catch(() => undefined);
      const isSkillMarkdown = entry.name.toLowerCase() === "skill.md";
      if (
        resolvedTarget !== undefined &&
        (isSkillMarkdown || isOutsideDirectory(canonicalSourceRoot, resolvedTarget))
      ) {
        if (isOutsideDirectory(input.canonicalAppRoot, resolvedTarget)) {
          throw new Error(
            `Skill package symlink "${entryPath}" resolves outside the application root.`,
          );
        }
        copyFrom = resolvedTarget;
      }
    }
    await cp(copyFrom, join(input.targetPath, entry.name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
}

function isOutsideDirectory(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

function stripSkillPackageFiles(skill: CompiledSkillDefinition): CompiledSkillDefinition {
  const { files: _files, ...manifestSkill } = skill;
  return manifestSkill;
}

async function copyDirectoryContents(input: {
  readonly sourcePath: string;
  readonly targetPath: string;
}): Promise<void> {
  const entries = await readdir(input.sourcePath, {
    withFileTypes: true,
  });

  await mkdir(input.targetPath, { recursive: true });
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) {
      continue;
    }

    await cp(join(input.sourcePath, entry.name), join(input.targetPath, entry.name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
}

async function hashWorkspaceResourceRoot(rootPath: string): Promise<string | undefined> {
  const files = await listWorkspaceResourceFiles({
    logicalDirectoryPath: ".",
    sourceDirectoryPath: rootPath,
  });
  files.sort((left, right) => left.logicalPath.localeCompare(right.logicalPath));

  if (files.length === 0) {
    return undefined;
  }

  const hash = createHash("sha256");
  hash.update("eve-workspace-resource-root-v1\0");

  for (const file of files) {
    const content = await readFile(file.sourcePath);
    hash.update(file.logicalPath);
    hash.update("\0");
    hash.update(String(content.byteLength));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }

  return hash.digest("hex");
}

async function listWorkspaceResourceFiles(input: {
  readonly logicalDirectoryPath: string;
  readonly sourceDirectoryPath: string;
}): Promise<Array<{ readonly logicalPath: string; readonly sourcePath: string }>> {
  const files: Array<{ readonly logicalPath: string; readonly sourcePath: string }> = [];
  const entries = await readdir(input.sourceDirectoryPath, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) {
      continue;
    }

    const sourcePath = join(input.sourceDirectoryPath, entry.name);
    const logicalPath = pathPosix.join(input.logicalDirectoryPath, entry.name);

    if (entry.isDirectory()) {
      files.push(
        ...(await listWorkspaceResourceFiles({
          logicalDirectoryPath: logicalPath,
          sourceDirectoryPath: sourcePath,
        })),
      );
      continue;
    }

    files.push({ logicalPath, sourcePath });
  }

  return files;
}

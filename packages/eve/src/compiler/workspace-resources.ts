import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join, posix as pathPosix } from "node:path";

import {
  deriveResourceRootEntries,
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledAgentManifest,
  type CompiledAgentResources,
  type CompiledSkillDefinition,
} from "#compiler/manifest.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import { normalizeSkillPackage, writeSkillPackageDirectory } from "#shared/skill-package.js";

const RESOURCES_DIR = "workspace-resources";

export async function materializeWorkspaceResources(input: {
  readonly compileDirectoryPath: string;
  readonly manifest: CompiledAgentManifest;
}): Promise<CompiledAgentManifest> {
  const resourcesRoot = join(input.compileDirectoryPath, RESOURCES_DIR);
  await rm(resourcesRoot, { force: true, recursive: true });
  const rootAgent = await materializeNode(
    input.manifest,
    ROOT_COMPILED_AGENT_NODE_ID,
    resourcesRoot,
  );
  const subagents = await Promise.all(
    input.manifest.subagents.map(async (subagent) => {
      const agent = await materializeNode(subagent.agent, subagent.nodeId, resourcesRoot);
      return subagent.configResolver === undefined
        ? { ...subagent, agent: agent as typeof subagent.agent }
        : { ...subagent, agent, configResolver: subagent.configResolver };
    }),
  );
  return {
    ...rootAgent,
    extensionMounts: input.manifest.extensionMounts,
    kind: input.manifest.kind,
    subagents,
    version: input.manifest.version,
  };
}

async function materializeNode<TManifest extends CompiledAgentResources>(
  manifest: TManifest,
  nodeId: string,
  resourcesRoot: string,
): Promise<TManifest> {
  const dirName = encodeURIComponent(nodeId);
  const nodeRoot = join(resourcesRoot, dirName);
  const workspaceRoot = join(nodeRoot, "workspace");
  await Promise.all([
    mkdir(workspaceRoot, { recursive: true }),
    mkdir(join(nodeRoot, "skills"), { recursive: true }),
  ]);
  for (const workspace of manifest.sandboxWorkspaces) {
    for (const entry of await readdir(workspace.sourcePath, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isFile()) continue;
      await cp(join(workspace.sourcePath, entry.name), join(workspaceRoot, entry.name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }
  }
  for (const skill of manifest.skills) {
    if (skill.sourceKind === "skill-package") {
      await cp(skill.rootPath, join(nodeRoot, "skills", skill.name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    } else {
      await writeSkillPackageDirectory({ rootPath: nodeRoot, skill: normalizeSkillPackage(skill) });
    }
  }
  const contentHash = await hashWorkspaceResourceRoot(nodeRoot);
  return {
    ...manifest,
    skills: manifest.skills.map(({ files: _files, ...rest }: CompiledSkillDefinition) => rest),
    workspaceResourceRoot: {
      contentHash,
      logicalPath: normalizeLogicalPath(join(RESOURCES_DIR, dirName)),
      rootEntries: deriveResourceRootEntries(manifest.sandboxWorkspaces),
    },
  };
}

async function hashWorkspaceResourceRoot(rootPath: string): Promise<string | undefined> {
  const files = (await listFiles(".", rootPath)).sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  if (files.length === 0) return undefined;
  const hash = createHash("sha256").update("eve-workspace-resource-root-v1\0");
  for (const file of files) {
    const content = await readFile(file.sourcePath);
    hash.update(file.logicalPath).update("\0").update(String(content.byteLength)).update("\0");
    hash.update(content).update("\0");
  }
  return hash.digest("hex");
}

async function listFiles(
  logicalDir: string,
  sourceDir: string,
): Promise<Array<{ readonly logicalPath: string; readonly sourcePath: string }>> {
  const files: Array<{ readonly logicalPath: string; readonly sourcePath: string }> = [];
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const sourcePath = join(sourceDir, entry.name);
    const logicalPath = pathPosix.join(logicalDir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(logicalPath, sourcePath)));
    else files.push({ logicalPath, sourcePath });
  }
  return files;
}

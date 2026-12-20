import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix as pathPosix, relative } from "node:path";

import {
  deriveResourceRootEntries,
  type HostBuildMetadata,
  type HostNodeMetadata,
} from "#shared/host-metadata.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import type { ResolvedSkillDefinition, WorkspaceResourceRoot } from "#compiler/types.js";
import { normalizeSkillPackage, type MaterializableSkillPackage } from "#sandbox/skill-package.js";

async function writeSkillPackageDirectory(input: {
  readonly rootPath: string;
  readonly skill: MaterializableSkillPackage;
}): Promise<void> {
  for (const file of input.skill.files) {
    const filePath = join(input.rootPath, "skills", input.skill.name, file.relativePath);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, file.content);
  }
}

const RESOURCES_DIR = "workspace-resources";
const isOutside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
};

export async function materializeWorkspaceResources(input: {
  readonly compileDirectoryPath: string;
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
}): Promise<HostBuildMetadata> {
  const resourcesRoot = join(input.compileDirectoryPath, RESOURCES_DIR);
  await rm(resourcesRoot, { force: true, recursive: true });
  const canonicalAppRoot = await realpath(input.hostMetadata.appRoot).catch(
    () => input.hostMetadata.appRoot,
  );
  const updatedNodes: Record<string, HostNodeMetadata> = {};
  const rootByNodeId = new Map<string, WorkspaceResourceRoot>();

  for (const [nodeId, node] of input.graph.nodesByNodeId) {
    const nodeMeta = input.hostMetadata.nodes[nodeId];
    if (nodeMeta === undefined) continue;
    const dirName = encodeURIComponent(nodeId);
    const nodeRoot = join(resourcesRoot, dirName);
    const workspaceRoot = join(nodeRoot, "workspace");
    await Promise.all([
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(join(nodeRoot, "skills"), { recursive: true }),
    ]);
    for (const workspace of nodeMeta.sandboxWorkspaces) {
      for (const entry of await readdir(workspace.sourcePath, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isFile()) {
          await cp(join(workspace.sourcePath, entry.name), join(workspaceRoot, entry.name), {
            recursive: true,
            verbatimSymlinks: true,
          });
        }
      }
    }
    for (const skill of node.agent.skills) {
      if (skill.sourceKind === "skill-package") {
        await copySkillPackageDirectory(
          canonicalAppRoot,
          skill.rootPath,
          join(nodeRoot, "skills", skill.name),
        );
      } else {
        await writeSkillPackageDirectory({
          rootPath: nodeRoot,
          skill: normalizeSkillPackage(skill),
        });
      }
    }
    const resourceRoot: WorkspaceResourceRoot = {
      contentHash: await hashDir(nodeRoot),
      logicalPath: normalizeLogicalPath(join(RESOURCES_DIR, dirName)),
      rootEntries: deriveResourceRootEntries(nodeMeta.sandboxWorkspaces),
    };
    rootByNodeId.set(nodeId, resourceRoot);
    updatedNodes[nodeId] = { ...nodeMeta, workspaceResourceRoot: resourceRoot };
    (node.agent as { workspaceResourceRoot: WorkspaceResourceRoot }).workspaceResourceRoot =
      resourceRoot;
    (node.agent as { skills: readonly ResolvedSkillDefinition[] }).skills = node.agent.skills.map(
      ({ files: _files, ...rest }) => rest,
    );
    (
      node.sandboxRegistry.sandbox as { workspaceResourceRoot: WorkspaceResourceRoot }
    ).workspaceResourceRoot = resourceRoot;
  }

  for (const node of input.graph.nodesByNodeId.values()) {
    const inheritance = node.sandboxRegistry.sandbox.inheritance;
    const ownerRoot = inheritance === undefined ? undefined : rootByNodeId.get(inheritance.nodeId);
    if (inheritance !== undefined && ownerRoot !== undefined) {
      (inheritance as { workspaceResourceRoot: WorkspaceResourceRoot }).workspaceResourceRoot =
        ownerRoot;
    }
  }

  return { ...input.hostMetadata, nodes: updatedNodes };
}

async function copySkillPackageDirectory(
  canonicalAppRoot: string,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  const [rootStats, canonicalSourceRoot] = await Promise.all([
    lstat(sourcePath),
    realpath(sourcePath),
  ]);
  if (rootStats.isSymbolicLink() && isOutside(canonicalAppRoot, canonicalSourceRoot)) {
    throw new Error(`Skill package symlink "${sourcePath}" resolves outside the application root.`);
  }
  const sourceRoot = rootStats.isSymbolicLink() ? canonicalSourceRoot : sourcePath;
  await mkdir(targetPath, { recursive: true });
  for (const entry of await readdir(sourceRoot, { withFileTypes: true })) {
    const entryPath = join(sourceRoot, entry.name);
    let copyFrom = entryPath;
    if (entry.isSymbolicLink()) {
      const target = await realpath(entryPath).catch(() => undefined);
      if (
        target !== undefined &&
        (entry.name.toLowerCase() === "skill.md" || isOutside(canonicalSourceRoot, target))
      ) {
        if (isOutside(canonicalAppRoot, target)) {
          throw new Error(
            `Skill package symlink "${entryPath}" resolves outside the application root.`,
          );
        }
        copyFrom = target;
      }
    }
    await cp(copyFrom, join(targetPath, entry.name), { recursive: true, verbatimSymlinks: true });
  }
}

async function hashDir(rootPath: string): Promise<string | undefined> {
  const walk = async (
    logicalDir: string,
    srcDir: string,
  ): Promise<{ readonly logicalPath: string; readonly sourcePath: string }[]> => {
    const files: { readonly logicalPath: string; readonly sourcePath: string }[] = [];
    for (const e of await readdir(srcDir, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.isFile()) continue;
      const sourcePath = join(srcDir, e.name);
      const logicalPath = pathPosix.join(logicalDir, e.name);
      if (e.isDirectory()) files.push(...(await walk(logicalPath, sourcePath)));
      else files.push({ logicalPath, sourcePath });
    }
    return files;
  };
  const files = (await walk(".", rootPath)).sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  if (files.length === 0) return undefined;
  const hash = createHash("sha256").update("eve-workspace-resource-root-v1\0");
  for (const f of files) {
    const content = await readFile(f.sourcePath);
    hash.update(`${f.logicalPath}\0${content.byteLength}\0`).update(content).update("\0");
  }
  return hash.digest("hex");
}

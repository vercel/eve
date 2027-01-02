import { createHash } from "node:crypto";
import { mkdir, readdir, readFile as readFsFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix as pathPosix, resolve } from "node:path";

import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";

import {
  getBoundSandboxEnvironment,
  getSandboxEnvironmentRuntime,
  isSandboxEnvironment,
  type SandboxEnvironmentIdentity,
  type SandboxSelector,
} from "#context/sandbox-environment.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { createRuntimeSandboxRegistry, type RuntimeSandboxRegistry } from "#sandbox/registry.js";
import { createSandboxProviderFiles } from "#sandbox/runtime/provider-files.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import { isParentSandboxConfig } from "#agent-config/sandbox.js";
import { normalizeSkillPackage } from "#agent-config/skill-package.js";
import type { InlineSandboxDefinition } from "#agent-config/types.js";
import { writeSkillPackagesToSandbox } from "#sandbox/skill-package.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { ToolDefinition } from "#tools/definition.js";
import { bash } from "#tools/provided/bash.js";
import { editFile } from "#tools/provided/edit-file.js";
import { readFile } from "#tools/provided/read-file.js";
import { writeFile } from "#tools/provided/write-file.js";

export { isParentSandboxConfig };

export const DEFAULT_SANDBOX_TOOLS: Readonly<Record<string, ToolDefinition<any, any>>> = {
  bash,
  read_file: readFile,
  write_file: writeFile,
  edit_file: editFile,
};

export interface ParentSandboxRef {
  readonly nodeId: string;
  readonly prepare?: () => Promise<SandboxPreparedArtifactsManifest>;
  readonly registry: RuntimeSandboxRegistry;
}

export interface InlineSandboxInfo {
  readonly environment?: SandboxEnvironmentIdentity;
  readonly prepare: () => Promise<SandboxPreparedArtifactsManifest>;
  readonly registry: RuntimeSandboxRegistry;
}

function hashNormalizedSkills(skills: readonly ReturnType<typeof normalizeSkillPackage>[]): string {
  const hash = createHash("sha256");
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  hash.update(`count:${sorted.length}\0`);
  for (const skill of sorted) {
    hash.update(`name:${skill.name}\0`);
    const fileEntries = [...skill.files].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );
    for (const file of fileEntries) {
      hash.update(`file:${file.relativePath}\0`);
      hash.update(file.content);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function hashWorkspaceSeedFiles(
  files: readonly { readonly path: string; readonly content: Uint8Array }[],
): string | undefined {
  if (files.length === 0) return undefined;
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  hash.update(`count:${sorted.length}\0`);
  for (const file of sorted) {
    hash.update(`file:${file.path}\0`);
    hash.update(file.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function collectWorkspaceSeedFiles(
  sourcePaths: readonly string[] | undefined,
): Promise<readonly { readonly path: string; readonly content: Uint8Array }[]> {
  if (sourcePaths === undefined || sourcePaths.length === 0) return [];
  const files: { readonly path: string; readonly content: Uint8Array }[] = [];
  const walk = async (rootDir: string, relDir: string): Promise<void> => {
    const entries = await readdir(join(rootDir, relDir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relPath = relDir.length > 0 ? pathPosix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(rootDir, relPath);
      else if (entry.isFile()) {
        files.push({
          content: new Uint8Array(await readFsFile(join(rootDir, relPath))),
          path: relPath,
        });
      }
    }
  };
  for (const dir of sourcePaths) await walk(dir, "");
  return files;
}

export function findBundledSandboxPreparedEntry(
  nodeId: string,
  providerName: string | undefined,
): SandboxPreparedArtifactsManifest["entries"][number] | undefined {
  if (providerName === undefined) return undefined;
  const bundledManifest = readBundledCompiledArtifacts()?.sandboxPreparedArtifacts;
  if (bundledManifest === undefined) return undefined;
  const canonicalNodeId = nodeId.startsWith("inline:")
    ? nodeId.replace(/^inline:[^/]+/, ROOT_RUNTIME_AGENT_NODE_ID)
    : nodeId;
  return bundledManifest.entries.find(
    (entry) =>
      (entry.nodeId === nodeId || entry.nodeId === canonicalNodeId) &&
      entry.providerName === providerName,
  );
}

export function normalizeInlineSandbox(
  sandbox: InlineSandboxDefinition,
  agentName: string,
  nodeId: string,
  isolatedAppRoot: string,
  staticSkills?: () => readonly NamedSkillDefinition[],
  parentSandbox?: ParentSandboxRef,
  workspaceSourcePaths?: readonly string[],
  sourceRevisionOverride?: string,
  sandboxFilesRoot?: string,
): InlineSandboxInfo {
  if (isParentSandboxConfig(sandbox)) {
    const baseRegistry = createRuntimeSandboxRegistry({
      sandbox: {
        exportName: "default",
        kind: "parent",
        logicalPath: "sandbox.ts",
        revisionHash: "",
        selector: sandbox as SandboxSelector,
        sourceId: `inline:${agentName}:sandbox`,
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
    });
    const parentEntry = parentSandbox?.registry.sandbox;
    const inheritedDef = parentEntry
      ? (parentEntry.inheritance?.definition ?? parentEntry.definition)
      : undefined;
    const inheritance =
      parentSandbox !== undefined &&
      parentEntry !== undefined &&
      inheritedDef?.kind === "independent"
        ? {
            definition: inheritedDef,
            nodeId: parentEntry.inheritance?.nodeId ?? parentSandbox.nodeId,
            workspaceResourceRoot:
              parentEntry.inheritance?.workspaceResourceRoot ?? parentEntry.workspaceResourceRoot,
          }
        : undefined;
    return {
      prepare: parentSandbox?.prepare ?? (async () => createSandboxPreparedArtifactsManifest([])),
      registry:
        inheritance !== undefined
          ? { sandbox: { ...baseRegistry.sandbox, inheritance } }
          : baseRegistry,
    };
  }
  let environment: SandboxEnvironmentIdentity;
  let selector: SandboxSelector;
  let explicitRevision: string | undefined;
  if (isSandboxEnvironment(sandbox)) {
    environment = sandbox;
    selector = defineSandbox(() => sandbox.open());
  } else if (typeof sandbox === "function") {
    const bound = getBoundSandboxEnvironment(sandbox);
    if (!bound) {
      throw new Error(
        `Agent "${agentName}" passed a defineSandbox() selector without an environment. Pass a SandboxEnvironment directly (for example JustBashSandbox.environment()) or { environment, select }.`,
      );
    }
    environment = bound;
    selector = sandbox;
  } else if (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "environment" in sandbox &&
    isSandboxEnvironment(sandbox.environment)
  ) {
    const env = sandbox.environment;
    environment = env;
    explicitRevision =
      typeof sandbox.revision === "string" && sandbox.revision.length > 0
        ? sandbox.revision
        : undefined;
    selector = sandbox.select ?? defineSandbox(() => env.open());
  } else {
    throw new Error(
      `Agent "${agentName}" passed an invalid inline sandbox definition. Pass a SandboxEnvironment (for example JustBashSandbox.environment()) or { environment, select }.`,
    );
  }

  const provider = getSandboxEnvironmentRuntime(environment);
  const hasWorkspaceSources = workspaceSourcePaths !== undefined && workspaceSourcePaths.length > 0;
  const sourceRevision =
    sourceRevisionOverride !== undefined
      ? sourceRevisionOverride
      : explicitRevision !== undefined
        ? `inline:${agentName}:${explicitRevision}`
        : provider.prepare === undefined && !hasWorkspaceSources
          ? `inline:${agentName}:${provider.providerName}:static`
          : `inline:${agentName}:${crypto.randomUUID()}`;
  const projectRoot = process.cwd();
  let preparedPromise: Promise<SandboxPreparedArtifactsManifest> | undefined;
  const prepare = () => {
    preparedPromise ??= (async () => {
      const bundledEntry = findBundledSandboxPreparedEntry(nodeId, provider.providerName);
      if (bundledEntry !== undefined) {
        return createSandboxPreparedArtifactsManifest([
          bundledEntry.nodeId === nodeId ? bundledEntry : { ...bundledEntry, nodeId },
        ]);
      }
      const skills = (staticSkills?.() ?? []).map((skill) => normalizeSkillPackage(skill));
      const skillsRevision = hashNormalizedSkills(skills);
      const workspaceFiles = await collectWorkspaceSeedFiles(workspaceSourcePaths);
      const workspaceRevision = hashWorkspaceSeedFiles(workspaceFiles);
      let effectiveAppRoot = isolatedAppRoot;
      const fallbackRoot = join(
        tmpdir(),
        "eve-sandbox-cache",
        createHash("sha256").update(isolatedAppRoot).digest("hex").slice(0, 16),
      );
      if (
        provider.providerName === "docker" ||
        provider.providerName === "just-bash" ||
        provider.providerName === "local" ||
        provider.prepare !== undefined ||
        skills.length > 0 ||
        workspaceFiles.length > 0
      ) {
        if (isVercelEnvironment() && !effectiveAppRoot.startsWith(tmpdir())) {
          effectiveAppRoot = fallbackRoot;
          await mkdir(effectiveAppRoot, { mode: 0o700, recursive: true });
        } else {
          try {
            await mkdir(effectiveAppRoot, { mode: 0o700, recursive: true });
          } catch (error) {
            const code =
              error instanceof Error && "code" in error
                ? (error as NodeJS.ErrnoException).code
                : undefined;
            if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") throw error;
            await mkdir(fallbackRoot, { mode: 0o700, recursive: true });
            effectiveAppRoot = fallbackRoot;
          }
        }
      }
      const artifact = await provider.implementation.prepare({
        files: createSandboxProviderFiles(sandboxFilesRoot ?? resolve(projectRoot, "sandbox")),
        isEmpty:
          provider.prepare === undefined && skills.length === 0 && workspaceFiles.length === 0,
        log: () => undefined,
        populate: async (c) => {
          const session = createConnectionSession(c);
          if (workspaceFiles.length > 0) await session.writeFiles({ files: workspaceFiles });
          if (skills.length > 0) await writeSkillPackagesToSandbox({ sandbox: session, skills });
          await provider.prepare?.(session);
        },
        resolveProjectPath: (p) => resolve(projectRoot, p),
        resourcesDirectory: async () => undefined,
        storagePath: join(effectiveAppRoot, ".eve", "sandbox-cache"),
        templateKey: (id) =>
          createSandboxProviderIdentity({
            ...id,
            skillsRevision,
            sourceRevision,
            ...(workspaceRevision !== undefined && { workspaceRevision }),
          }),
      });
      return createSandboxPreparedArtifactsManifest([
        { artifact, nodeId, providerName: provider.providerName },
      ]);
    })();
    preparedPromise.catch(() => void (preparedPromise = undefined));
    return preparedPromise;
  };
  return {
    environment,
    prepare,
    registry: createRuntimeSandboxRegistry({
      sandbox: {
        environment,
        exportName: "default",
        kind: "independent",
        logicalPath: "sandbox.ts",
        providerName: environment.provider,
        revisionHash: sourceRevision,
        selector,
        sourceId: `inline:${agentName}:sandbox`,
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
    }),
  };
}

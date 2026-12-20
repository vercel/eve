import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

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
import { normalizeSkillPackage, writeSkillPackagesToSandbox } from "#sandbox/skill-package.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import type { ToolDefinition } from "#tools/definition.js";
import { bash } from "#tools/provided/bash.js";
import { editFile } from "#tools/provided/edit-file.js";
import { readFile } from "#tools/provided/read-file.js";
import { writeFile } from "#tools/provided/write-file.js";

import type { InlineSandboxDefinition } from "./blueprint.js";

export const DEFAULT_SANDBOX_TOOLS: Readonly<Record<string, ToolDefinition<any, any>>> = {
  bash,
  read_file: readFile,
  write_file: writeFile,
  edit_file: editFile,
};

const PARENT_SANDBOX_SYMBOL = Symbol.for("eve.sandbox-parent-definition");

export interface InlineSandboxInfo {
  readonly environment?: SandboxEnvironmentIdentity;
  readonly prepare: () => Promise<SandboxPreparedArtifactsManifest>;
  readonly registry: RuntimeSandboxRegistry;
}

export function normalizeInlineSandbox(
  sandbox: InlineSandboxDefinition,
  agentName: string,
  nodeId: string,
  isolatedAppRoot: string,
  staticSkills?: () => readonly NamedSkillDefinition[],
): InlineSandboxInfo {
  if (typeof sandbox === "function" && Reflect.get(sandbox, PARENT_SANDBOX_SYMBOL) === true) {
    return {
      prepare: async () => createSandboxPreparedArtifactsManifest([]),
      registry: createRuntimeSandboxRegistry({
        sandbox: {
          exportName: "default",
          kind: "parent",
          logicalPath: "sandbox.ts",
          revisionHash: "",
          selector: sandbox,
          sourceId: `inline:${agentName}:sandbox`,
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
      }),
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
  const sourceRevision =
    explicitRevision !== undefined
      ? `inline:${agentName}:${explicitRevision}`
      : provider.prepare === undefined
        ? `inline:${agentName}:${provider.providerName}:static`
        : `inline:${agentName}:${crypto.randomUUID()}`;
  const projectRoot = process.cwd();
  let preparedPromise: Promise<SandboxPreparedArtifactsManifest> | undefined;
  const prepare = () => {
    preparedPromise ??= (async () => {
      const skills = (staticSkills?.() ?? []).map((skill) => normalizeSkillPackage(skill));
      if (
        provider.providerName !== "just-bash" ||
        provider.prepare !== undefined ||
        skills.length > 0
      ) {
        await mkdir(isolatedAppRoot, { mode: 0o700, recursive: true });
      }
      const artifact = await provider.implementation.prepare({
        files: createSandboxProviderFiles(resolve(projectRoot, "sandbox")),
        isEmpty: provider.prepare === undefined && skills.length === 0,
        log: () => undefined,
        populate: async (c) => {
          const session = createConnectionSession(c);
          if (skills.length > 0) {
            await writeSkillPackagesToSandbox({ sandbox: session, skills });
          }
          await provider.prepare?.(session);
        },
        resolveProjectPath: (p) => resolve(projectRoot, p),
        resourcesDirectory: async () => undefined,
        storagePath: join(projectRoot, ".eve", "sandbox-cache"),
        templateKey: (id) => createSandboxProviderIdentity({ ...id, sourceRevision }),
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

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
import {
  createRuntimeSandboxRegistry,
  type RuntimeSandboxRegistry,
} from "#runtime/sandbox/registry.js";
import type { ResolvedSandboxDefinition } from "#runtime/types.js";
import { createSandboxProviderFiles } from "#sandbox/runtime/provider-files.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import type { ToolDefinition } from "#tools/definition.js";
import { bash } from "#tools/provided/bash.js";
import { editFile } from "#tools/provided/edit-file.js";
import { glob } from "#tools/provided/glob.js";
import { grep } from "#tools/provided/grep.js";
import { readFile } from "#tools/provided/read-file.js";
import { writeFile } from "#tools/provided/write-file.js";

import type { InlineSandboxDefinition } from "./blueprint.js";

export const DEFAULT_SANDBOX_TOOLS: Readonly<Record<string, ToolDefinition<any, any>>> = {
  bash,
  edit_file: editFile,
  glob,
  grep,
  read_file: readFile,
  write_file: writeFile,
};

export interface InlineSandboxInfo {
  readonly environment: SandboxEnvironmentIdentity;
  readonly prepare: () => Promise<SandboxPreparedArtifactsManifest>;
  readonly registry: RuntimeSandboxRegistry;
}

function inlineSandboxRevision(_environment: object, agentName: string): string {
  return `inline:${agentName}:${crypto.randomUUID()}`;
}

export function normalizeInlineSandbox(
  sandbox: InlineSandboxDefinition,
  agentName: string,
  nodeId: string,
  isolatedAppRoot: string,
): InlineSandboxInfo {
  let environment: SandboxEnvironmentIdentity | undefined;
  let selector: SandboxSelector | undefined;
  if (isSandboxEnvironment(sandbox)) {
    environment = sandbox;
    selector = defineSandbox(() => sandbox.open());
  } else if (typeof sandbox === "function") {
    environment = getBoundSandboxEnvironment(sandbox);
    selector = sandbox;
    if (environment === undefined) {
      throw new Error(
        `Agent "${agentName}" passed a SandboxSelector to defineAgent({ sandbox }) without an environment. Pass the SandboxEnvironment directly (for example JustBashSandbox.environment()) or { environment, select }.`,
      );
    }
  } else if (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "environment" in sandbox &&
    isSandboxEnvironment(sandbox.environment)
  ) {
    environment = sandbox.environment;
    selector = sandbox.select ?? defineSandbox(() => sandbox.environment.open());
  } else {
    throw new Error(
      `Agent "${agentName}" passed an invalid inline sandbox definition. Pass a SandboxEnvironment (for example JustBashSandbox.environment()) or { environment, select }.`,
    );
  }

  const sourceRevision = inlineSandboxRevision(environment, agentName);
  const resolvedSandbox: ResolvedSandboxDefinition = {
    environment,
    exportName: "default",
    kind: "independent",
    logicalPath: "sandbox.ts",
    providerName: environment.provider,
    revisionHash: sourceRevision,
    selector,
    sourceId: `inline:${agentName}:sandbox`,
    sourceKind: "module",
  };
  const provider = getSandboxEnvironmentRuntime(environment);
  const projectRoot = process.cwd();
  let preparedPromise: Promise<SandboxPreparedArtifactsManifest> | undefined;
  const prepare = (): Promise<SandboxPreparedArtifactsManifest> => {
    preparedPromise ??= (async () => {
      await mkdir(isolatedAppRoot, { mode: 0o700, recursive: true });
      const storagePath = join(isolatedAppRoot, ".eve", "sandbox-cache");
      const artifact = await provider.implementation.prepare({
        files: createSandboxProviderFiles(resolve(projectRoot, "sandbox")),
        isEmpty: provider.prepare === undefined,
        log: () => undefined,
        async populate(connection) {
          if (provider.prepare === undefined) return;
          await provider.prepare(createConnectionSession(connection));
        },
        resolveProjectPath: (p) => resolve(projectRoot, p),
        resourcesDirectory: async () => undefined,
        storagePath,
        templateKey: (identity) =>
          createSandboxProviderIdentity({
            ...identity,
            sourceRevision,
          }),
      });
      return createSandboxPreparedArtifactsManifest([
        {
          artifact,
          nodeId,
          providerName: provider.providerName,
        },
      ]);
    })();
    preparedPromise.catch(() => {
      preparedPromise = undefined;
    });
    return preparedPromise;
  };
  return {
    environment,
    prepare,
    registry: createRuntimeSandboxRegistry({
      sandbox: resolvedSandbox,
      workspaceResourceRoot: {
        logicalPath: "workspace",
        rootEntries: [],
      },
    }),
  };
}

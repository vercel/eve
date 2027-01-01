import type { ResolvedSandboxDefinition, WorkspaceResourceRoot } from "#compiler/types.js";

export interface RuntimeRegisteredSandbox {
  readonly definition: ResolvedSandboxDefinition;
  readonly workspaceResourceRoot: WorkspaceResourceRoot;
  readonly inheritance?: {
    readonly definition: ResolvedSandboxDefinition;
    readonly nodeId: string;
    readonly workspaceResourceRoot: WorkspaceResourceRoot;
  };
}

export function owningSandboxDefinition(
  sandbox: RuntimeRegisteredSandbox,
): ResolvedSandboxDefinition {
  return sandbox.inheritance?.definition ?? sandbox.definition;
}

export interface RuntimeSandboxRegistry {
  readonly sandbox: RuntimeRegisteredSandbox;
}

export function createRuntimeSandboxRegistry(input: {
  readonly sandbox: ResolvedSandboxDefinition;
  readonly workspaceResourceRoot: WorkspaceResourceRoot;
}): RuntimeSandboxRegistry {
  const definition = input.sandbox;
  if (
    definition.kind === "parent" &&
    (input.workspaceResourceRoot.contentHash !== undefined ||
      input.workspaceResourceRoot.rootEntries.length > 0)
  ) {
    throw new Error(
      `Sandbox "${definition.logicalPath}" selects parent.sandbox but has managed workspace resources. Remove the child workspace or give the child its own sandbox.`,
    );
  }
  return {
    sandbox: {
      definition,
      workspaceResourceRoot: input.workspaceResourceRoot,
    },
  };
}

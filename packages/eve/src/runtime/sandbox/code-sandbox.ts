import type { SandboxTemplateResources } from "#execution/sandbox/prewarm.js";
import { createSandboxProviderFiles } from "#execution/sandbox/provider-files.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { defineSandbox, type SandboxSelector } from "#public/definitions/sandbox.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import {
  getSandboxEnvironmentRuntime,
  type SandboxEnvironmentIdentity,
} from "#shared/sandbox-environment.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";
import type { RuntimeSandboxSession } from "#shared/sandbox-session.js";

export interface CodeSandbox {
  readonly registry: RuntimeSandboxRegistry;
  readonly preparedArtifact: () => Promise<SandboxPreparedArtifact>;
  readonly appRoot: string;
}

export interface CodeSandboxOptions {
  readonly revision?: string;
  readonly appRoot?: string;
  readonly resources?: SandboxTemplateResources;
  readonly sandboxRoot?: string;
  readonly selector?: SandboxSelector;
  readonly workspaceEntries?: readonly string[];
}

export type CodeSandboxEnvironment = SandboxEnvironmentIdentity & {
  open(): Promise<RuntimeSandboxSession>;
};

export function codeSandbox(
  environment: CodeSandboxEnvironment,
  options: CodeSandboxOptions = {},
): CodeSandbox {
  const appRoot = options.appRoot ?? process.cwd();
  const revision = options.revision ?? "code:default";
  let prepared: Promise<SandboxPreparedArtifact> | undefined;
  const preparedArtifact = () => {
    prepared ??= (async () => {
      const provider = getSandboxEnvironmentRuntime(environment);
      const { createSandboxPrepareContext } = await import("#execution/sandbox/prewarm.js");
      return await provider.implementation.prepare(
        createSandboxPrepareContext({
          appRoot,
          files: createSandboxProviderFiles(options.sandboxRoot ?? appRoot),
          log: () => {},
          provider,
          resources: options.resources ?? {},
          sourceRevision: revision,
          storagePath: resolveSandboxCacheDirectory(appRoot),
        }),
      );
    })();
    prepared.catch(() => {
      prepared = undefined;
    });
    return prepared;
  };
  return codeSandboxWith(environment, {
    appRoot,
    preparedArtifact,
    revision,
    selector: options.selector,
    workspaceEntries: options.workspaceEntries,
  });
}

export function codeSandboxWith(
  environment: CodeSandboxEnvironment,
  options: {
    readonly appRoot: string;
    readonly revision: string;
    readonly preparedArtifact: () => Promise<SandboxPreparedArtifact>;
    readonly selector?: SandboxSelector;
    readonly workspaceEntries?: readonly string[];
  },
): CodeSandbox {
  return {
    appRoot: options.appRoot,
    preparedArtifact: options.preparedArtifact,
    registry: {
      sandbox: {
        definition: {
          environment,
          kind: "independent",
          logicalPath: "sandbox.ts",
          revisionHash: options.revision,
          selector: options.selector ?? defineSandbox(() => environment.open()),
          sourceId: "code:sandbox",
          sourceKind: "module",
        },
        workspaceResourceRoot: {
          logicalPath: "workspace",
          rootEntries: options.workspaceEntries ?? [],
        },
      },
    },
  };
}

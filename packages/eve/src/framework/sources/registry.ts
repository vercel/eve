import type {
  AgentModuleBacking,
  AgentModuleCandidate,
  ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import { memoizeModuleNamespaceFactories } from "#compiler/source-graph.js";
import { DEFAULT_TOOL_MODULES, DEFAULT_TOOLS } from "#framework/sources/default-tools.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

interface FrameworkModuleEntry {
  readonly loadNamespace: () => Promise<ProgrammaticModuleNamespace>;
  readonly logicalPath: string;
  readonly semanticRevision?: string;
}

const REVISION = `eve@${resolveInstalledPackageInfo().version}:compiled-manifest-v54`;

const LOCAL_DEFAULT_MODULES: readonly FrameworkModuleEntry[] = [
  { logicalPath: "agent.ts", loadNamespace: () => import("#framework/sources/modules/agent.js") },
  {
    logicalPath: "sandbox.ts",
    semanticRevision: "eve:default-sandbox:v1",
    loadNamespace: () => import("#framework/sources/modules/sandbox.js"),
  },
  ...DEFAULT_TOOLS.map((name) => DEFAULT_TOOL_MODULES[name]),
];

const ROOT_DEFAULT_MODULES: readonly FrameworkModuleEntry[] = [
  { logicalPath: "tools/agent.ts", loadNamespace: () => import("#tools/framework/agent.js") },
  {
    logicalPath: "channels/eve.ts",
    loadNamespace: () => import("#framework/sources/modules/eve-channel.js"),
  },
  {
    logicalPath: "channels/home.ts",
    loadNamespace: () => import("#framework/sources/modules/home-channel.js"),
  },
];

const FRAMEWORK_SOURCES = new Map<string, ReadonlyMap<string, FrameworkModuleEntry>>([
  ["eve:defaults", new Map(LOCAL_DEFAULT_MODULES.map((m) => [m.logicalPath, m]))],
  ["eve:root-defaults", new Map(ROOT_DEFAULT_MODULES.map((m) => [m.logicalPath, m]))],
]);

export function createFrameworkModuleCandidates(input: {
  readonly isRoot: boolean;
  readonly nodeId: string;
}): AgentModuleCandidate[] {
  const groups: ReadonlyArray<readonly [string, readonly FrameworkModuleEntry[]]> = input.isRoot
    ? [
        ["eve:defaults", LOCAL_DEFAULT_MODULES],
        ["eve:root-defaults", ROOT_DEFAULT_MODULES],
      ]
    : [["eve:defaults", LOCAL_DEFAULT_MODULES]];
  return groups.flatMap(([registryId, modules]) =>
    modules.map((module) =>
      Object.freeze({
        backing: Object.freeze({
          kind: "programmatic" as const,
          moduleId: module.logicalPath,
          registryId,
          revision: REVISION,
          ...(module.semanticRevision !== undefined && {
            semanticRevision: module.semanticRevision,
          }),
        }),
        form: "direct" as const,
        layer: "framework-default" as const,
        logicalPath: module.logicalPath,
        nodeId: input.nodeId,
        owner: { feature: registryId, kind: "framework" as const },
        sourceId: `${registryId}:${module.logicalPath}`,
      }),
    ),
  );
}

export async function loadFrameworkProgrammaticModule(
  backing: Extract<AgentModuleBacking, { readonly kind: "programmatic" }>,
): Promise<ProgrammaticModuleNamespace> {
  const source = FRAMEWORK_SOURCES.get(backing.registryId);
  if (source === undefined) {
    throw new Error(`Unknown framework programmatic source "${backing.registryId}".`);
  }
  if (backing.revision !== REVISION) {
    throw new Error(
      `Programmatic source "${backing.registryId}" revision mismatch: artifact requires "${backing.revision}", registry provides "${REVISION}".`,
    );
  }
  const module = source.get(backing.moduleId);
  if (module === undefined) {
    throw new Error(
      `Programmatic source "${backing.registryId}" does not register module "${backing.moduleId}".`,
    );
  }
  if (module.semanticRevision !== backing.semanticRevision) {
    throw new Error(
      `Programmatic module "${backing.registryId}:${module.logicalPath}" semantic revision does not match the compiled binding.`,
    );
  }
  const namespace = await module.loadNamespace();
  if (namespace === null || typeof namespace !== "object") {
    throw new Error(
      `Programmatic module "${backing.registryId}:${module.logicalPath}" loader must return a module namespace object.`,
    );
  }
  return memoizeModuleNamespaceFactories(namespace);
}

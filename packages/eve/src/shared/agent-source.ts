export type AgentSourceOwner =
  | { readonly kind: "application" }
  | { readonly feature: string; readonly kind: "framework" }
  | {
      readonly kind: "extension";
      readonly mountId: string;
      readonly namespace: string;
      readonly packageName: string;
    };

export type AgentSourceLayer =
  | "framework-default"
  | "extension-package"
  | "extension-override"
  | "application";

export type AgentSourceForm = "derived" | "direct";

export type AgentModuleBacking =
  | {
      readonly externalDependencies: readonly string[];
      readonly mountId?: string;
      readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
      readonly kind: "filesystem";
      readonly sourcePath: string;
    }
  | {
      readonly mountId?: string;
      readonly kind: "programmatic";
      readonly moduleId: string;
      readonly registryId: string;
      readonly revision: string;
      readonly semanticRevision?: string;
    };

export type AgentSourceBacking =
  | AgentModuleBacking
  | { readonly kind: "resource"; readonly sourcePath: string };

export interface AgentSourceDescriptor {
  readonly backing: AgentSourceBacking;
  readonly form: AgentSourceForm;
  readonly layer: AgentSourceLayer;
  readonly logicalPath: string;
  readonly owner: AgentSourceOwner;
  readonly sourceId: string;
}

export interface AgentModuleBinding {
  readonly backing: AgentModuleBacking;
  readonly logicalPath: string;
  readonly owner: AgentSourceOwner;
}

export interface CompiledModuleBinding extends AgentModuleBinding {
  readonly usage: { readonly compile: boolean; readonly runtimeEntry: boolean };
}

export type AgentSourceCompositionEntry =
  | {
      readonly kind: "shadowed";
      readonly source: AgentSourceDescriptor;
      readonly winnerSourceId: string;
    }
  | { readonly kind: "disabled"; readonly source: AgentSourceDescriptor };

export interface AgentSourceComposition {
  readonly entries: readonly AgentSourceCompositionEntry[];
}

export type ProgrammaticModuleNamespace = Readonly<Record<string, unknown>>;

export interface AgentModuleCandidate extends AgentSourceDescriptor {
  readonly backing: AgentModuleBacking;
  readonly exportName?: string;
  readonly nodeId: string;
}

export function memoizeModuleNamespaceFactories(
  namespace: ProgrammaticModuleNamespace,
): ProgrammaticModuleNamespace {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(namespace).map(([exportName, exportValue]) => {
        if (typeof exportValue !== "function") return [exportName, exportValue];
        let invocation: Promise<unknown> | undefined;
        return [
          exportName,
          new Proxy(exportValue, {
            apply(target, thisArgument, argumentsList) {
              if (argumentsList.length > 0)
                return Reflect.apply(target, thisArgument, argumentsList);
              invocation ??= Promise.resolve()
                .then(() => Reflect.apply(target, thisArgument, argumentsList))
                .catch((error) => {
                  invocation = undefined;
                  throw error;
                });
              return invocation;
            },
          }),
        ];
      }),
    ),
  );
}

import {
  canonicalizePath,
  isExtensionModule,
  parseExtensionMountId,
} from "#internal/bundler/extension-mount-plugin.js";
import { exactRegex, prefixRegex } from "#internal/bundler/filters.js";

interface ExtensionScope {
  readonly sourceRoot: string;
  readonly mountId: string;
}

const CONTEXT_VIRTUAL_PREFIX = "\0eve-ext-scope:context:";

export interface ExtensionScopeBundlerPlugin {
  readonly name: string;
  readonly resolveId: {
    readonly filter: { readonly id: RegExp };
    handler(source: string, importer: string | undefined): string | undefined;
  };
  readonly load: {
    readonly filter: { readonly id: RegExp };
    handler(id: string): { code: string; moduleType: "js" } | undefined;
  };
}

function shimSource(mountId: string): string {
  return [
    `import { defineMountedState } from "eve/internal/mount-state";`,
    `export function defineState(name, initial) {`,
    `  return defineMountedState(${JSON.stringify(mountId)}, name, initial);`,
    `}`,
    "",
  ].join("\n");
}

function scopeHooks(
  name: string,
  mountFor: (importer: string) => string | undefined,
): ExtensionScopeBundlerPlugin {
  return {
    name,
    resolveId: {
      filter: { id: exactRegex("eve/context") },
      handler(source: string, importer: string | undefined) {
        if (source !== "eve/context" || importer === undefined || importer.startsWith("\0")) {
          return undefined;
        }
        const mountId = mountFor(importer);
        return mountId === undefined
          ? undefined
          : `${CONTEXT_VIRTUAL_PREFIX}${encodeURIComponent(mountId)}`;
      },
    },
    load: {
      filter: { id: prefixRegex(CONTEXT_VIRTUAL_PREFIX) },
      handler(id: string) {
        if (!id.startsWith(CONTEXT_VIRTUAL_PREFIX)) return undefined;
        const mountId = decodeURIComponent(id.slice(CONTEXT_VIRTUAL_PREFIX.length));
        return { code: shimSource(mountId), moduleType: "js" as const };
      },
    },
  };
}

export function createExtensionScopePlugin(
  scopes: readonly ExtensionScope[],
): ExtensionScopeBundlerPlugin | null {
  if (scopes.length === 0) return null;
  const canonicalScopes = scopes.map((scope) => ({
    root: canonicalizePath(scope.sourceRoot),
    mountId: scope.mountId,
  }));
  return scopeHooks("eve-extension-scope", (importer) => {
    const { filePath, mountId } = parseExtensionMountId(importer);
    const path = canonicalizePath(filePath);
    if (mountId !== undefined) {
      const owned = canonicalScopes.find((scope) => scope.mountId === mountId);
      if (owned === undefined) throw new Error(`Unknown extension mount "${mountId}".`);
      return isExtensionModule(path, owned.root) ? owned.mountId : undefined;
    }
    const matches = canonicalScopes.filter((scope) => isExtensionModule(path, scope.root));
    if (matches.length === 0) return undefined;
    if (matches.length > 1) throw new Error(`Ambiguous extension scope for "${path}".`);
    return matches[0]!.mountId;
  });
}

export function createFixedMountScopePlugin(mountId: string): ExtensionScopeBundlerPlugin {
  return scopeHooks("eve-extension-scope-fixed", () => mountId);
}

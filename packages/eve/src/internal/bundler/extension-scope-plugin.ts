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

const VIRTUAL_PREFIX = "\0eve-ext-scope:";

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

function importerPath(importer: string): string {
  const queryOrHashIndex = importer.search(/[?#]/);
  return canonicalizePath(queryOrHashIndex === -1 ? importer : importer.slice(0, queryOrHashIndex));
}

function shimSource(mountId: string): string {
  return [
    `import { defineMountedState } from "eve/internal/mount-state";`,
    // Keep eve/context's other runtime exports. Importers starting with "\0" are not
    // redirected, so this resolves to the real module.
    `export { getCurrentAuth } from "eve/context";`,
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
        if (mountId === undefined) return undefined;
        return `${VIRTUAL_PREFIX}context:${encodeURIComponent(mountId)}`;
      },
    },
    load: {
      filter: { id: prefixRegex(VIRTUAL_PREFIX) },
      handler(id: string) {
        if (!id.startsWith(VIRTUAL_PREFIX)) {
          return undefined;
        }
        const descriptor = id.slice(VIRTUAL_PREFIX.length);
        const separatorIndex = descriptor.indexOf(":");
        if (descriptor.slice(0, separatorIndex) !== "context") return undefined;
        const mountId = decodeURIComponent(descriptor.slice(separatorIndex + 1));
        return { code: shimSource(mountId), moduleType: "js" as const };
      },
    },
  };
}

export function createExtensionScopePlugin(
  scopes: readonly ExtensionScope[],
): ExtensionScopeBundlerPlugin | null {
  if (scopes.length === 0) {
    return null;
  }
  const canonicalScopes = scopes.map((scope) => ({
    root: canonicalizePath(scope.sourceRoot),
    mountId: scope.mountId,
  }));
  return scopeHooks("eve-extension-scope", (importer) => {
    const { filePath, mountId } = parseExtensionMountId(importer);
    if (mountId !== undefined) {
      const owned = canonicalScopes.find((scope) => scope.mountId === mountId);
      if (owned === undefined) throw new Error(`Unknown extension mount "${mountId}".`);
      return isExtensionModule(canonicalizePath(filePath), owned.root) ? owned.mountId : undefined;
    }
    const path = importerPath(importer);
    const matches = canonicalScopes.filter((scope) => isExtensionModule(path, scope.root));
    if (matches.length === 0) return undefined;
    if (matches.length > 1) {
      throw new Error(`Ambiguous extension scope for "${path}".`);
    }
    return matches[0]!.mountId;
  });
}

export function createFixedMountScopePlugin(mountId: string): ExtensionScopeBundlerPlugin {
  return scopeHooks("eve-extension-scope-fixed", () => mountId);
}

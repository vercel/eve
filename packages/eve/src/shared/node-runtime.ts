import type * as AsyncHooks from "node:async_hooks";
import type * as NodeCrypto from "node:crypto";
import type * as NodeModule from "node:module";

interface OptionalNodeBuiltins {
  readonly "node:async_hooks": typeof AsyncHooks;
  readonly "node:crypto": typeof NodeCrypto;
  readonly "node:module": typeof NodeModule;
}

export const nodeBuffer: typeof Buffer | undefined =
  typeof Buffer === "function" ? Buffer : undefined;

export function readEnv(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

export function nodeCwd(): string | undefined {
  return typeof process === "undefined" ? undefined : process.cwd();
}

export function nodeBuiltin<const Id extends keyof OptionalNodeBuiltins>(
  id: Id,
): OptionalNodeBuiltins[Id] | undefined {
  if (typeof process === "undefined") {
    return undefined;
  }
  switch (id) {
    case "node:async_hooks":
      return process.getBuiltinModule?.("node:async_hooks") as OptionalNodeBuiltins[Id] | undefined;
    case "node:crypto":
      return process.getBuiltinModule?.("node:crypto") as OptionalNodeBuiltins[Id] | undefined;
    case "node:module":
      return process.getBuiltinModule?.("node:module") as OptionalNodeBuiltins[Id] | undefined;
    default:
      return undefined;
  }
}

export function requireEveInternal<T>(subpath: string, callerUrl: string, feature: string): T {
  const nodeModule = nodeBuiltin("node:module");
  if (nodeModule === undefined) {
    throw new Error(`${feature} requires a Node.js runtime.`);
  }
  const hash = "#";
  const specifier = `${hash}${subpath}`;
  const localReq = nodeModule.createRequire(callerUrl);
  try {
    return localReq(specifier) as T;
  } catch (localError) {
    const code = (localError as { readonly code?: unknown } | null)?.code;
    if (code !== "ERR_PACKAGE_IMPORT_NOT_DEFINED" && code !== "MODULE_NOT_FOUND") {
      throw localError;
    }
    const cwd = nodeCwd();
    const searchPaths = cwd === undefined ? undefined : [cwd];
    const pkgName = "eve";
    const resolvedEve = localReq.resolve(pkgName, searchPaths ? { paths: searchPaths } : undefined);
    return nodeModule.createRequire(resolvedEve)(specifier) as T;
  }
}

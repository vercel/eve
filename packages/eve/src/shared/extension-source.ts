const EXTENSION_SOURCE_ROOT = Symbol.for("eve.extension-source-root");
const MOUNTED_EXTENSION_CONFIG = Symbol.for("eve.mounted-extension-config");

export function attachExtensionSourceRoot(target: object, sourceRoot: string | undefined): void {
  if (sourceRoot === undefined) return;
  Object.defineProperty(target, EXTENSION_SOURCE_ROOT, {
    configurable: false,
    enumerable: false,
    value: sourceRoot,
    writable: false,
  });
}

export function readExtensionSourceRoot(value: unknown): string | undefined {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return undefined;
  }
  const sourceRoot = Reflect.get(value, EXTENSION_SOURCE_ROOT);
  return typeof sourceRoot === "string" && sourceRoot.length > 0 ? sourceRoot : undefined;
}

export function attachMountedExtensionConfig(
  target: object,
  config: Record<string, unknown>,
): void {
  Object.defineProperty(target, MOUNTED_EXTENSION_CONFIG, {
    configurable: false,
    enumerable: false,
    value: config,
    writable: false,
  });
}

export function readMountedExtensionConfig(value: unknown): Record<string, unknown> | undefined {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return undefined;
  }
  const config = Reflect.get(value, MOUNTED_EXTENSION_CONFIG);
  return typeof config === "object" && config !== null
    ? (config as Record<string, unknown>)
    : undefined;
}

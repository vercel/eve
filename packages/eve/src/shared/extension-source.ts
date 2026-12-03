import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_SOURCE_ROOT = Symbol.for("eve.extension-source-root");
const EXTENSION_ENTRY_PATTERN = /^extension\.(?:[cm]?js|[cm]?ts)$/;

export function captureExtensionSourceRoot(skipFileUrl?: string): string | undefined {
  const skipFilePath =
    skipFileUrl !== undefined && skipFileUrl.startsWith("file://")
      ? fileURLToPath(skipFileUrl)
      : skipFileUrl;
  const previous = Error.prepareStackTrace;
  let stack: readonly NodeJS.CallSite[] = [];
  try {
    Error.prepareStackTrace = (_error, frames) => frames;
    const holder = new Error();
    const captured = holder.stack as unknown;
    if (Array.isArray(captured)) {
      stack = captured as readonly NodeJS.CallSite[];
    }
  } finally {
    Error.prepareStackTrace = previous;
  }

  for (const frame of stack) {
    const raw = frame.getFileName();
    if (typeof raw !== "string" || raw.length === 0) continue;
    const filePath = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    if (skipFilePath !== undefined && filePath === skipFilePath) continue;
    if (EXTENSION_ENTRY_PATTERN.test(basename(filePath))) {
      return dirname(filePath);
    }
  }
  return undefined;
}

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

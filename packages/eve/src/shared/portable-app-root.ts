import { posix as posixPath, resolve } from "node:path";

export const PORTABLE_APP_ROOT_MARKER = "eve-app-root:";
export const PORTABLE_PACKAGE_MARKER = "eve-package:";

const PATH_KEYS: ReadonlySet<string> = new Set(["entryPath", "sourcePath", "sourceRoot"]);
const NODE_MODULES_SEGMENT = "/node_modules/";

const toPosix = (value: string): string => value.replaceAll("\\", "/").replace(/\/+$/u, "");

function mapStrings(
  value: unknown,
  map: (text: string, key: string | undefined) => string,
  key?: string,
): unknown {
  if (typeof value === "string") return map(value, key);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map, key));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, item]) => [entryKey, mapStrings(item, map, entryKey)]),
    );
  }
  return value;
}

const isAbsolutePosix = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:\//u.test(path);

const packageRelativePath = (posix: string): string | undefined => {
  const index = posix.lastIndexOf(NODE_MODULES_SEGMENT);
  return index === -1 ? undefined : posix.slice(index + NODE_MODULES_SEGMENT.length);
};

export function relativizeAppRootPaths<T>(value: T, appRoot: string): T {
  const root = toPosix(appRoot);
  return mapStrings(value, (text, key) => {
    const posix = text.replaceAll("\\", "/");
    if (posix === root) return `${PORTABLE_APP_ROOT_MARKER}.`;
    if (posix.startsWith(`${root}/`))
      return `${PORTABLE_APP_ROOT_MARKER}${posix.slice(root.length + 1)}`;
    if (key !== undefined && PATH_KEYS.has(key) && isAbsolutePosix(posix)) {
      const inPackage = packageRelativePath(posix);
      if (inPackage !== undefined) return `${PORTABLE_PACKAGE_MARKER}${inPackage}`;
      const relative = posixPath.relative(root, posix);
      if (!isAbsolutePosix(relative)) return `${PORTABLE_APP_ROOT_MARKER}${relative}`;
    }
    return text;
  }) as T;
}

export function resolveAppRootPaths<T>(value: T, appRoot: string): T {
  return mapStrings(value, (text) =>
    text.startsWith(PORTABLE_APP_ROOT_MARKER)
      ? resolve(appRoot, text.slice(PORTABLE_APP_ROOT_MARKER.length))
      : text,
  ) as T;
}

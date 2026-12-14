import { sep } from "node:path";

export function normalizeLogicalPath(input: string): string {
  return input.replaceAll(sep, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function stripLogicalPathExtension(input: string): string {
  const normalizedPath = normalizeLogicalPath(input);
  const lastSlashIndex = normalizedPath.lastIndexOf("/");
  const lastDotIndex = normalizedPath.lastIndexOf(".");

  if (lastDotIndex === -1 || lastDotIndex < lastSlashIndex) {
    return normalizedPath;
  }

  return normalizedPath.slice(0, lastDotIndex);
}

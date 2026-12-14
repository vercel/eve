import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { parseWithRolldownModule } from "#internal/bundler/rolldown.js";

const HOST_LOCAL_MARKERS = ["file://", "/.pnpm/"] as const;

export async function assertPortableAgentEntryCode(
  code: string,
  hostRoots: readonly string[],
): Promise<void> {
  assertNoHostRoots(code, hostRoots, "agent-entry.mjs");
  const specifiers = await collectModuleSpecifiers(code);
  for (const specifier of specifiers) {
    if (!isBareSpecifier(specifier) || EVE_DIST_PATH.test(specifier)) {
      throw new Error(
        `Portable bundle leak in agent-entry.mjs: import "${specifier}" is not a bare package specifier.`,
      );
    }
  }
}

export async function assertPortableMetadata(
  compileDirectoryPath: string,
  hostRoots: readonly string[],
): Promise<void> {
  for (const name of ["compile-metadata.json", "model-metadata.json"]) {
    const path = join(compileDirectoryPath, name);
    if (await exists(path)) assertNoHostLocalText(await readFile(path, "utf8"), hostRoots, name);
  }
  await assertNoHostLocalSymlinks(join(compileDirectoryPath, "workspace-resources"));
  const preparedPath = join(compileDirectoryPath, "sandbox-prepared-artifacts.json");
  if (await exists(preparedPath)) {
    assertNoHostLocalText(
      await readFile(preparedPath, "utf8"),
      hostRoots,
      "sandbox-prepared-artifacts.json",
    );
  }
}

export function assertNoHostLocalText(
  text: string,
  hostRoots: readonly string[],
  file: string,
): void {
  const normalized = normalizeSlashes(text);
  for (const marker of HOST_LOCAL_MARKERS) {
    if (normalized.includes(marker)) {
      throw new Error(`Portable bundle leak in ${file}: found host-local text "${marker}".`);
    }
  }
  assertNoHostRoots(text, hostRoots, file);
}

export function assertNoHostRoots(text: string, hostRoots: readonly string[], file: string): void {
  const normalized = normalizeSlashes(text);
  for (const root of hostRoots) {
    if (containsPath(normalized, root)) {
      throw new Error(`Portable bundle leak in ${file}: found host-local text "${root}".`);
    }
  }
}

async function assertNoHostLocalSymlinks(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await assertNoHostLocalSymlinks(path);
    } else if ((await lstat(path)).isSymbolicLink()) {
      const link = await readlink(path);
      if (isAbsolute(link) || /^[A-Za-z]:[\\/]/u.test(link)) {
        throw new Error(
          `Portable bundle leak in symlink ${entry.name}: absolute target "${link}" does not exist on another host.`,
        );
      }
    }
  }
}

const EVE_DIST_PATH = /^eve[\\/]+dist([\\/]|$)/u;

export async function canonicalHostRoots(roots: readonly string[]): Promise<readonly string[]> {
  const resolved = await Promise.all(
    roots.map(async (root) => [toPosixRoot(root), toPosixRoot(await realpath(root))] as const),
  );
  return [...new Set(resolved.flat())];
}

const containsPath = (text: string, root: string): boolean =>
  new RegExp(`(?<![\\w.@+~-]|:/)${escapeRegExp(root)}(?![\\w.@+~-])`, "u").test(text);

const normalizeSlashes = (text: string): string =>
  text.replaceAll("\\\\", "/").replaceAll("\\", "/");

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const toPosixRoot = (root: string): string => root.replaceAll("\\", "/").replace(/\/+$/u, "");

const isBareSpecifier = (specifier: string): boolean =>
  !specifier.startsWith(".") &&
  !specifier.startsWith("/") &&
  !specifier.startsWith("file:") &&
  !/^[A-Za-z]:[\\/]/u.test(specifier);

async function collectModuleSpecifiers(code: string): Promise<readonly string[]> {
  const parsed = await parseWithRolldownModule("agent-entry.mjs", code);
  const specifiers = new Set<string>();
  for (const staticImport of parsed.module.staticImports)
    specifiers.add(staticImport.moduleRequest.value);
  for (const staticExport of parsed.module.staticExports) {
    for (const entry of staticExport.entries) {
      if (entry.moduleRequest !== null) specifiers.add(entry.moduleRequest.value);
    }
  }
  for (const dynamicImport of parsed.module.dynamicImports) {
    const literal = /^["'`]([^"'`]*)["'`]$/u.exec(
      code.slice(dynamicImport.moduleRequest.start, dynamicImport.moduleRequest.end),
    );
    if (literal !== null) specifiers.add(literal[1]!);
  }
  return [...specifiers];
}

const exists = async (path: string): Promise<boolean> =>
  await stat(path).then(
    () => true,
    () => false,
  );

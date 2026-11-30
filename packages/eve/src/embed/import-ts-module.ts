import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

import { sha256Hex } from "#shared/digest.js";

function isExternalSpecifier(id: string, entryPath: string): boolean {
  if (id === entryPath) return false;
  if (id.startsWith(".") || id.startsWith("\0")) return false;
  if (isAbsolute(id)) return false;
  return true;
}

export async function importReloadableModule(input: {
  readonly appRoot: string;
  readonly cacheBust: string;
  readonly entryPath: string;
}): Promise<Record<string, unknown>> {
  const cacheDir = join(input.appRoot, ".eve", "dev-cache");
  await mkdir(cacheDir, { recursive: true });
  const key = sha256Hex(`${input.entryPath}:${input.cacheBust}`).slice(0, 16);
  const outFile = join(cacheDir, `${key}.mjs`);
  const bundle = await rolldown({
    external: (id) => isExternalSpecifier(id, input.entryPath),
    input: input.entryPath,
    platform: "node",
  });
  try {
    await bundle.write({
      file: outFile,
      format: "esm",
    });
  } finally {
    await bundle.close();
  }
  try {
    return (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
  } finally {
    await rm(outFile, { force: true }).catch(() => undefined);
    await rm(dirname(outFile), { recursive: false }).catch(() => undefined);
  }
}

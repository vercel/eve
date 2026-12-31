import { readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join, relative } from "node:path";

import { copyJustBashSandboxTemplates } from "#internal/just-bash-template-staging.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { isErrnoCode } from "#shared/guards.js";

const SERVICE_NAMESPACES = [`${EVE_ROUTE_PREFIX.slice(1)}/`, ".well-known/workflow/"];

export function isForwardedVercelServiceRoute(urlPath: string): boolean {
  const stripped = urlPath.replace(/^\/+/, "");
  return SERVICE_NAMESPACES.some((namespace) => stripped.startsWith(namespace));
}

export async function stageVercelSandboxTemplates(input: {
  readonly appRoot: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly outputDir: string;
}): Promise<void> {
  const functions = (await listFunctions(join(input.outputDir, "functions"))).filter(
    (entry) => entry.isDirectory,
  );
  await copyJustBashSandboxTemplates({
    compiledArtifactsSource: input.compiledArtifactsSource,
    sourceAppRoot: input.appRoot,
    targetAppRoots: functions.map((entry) => entry.path),
  });
}

async function listFunctions(
  functionsDir: string,
): Promise<
  { readonly isDirectory: boolean; readonly path: string; readonly functionPath: string }[]
> {
  const found: { isDirectory: boolean; path: string; functionPath: string }[] = [];
  const walk = async (directory: string) => {
    let entries: Dirent<string>[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.name.endsWith(".func")) {
        found.push({
          isDirectory: entry.isDirectory() && !entry.isSymbolicLink(),
          path,
          functionPath: toPosix(relative(functionsDir, path)).slice(0, -5),
        });
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(path);
      }
    }
  };
  await walk(functionsDir);
  return found;
}

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

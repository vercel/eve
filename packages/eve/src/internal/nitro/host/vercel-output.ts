import {
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join, relative } from "node:path";

import { resolveLocalProviderTemplateRootPath } from "#execution/sandbox/bindings/local-provider-utils.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import type { HostRouteTable } from "#internal/nitro/host/host-routes.js";
import { VERCEL_SCHEDULES_FUNCTION_ROUTE } from "#internal/nitro/host/vercel-build-output-config.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadSandboxPreparedArtifactsManifest } from "#runtime/sandbox/prepared-artifacts.js";
import { isErrnoCode, isObject } from "#shared/guards.js";

const JUST_BASH_PROVIDER_NAME = "just-bash";
const SAFE_TEMPLATE_KEY_RE = /^[a-zA-Z0-9_-]+$/u;
const SHARED_SERVER_FUNCTION = "eve/__server";

const SERVICE_NAMESPACES = [`${EVE_ROUTE_PREFIX.slice(1)}/`, ".well-known/workflow/"];

export function isForwardedVercelServiceRoute(urlPath: string): boolean {
  const stripped = urlPath.replace(/^\/+/, "");
  return SERVICE_NAMESPACES.some((namespace) => stripped.startsWith(namespace));
}

export async function normalizeVercelServiceOutput(
  outputDir: string,
  routeTable: Pick<HostRouteTable, "routes">,
): Promise<void> {
  const ownFunctions = new Set([
    ...routeTable.routes.flatMap((route) =>
      "vercelFunction" in route ? [route.path.slice(1)] : [],
    ),
    VERCEL_SCHEDULES_FUNCTION_ROUTE.slice(1),
  ]);
  const isShared = (functionPath: string) =>
    SERVICE_NAMESPACES.some((namespace) => functionPath.startsWith(namespace));

  const functionsDir = join(outputDir, "functions");
  const sharedFunctionDir = join(functionsDir, `${SHARED_SERVER_FUNCTION}.func`);
  await copyDirectory(await realpath(join(functionsDir, "__server.func")), sharedFunctionDir);
  for (const { path, functionPath } of await listFunctions(functionsDir)) {
    if (functionPath === SHARED_SERVER_FUNCTION || ownFunctions.has(functionPath)) continue;
    await rm(path, { force: true, recursive: true });
    if (isShared(functionPath)) {
      await symlink(toPosix(relative(dirname(path), sharedFunctionDir)), path, "dir");
    }
  }

  const configPath = join(outputDir, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as { routes: VercelRoute[] };
  config.routes = config.routes.flatMap((route): VercelRoute[] => {
    if (route.dest === undefined) return [route];
    const functionPath = route.dest.slice(1);
    if (ownFunctions.has(functionPath)) return [route];
    return isShared(functionPath) ? [{ ...route, dest: `/${SHARED_SERVER_FUNCTION}` }] : [];
  });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

export async function stageVercelSandboxTemplates(input: {
  readonly appRoot: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly outputDir: string;
}): Promise<void> {
  const manifest = await loadSandboxPreparedArtifactsManifest(input.compiledArtifactsSource);
  const templateKeys = new Set<string>();
  for (const entry of manifest?.entries ?? []) {
    if (entry.providerName !== JUST_BASH_PROVIDER_NAME) continue;
    const templateKey =
      isObject(entry.artifact) && typeof entry.artifact.templateKey === "string"
        ? entry.artifact.templateKey
        : undefined;
    if (templateKey === undefined || !SAFE_TEMPLATE_KEY_RE.test(templateKey)) {
      throw new Error(
        `Invalid prepared just-bash sandbox template key for agent node "${entry.nodeId}".`,
      );
    }
    templateKeys.add(templateKey);
  }
  if (templateKeys.size === 0) return;

  const functions = (await listFunctions(join(input.outputDir, "functions"))).filter(
    (entry) => entry.isDirectory,
  );
  if (functions.length === 0) return;

  const sourceCacheDir = resolveSandboxCacheDirectory(input.appRoot);
  for (const { path: functionDir } of functions) {
    const targetCacheDir = resolveSandboxCacheDirectory(functionDir);
    for (const templateKey of templateKeys) {
      const source = resolveLocalProviderTemplateRootPath(
        sourceCacheDir,
        JUST_BASH_PROVIDER_NAME,
        templateKey,
      );
      const destination = resolveLocalProviderTemplateRootPath(
        targetCacheDir,
        JUST_BASH_PROVIDER_NAME,
        templateKey,
      );
      await mkdir(dirname(destination), { recursive: true });
      await cp(source, destination, { recursive: true, verbatimSymlinks: true });
    }
  }
}

interface VercelRoute {
  readonly dest?: string;
  readonly [key: string]: unknown;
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

async function copyDirectory(source: string, destination: string): Promise<void> {
  const staging = `${destination}.eve-staging`;
  await mkdir(dirname(destination), { recursive: true });
  await rm(staging, { force: true, recursive: true });
  await cp(source, staging, { dereference: true, recursive: true });
  await rm(destination, { force: true, recursive: true });
  await rename(staging, destination);
}

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

export interface ImportReloadableModuleOptions {
  readonly appRoot: string;
  readonly entryPath: string;
  readonly cacheBust?: string;
}

const WORKFLOW_SHIM_ID = "\0eve-workflow-shim";
const WORKFLOW_SHIM_SOURCE = `function requireShim(name) {
  const shim = globalThis[Symbol.for("eve.in-process-workflow-shim")];
  if (!shim) throw new Error(\`"\${name}()" requires an active in-process workflow run.\`);
  return shim;
}
export const sleep = (...a) => requireShim("sleep").sleep(...a);
export const createHook = (...a) => requireShim("createHook").createHook(...a);
export const createWebhook = (...a) => requireShim("createWebhook").createWebhook(...a);
export const getWorkflowMetadata = (...a) => requireShim("getWorkflowMetadata").getWorkflowMetadata(...a);
export const getStepMetadata = () => ({ attempt: 1, stepId: "in-process-step", stepStartedAt: new Date() });
export const getWritable = () => { throw new Error("getWritable is not supported in in-process dev mode."); };
export class FatalError extends Error { constructor(m) { super(m); this.name = "FatalError"; this.fatal = true; } }
export class RetryableError extends Error { constructor(m, o) { super(m); this.name = "RetryableError"; this.retryAfter = o?.retryAfter; } }
`;

const WORKFLOW_API_SHIM_ID = "\0eve-workflow-api-shim";
const WORKFLOW_API_SHIM_SOURCE = `function requireShim(name) {
  const shim = globalThis[Symbol.for("eve.in-process-workflow-shim")];
  if (!shim) throw new Error(\`"\${name}()" requires an active in-process workflow run.\`);
  return shim;
}
export const start = (...a) => requireShim("start").start(...a);
export const resumeHook = (...a) => requireShim("resumeHook").resumeHook(...a);
export const resumeWebhook = (...a) => requireShim("resumeWebhook").resumeWebhook(...a);
`;

function isExternalSpecifier(id: string, entryPath: string, isResolved: boolean): boolean {
  if (id === entryPath) return false;
  if (id.startsWith("node:") || id === "eve" || id.startsWith("eve/")) return true;
  if (!isResolved) return false;
  if (/\.[cm]?tsx?$/.test(id)) return false;
  return id.includes("/node_modules/") || id.includes("\\node_modules\\");
}

export async function importReloadableModule(
  options: ImportReloadableModuleOptions,
): Promise<Record<string, unknown>> {
  const entryPath = resolve(options.entryPath);
  const cacheDir = join(resolve(options.appRoot), ".eve", "dev-cache");
  await mkdir(cacheDir, { recursive: true });
  const digest = createHash("sha256").update(entryPath).digest("hex").slice(0, 16);
  const outFile = join(cacheDir, `${digest}.mjs`);

  const bundle = await rolldown({
    external: (id, _importer, isResolved) => isExternalSpecifier(id, entryPath, isResolved),
    input: entryPath,
    logLevel: "silent",
    platform: "node",
    plugins: [
      {
        name: "eve-dev-workflow-shim",
        resolveId(source: string) {
          if (source === "workflow") return WORKFLOW_SHIM_ID;
          if (source === "workflow/api") return WORKFLOW_API_SHIM_ID;
          return null;
        },
        load(id: string) {
          if (id === WORKFLOW_SHIM_ID) return WORKFLOW_SHIM_SOURCE;
          if (id === WORKFLOW_API_SHIM_ID) return WORKFLOW_API_SHIM_SOURCE;
          return null;
        },
      },
      {
        name: "eve-dev-raw-asset",
        resolveId(source: string, importer: string | undefined) {
          if (importer === undefined || !source.endsWith("?raw")) return null;
          return `${resolve(dirname(importer), source.slice(0, -4))}?raw`;
        },
        async load(id: string) {
          if (!id.endsWith("?raw")) return null;
          const text = await readFile(id.slice(0, -4), "utf8");
          return { code: `export default ${JSON.stringify(text)};`, moduleType: "js" as const };
        },
      },
    ],
  });
  try {
    await bundle.write({ codeSplitting: false, file: outFile, format: "esm" });
  } finally {
    await bundle.close();
  }

  const baseUrl = pathToFileURL(outFile).href;
  const specifier =
    options.cacheBust === undefined
      ? baseUrl
      : `${baseUrl}?v=${encodeURIComponent(options.cacheBust)}`;
  return (await import(specifier)) as Record<string, unknown>;
}

export async function clearReloadableModuleCache(appRoot: string): Promise<void> {
  await rm(join(resolve(appRoot), ".eve", "dev-cache"), { force: true, recursive: true });
}

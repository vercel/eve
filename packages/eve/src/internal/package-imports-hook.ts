import { existsSync, readFileSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveEveDistImport } from "./package-imports.js";

const INSTALLED = Symbol.for("eve.packageImportsHook");
const OTEL_API_SPECIFIER = "@opentelemetry/api";
const DEV_WORKER_APP_ROOT_ENV = "EVE_DEV_WORKER_APP_ROOT";

function resolveAppOpentelemetryApiUrl(appRoot: string): string | undefined {
  for (let directory = appRoot; ; directory = dirname(directory)) {
    const pkgRoot = join(directory, "node_modules", "@opentelemetry", "api");
    const manifestPath = join(pkgRoot, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          readonly exports?: {
            readonly "."?: { readonly default?: unknown; readonly import?: unknown };
          };
          readonly main?: unknown;
          readonly module?: unknown;
          readonly name?: unknown;
          readonly version?: unknown;
        };
        if (manifest.name !== OTEL_API_SPECIFIER || typeof manifest.version !== "string") {
          return undefined;
        }
        const match = /^1\.(\d+)\.\d+(?:[-+].*)?$/u.exec(manifest.version);
        if (match === null || Number(match[1]) < 3) return undefined;
        const candidates = [
          manifest.exports?.["."]?.import,
          manifest.exports?.["."]?.default,
          manifest.module,
          manifest.main,
          "index.js",
        ];
        for (const candidate of candidates) {
          if (typeof candidate !== "string") continue;
          const entry = join(pkgRoot, candidate);
          if (existsSync(entry)) return pathToFileURL(entry).href;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
  }
}

const state = globalThis as { [INSTALLED]?: true };
if (
  !import.meta.url.endsWith(".ts") &&
  typeof nodeModule.registerHooks === "function" &&
  state[INSTALLED] !== true
) {
  state[INSTALLED] = true;
  const distRoot = new URL("../../", import.meta.url).href;
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === OTEL_API_SPECIFIER && context.parentURL?.startsWith(distRoot) === true) {
        const appRoot = process.env[DEV_WORKER_APP_ROOT_ENV];
        if (typeof appRoot === "string" && appRoot.length > 0) {
          const appOtelUrl = resolveAppOpentelemetryApiUrl(appRoot);
          if (appOtelUrl !== undefined) {
            return { shortCircuit: true, url: appOtelUrl };
          }
        }
      }
      const url = resolveEveDistImport(specifier, context.parentURL, context.conditions);
      if (
        url === undefined ||
        statSync(fileURLToPath(url), { throwIfNoEntry: false })?.isFile() !== true
      ) {
        return nextResolve(specifier, context);
      }
      return url.endsWith(".js")
        ? { format: "module", shortCircuit: true, url }
        : { shortCircuit: true, url };
    },
  });
}

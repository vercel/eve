import { statSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveEveDistImport, resolveInstalledOpentelemetryApiEntry } from "./package-imports.js";

const INSTALLED = Symbol.for("eve.packageImportsHook");
const OTEL_API_SPECIFIER = "@opentelemetry/api";
const DEV_WORKER_APP_ROOT_ENV = "EVE_DEV_WORKER_APP_ROOT";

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
          const entry = resolveInstalledOpentelemetryApiEntry(appRoot, "import");
          if (entry !== undefined) {
            return { shortCircuit: true, url: pathToFileURL(entry).href };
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

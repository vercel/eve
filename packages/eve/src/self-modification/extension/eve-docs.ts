import { statSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { getLocalDevCapability } from "eve/local-dev";

const DEFAULT_LOCAL_EVE_DOCS_PATH = "node_modules/eve/docs";

export function resolveLocalEveDocsPath(): string {
  const appRoot = getLocalDevCapability()?.appRoot;
  if (appRoot === undefined) return DEFAULT_LOCAL_EVE_DOCS_PATH;
  const resolvedAppRoot = resolve(appRoot);
  try {
    const packageJsonPath = findPackageJSON(
      "eve",
      pathToFileURL(resolve(resolvedAppRoot, "package.json")),
    );
    if (packageJsonPath !== undefined) {
      const docsPath = resolve(dirname(packageJsonPath), "docs");
      if (statSync(docsPath).isDirectory()) {
        return (
          relative(resolvedAppRoot, docsPath).split(sep).join("/") || DEFAULT_LOCAL_EVE_DOCS_PATH
        );
      }
    }
  } catch {}
  return DEFAULT_LOCAL_EVE_DOCS_PATH;
}

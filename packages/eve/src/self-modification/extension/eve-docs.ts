import { existsSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { getLocalDevCapability } from "eve/local-dev";

const DEFAULT_LOCAL_EVE_DOCS_PATH = "node_modules/eve/docs";

export function resolveLocalEveDocsPath(appRoot = getLocalDevCapability()?.appRoot): string {
  if (appRoot === undefined || appRoot === "") {
    return DEFAULT_LOCAL_EVE_DOCS_PATH;
  }
  const resolvedAppRoot = resolve(appRoot);
  let packageJsonPath: string | undefined;
  try {
    packageJsonPath = findPackageJSON(
      "eve",
      pathToFileURL(resolve(resolvedAppRoot, "package.json")),
    );
  } catch {
    return DEFAULT_LOCAL_EVE_DOCS_PATH;
  }
  if (packageJsonPath === undefined) {
    return DEFAULT_LOCAL_EVE_DOCS_PATH;
  }
  const docsPath = resolve(dirname(packageJsonPath), "docs");
  if (!existsSync(docsPath)) {
    return DEFAULT_LOCAL_EVE_DOCS_PATH;
  }
  const relativeDocsPath = relative(resolvedAppRoot, docsPath).split(sep).join("/");
  return relativeDocsPath.length === 0 ? DEFAULT_LOCAL_EVE_DOCS_PATH : relativeDocsPath;
}

const distSourceUrl = new URL("../", import.meta.url).href;
const DIST_IMPORT_OVERRIDES = new Map<string, string>([
  ["#hosts/runtime/load-agent-modules.js", "hosts/runtime/load-agent-modules.dist.js"],
  ["#hosts/workflow/default-world-modules.js", "hosts/workflow/default-world-modules.dist.js"],
  [
    "#framework/adapters/next/with-eve-loader.js",
    "framework/adapters/next/with-eve-loader.dist.js",
  ],
]);

export function resolveEveDistImport(
  specifier: string,
  parentUrl: string | undefined,
  conditions: readonly string[] | undefined,
  distSourceRoot: string = distSourceUrl,
): string | undefined {
  const distRoot = distSourceRoot.endsWith("/src/")
    ? `${distSourceRoot.slice(0, -4)}`
    : distSourceRoot;
  if (parentUrl?.startsWith(distRoot) !== true) return undefined;
  if (parentUrl.slice(distRoot.length).split("/").includes("node_modules")) return undefined;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    if (!specifier.endsWith(".js") || /[\\%?#]/u.test(specifier)) return undefined;
    const url = new URL(specifier, parentUrl).href;
    return url.startsWith(distRoot) ? url : undefined;
  }
  if (specifier[0] !== "#" || conditions?.includes("eve-source") === true) return undefined;
  if (!parentUrl.startsWith(distSourceRoot)) return undefined;
  if (/[\\%*]|\/\/|(?:^|\/)(?:\.{1,2}|node_modules)(?:\/|$)/u.test(specifier.slice(1))) {
    return undefined;
  }
  const override = DIST_IMPORT_OVERRIDES.get(specifier);
  if (override !== undefined) {
    return new URL(override, distSourceRoot).href;
  }
  if (specifier.endsWith(".js") && specifier[1] !== "/") {
    return new URL(specifier.slice(1), distSourceRoot).href;
  }
  return undefined;
}

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const distSourceUrl = new URL("../", import.meta.url).href;
const OTEL_API_SPECIFIER = "@opentelemetry/api";
const DIST_IMPORT_OVERRIDES = new Map<string, string>([
  ["#hosts/runtime/load-agent-modules.js", "hosts/runtime/load-agent-modules.dist.js"],
  ["#hosts/workflow/default-world-modules.js", "hosts/workflow/default-world-modules.dist.js"],
  [
    "#framework/adapters/next/with-eve-loader.js",
    "framework/adapters/next/with-eve-loader.dist.js",
  ],
]);

export interface OpentelemetryApiManifest {
  readonly exports?: {
    readonly "."?: {
      readonly default?: unknown;
      readonly import?: unknown;
      readonly module?: unknown;
    };
  };
  readonly main?: unknown;
  readonly module?: unknown;
  readonly name?: unknown;
  readonly version?: unknown;
}

export function selectOpentelemetryApiEntryCandidates(
  manifest: OpentelemetryApiManifest,
  prefer: "import" | "module",
): readonly string[] {
  if (manifest.name !== OTEL_API_SPECIFIER || typeof manifest.version !== "string") {
    return [];
  }
  const match = /^1\.(\d+)\.\d+(?:[-+].*)?$/u.exec(manifest.version);
  if (match === null || Number(match[1]) < 3) return [];
  const raw =
    prefer === "import"
      ? [
          manifest.exports?.["."]?.import,
          manifest.exports?.["."]?.default,
          manifest.main,
          "index.js",
        ]
      : [
          manifest.exports?.["."]?.module,
          manifest.module,
          manifest.exports?.["."]?.default,
          manifest.main,
          "index.js",
        ];
  return raw.filter((candidate): candidate is string => typeof candidate === "string");
}

export function resolveInstalledOpentelemetryApiEntry(
  startDirectory: string,
  prefer: "import" | "module",
): string | undefined {
  for (let directory = startDirectory; ; directory = dirname(directory)) {
    const pkgRoot = join(directory, "node_modules", "@opentelemetry", "api");
    const manifestPath = join(pkgRoot, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as OpentelemetryApiManifest;
        for (const candidate of selectOpentelemetryApiEntryCandidates(manifest, prefer)) {
          const entry = join(pkgRoot, candidate);
          if (existsSync(entry)) return entry;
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

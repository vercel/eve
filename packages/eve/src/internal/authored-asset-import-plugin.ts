import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";

import type { Plugin } from "rolldown";

import {
  findAuthoredPackageRoot,
  isAuthoredSourcePath,
} from "#internal/authored-package-boundary.js";
import { type FilterExpression, resolveIdFilter } from "#internal/bundler/filters.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const AUTHORED_ASSET_CODE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
] as const;

const RESOLVE_FILTER = /^(?:\.|\/|[A-Za-z]:[\\/])/;

type AssetImportType = "text" | "bytes";

type ImportAttributes = Readonly<Record<string, string>>;

export function createAuthoredAssetImportPlugin(input: {
  readonly packageRoot: string;
  readonly authoredSourceOnly?: boolean;
  readonly handlesInstalledModule?: (path: string) => boolean;
  readonly importerFilter?: FilterExpression;
}): Plugin {
  const packageRoot = toCanonicalPath(input.packageRoot);
  const loadFilter = [
    /\?raw$/,
    /[?&]attributes=/,
    new RegExp(
      String.raw`\.(?!(?:${AUTHORED_ASSET_CODE_EXTENSIONS.map((extension) => extension.slice(1)).join("|")}|node)(?:[?#]|$))[^./?#]*(?:[?#].*)?$`,
    ),
  ];
  const handles = (path: string): boolean =>
    input.authoredSourceOnly !== true ||
    isAuthoredSourcePath(path) ||
    input.handlesInstalledModule?.(path) === true;
  const resolvedAssetIds = new Set<string>();
  return {
    name: "eve-authored-asset-import",
    options(options) {
      return { ...options, experimental: { ...options.experimental, importAttributes: true } };
    },
    resolveId: {
      filter: resolveIdFilter(RESOLVE_FILTER, input.importerFilter),
      handler(source, importerId, { attributes, importerRawId }) {
        const importer = importerRawId ?? importerId;
        if (
          !isPotentialAuthoredAssetImport(source, attributes) ||
          importer === undefined ||
          importer.startsWith("\0") ||
          !handles(importer)
        ) {
          return undefined;
        }

        const { path, suffix } = splitImportSuffix(source);
        const resolvedPath = isAbsolute(path) ? path : resolve(dirname(importer), path);
        if (!isFile(resolvedPath)) {
          return undefined;
        }
        const canonicalPath = toCanonicalPath(resolvedPath);
        const importerPackageRoot =
          findAuthoredPackageRoot(dirname(toCanonicalPath(importer))) ?? packageRoot;
        if (
          !isPathInsideOrEqual(canonicalPath, packageRoot) &&
          !isPathInsideOrEqual(canonicalPath, importerPackageRoot)
        ) {
          throw new Error(
            `Authored asset import "${source}" from "${importer}" resolves outside package root "${importerPackageRoot}".`,
          );
        }

        const id = `${canonicalPath}${suffix}`;
        resolvedAssetIds.add(id);
        return id;
      },
    },
    load: {
      filter: { id: loadFilter },
      async handler(_id, { attributes, rawId }) {
        const { path, suffix } = splitImportSuffix(rawId);
        const type = assetImportType(attributes);

        if (
          type === "bytes" ||
          !isPotentialAuthoredAssetImport(rawId, attributes) ||
          !(resolvedAssetIds.has(rawId) || handles(path))
        ) {
          return undefined;
        }

        if (type === "text" || suffix === "?raw") {
          const source = await readAssetText(path);

          if (source === undefined) {
            return undefined;
          }

          return {
            code: `export default ${JSON.stringify(source)};`,
            moduleType: "js" as const,
          };
        }

        const dataUrl = await readAssetDataUrl(path);

        if (dataUrl === undefined) {
          return undefined;
        }

        return {
          code: `export default ${JSON.stringify(dataUrl)};`,
          moduleType: "js" as const,
        };
      },
    },
  };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function toCanonicalPath(path: string): string {
  const absolutePath = resolve(path);
  try {
    return realpathSync.native(absolutePath);
  } catch {
    return absolutePath;
  }
}

async function readAssetText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isPathNotFoundError(error)) {
      return undefined;
    }

    throw error;
  }
}

function assetImportType(attributes: ImportAttributes): AssetImportType | undefined {
  return attributes.type === "text" || attributes.type === "bytes" ? attributes.type : undefined;
}

function isPotentialAuthoredAssetImport(source: string, attributes: ImportAttributes): boolean {
  if (
    source.startsWith("\0") ||
    source.startsWith("node:") ||
    source.startsWith("data:") ||
    source.startsWith("file:")
  ) {
    return false;
  }

  const { path, suffix } = splitImportSuffix(source);

  if (!path.startsWith(".") && !path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
    return false;
  }

  if (suffix === "?raw" || assetImportType(attributes) !== undefined) {
    return true;
  }

  const extension = extname(path);

  return (
    extension.length > 0 &&
    extension !== ".node" &&
    !(AUTHORED_ASSET_CODE_EXTENSIONS as readonly string[]).includes(extension)
  );
}

function splitImportSuffix(specifier: string): { path: string; suffix: string } {
  const queryIndex = specifier.indexOf("?");
  const hashIndex = specifier.indexOf("#");
  const suffixIndex =
    queryIndex === -1 ? hashIndex : hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex);

  if (suffixIndex === -1) {
    return {
      path: specifier,
      suffix: "",
    };
  }

  return {
    path: specifier.slice(0, suffixIndex),
    suffix: specifier.slice(suffixIndex),
  };
}

async function readAssetDataUrl(path: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(path);
    return `data:${getAssetMimeType(path)};base64,${bytes.toString("base64")}`;
  } catch (error) {
    if (isPathNotFoundError(error)) {
      return undefined;
    }

    throw error;
  }
}

function isPathNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function getAssetMimeType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".css":
      return "text/css";
    case ".csv":
      return "text/csv";
    case ".gif":
      return "image/gif";
    case ".html":
      return "text/html";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".svg":
      return "image/svg+xml";
    case ".txt":
      return "text/plain";
    case ".wasm":
      return "application/wasm";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

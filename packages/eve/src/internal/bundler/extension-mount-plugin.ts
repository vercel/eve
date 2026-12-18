import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import type { Plugin, PluginContext } from "rolldown";

import { escapeRegex, prefixRegex } from "#internal/bundler/filters.js";
import { parseWithRolldownModule } from "#internal/bundler/rolldown.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";

const MOUNT_QUERY = "?eve-mount=";
const MOUNT_BIND_PREFIX = "\0eve-mount-bind:";
const MOUNT_BIND_SUFFIX = ".mjs";
const EXTENSION_DECLARATION_BASENAME = /^extension\.[cm]?[jt]sx?$/;

export const EXTENSION_CHUNK_DIRECTORY = "_chunks";

export interface WorkflowExtensionMount {
  readonly mountId: string;
  readonly sourceRoot: string;
}

interface Mount extends WorkflowExtensionMount {
  readonly packageName: string;
  readonly specifier?: string;
  readonly mountSourcePath?: string;
  readonly programmaticImport?: {
    readonly specifier: string;
    readonly entryPath: string;
    readonly config?: unknown;
  };
}

export function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

export function isExtensionModule(path: string, root: string): boolean {
  return within(path, root) || within(path, join(dirname(root), EXTENSION_CHUNK_DIRECTORY));
}

export function parseExtensionMountId(id: string): {
  readonly filePath: string;
  readonly mountId: string | undefined;
} {
  const queryIndex = id.indexOf("?");
  if (queryIndex < 0) return { filePath: id, mountId: undefined };
  const hashIndex = id.indexOf("#", queryIndex);
  const queryString =
    hashIndex < 0 ? id.slice(queryIndex + 1) : id.slice(queryIndex + 1, hashIndex);
  const mountParamPrefix = MOUNT_QUERY.slice(1);
  for (const part of queryString.split("&")) {
    if (part.startsWith(mountParamPrefix)) {
      return {
        filePath: id.slice(0, queryIndex),
        mountId: decodeURIComponent(part.slice(mountParamPrefix.length)),
      };
    }
  }
  return { filePath: id, mountId: undefined };
}

export function tagExtensionMountId(filePath: string, mountId: string): string {
  return `${filePath}${MOUNT_QUERY}${encodeURIComponent(mountId)}`;
}

export function resolveExtensionMountForId(
  id: string,
  mounts: readonly WorkflowExtensionMount[] | undefined,
  fixedMount?: WorkflowExtensionMount,
): WorkflowExtensionMount | undefined {
  const { filePath, mountId } = parseExtensionMountId(id);
  const mount =
    mountId !== undefined ? mounts?.find((candidate) => candidate.mountId === mountId) : fixedMount;
  return mount !== undefined &&
    isExtensionModule(canonicalizePath(filePath), canonicalizePath(mount.sourceRoot))
    ? mount
    : undefined;
}

export function extensionModuleType(path: string): "json" | "tsx" | "jsx" | "ts" | "js" {
  const extension = path.slice(path.lastIndexOf(".") + 1);
  if (extension === "json") return "json";
  if (extension === "tsx") return "tsx";
  if (extension === "jsx") return "jsx";
  if (extension === "ts" || extension === "mts" || extension === "cts") return "ts";
  return "js";
}

function isExtensionDeclarationFile(canonicalFilePath: string, canonicalRoot: string): boolean {
  return (
    dirname(canonicalFilePath) === canonicalRoot &&
    EXTENSION_DECLARATION_BASENAME.test(basename(canonicalFilePath))
  );
}

type ParsedRolldownModule = Awaited<ReturnType<typeof parseWithRolldownModule>>;

function lookupStaticImport(
  parsed: ParsedRolldownModule,
  localName: string,
  propertyName?: string,
): { readonly source: string; readonly importedName: string } | undefined {
  for (const statement of parsed.module.staticImports) {
    for (const entry of statement.entries) {
      if (entry.isType || entry.localName.value !== localName) continue;
      if (propertyName !== undefined) {
        if (entry.importName.kind === "NamespaceObject") {
          return { source: statement.moduleRequest.value, importedName: propertyName };
        }
        continue;
      }
      if (entry.importName.kind === "Default") {
        return { source: statement.moduleRequest.value, importedName: "default" };
      }
      if (entry.importName.kind === "Name" && entry.importName.name !== null) {
        return { source: statement.moduleRequest.value, importedName: entry.importName.name };
      }
    }
  }
  return undefined;
}

function findReexportedBindingOrigin(
  parsed: ParsedRolldownModule,
  exportName: string,
): { readonly source: string; readonly importedName: string } | undefined {
  for (const statement of parsed.module.staticExports) {
    for (const entry of statement.entries) {
      if (entry.isType) continue;
      const matches =
        entry.exportName.kind === "Default"
          ? exportName === "default"
          : entry.exportName.kind === "Name" && entry.exportName.name === exportName;
      if (!matches) continue;
      if (entry.moduleRequest !== null) {
        if (entry.importName.kind === "Name" && entry.importName.name !== null) {
          return { source: entry.moduleRequest.value, importedName: entry.importName.name };
        }
        return undefined;
      }
      if (entry.exportName.kind !== "Default") return undefined;
      if (entry.localName.name !== null) {
        return lookupStaticImport(parsed, entry.localName.name);
      }
      if (parsed.module.staticImports.length === 0) return undefined;
      const declaration = parsed.program.body.find(
        (node) => node.type === "ExportDefaultDeclaration",
      )?.declaration;
      if (declaration === undefined) return undefined;
      let expression = declaration;
      while (
        expression.type === "ParenthesizedExpression" ||
        expression.type === "TSAsExpression" ||
        expression.type === "TSSatisfiesExpression" ||
        expression.type === "TSNonNullExpression" ||
        expression.type === "TSTypeAssertion"
      ) {
        expression = expression.expression;
      }
      if (expression.type === "Identifier") {
        return lookupStaticImport(parsed, expression.name);
      }
      if (
        expression.type === "MemberExpression" &&
        !expression.computed &&
        expression.object.type === "Identifier" &&
        expression.property.type === "Identifier"
      ) {
        return lookupStaticImport(parsed, expression.object.name, expression.property.name);
      }
      return undefined;
    }
  }
  return undefined;
}

export interface ExtensionSpecifierMount {
  readonly packageName?: string;
  readonly programmaticImport?: {
    readonly specifier: string;
  };
  readonly specifier?: string;
}

function isRelativeOrPathSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:");
}

export function collectExtensionBundleSpecifiers(
  mounts: readonly ExtensionSpecifierMount[],
): Set<string> {
  const specifiers = new Set<string>();
  for (const mount of mounts) {
    if (
      mount.specifier !== undefined &&
      mount.specifier.length > 0 &&
      !isRelativeOrPathSpecifier(mount.specifier)
    ) {
      specifiers.add(mount.specifier);
    } else if (
      mount.packageName !== undefined &&
      mount.packageName.length > 0 &&
      mount.packageName !== EVE_PACKAGE_NAME
    ) {
      specifiers.add(mount.packageName);
    }
    const programmatic = mount.programmaticImport?.specifier;
    if (
      programmatic !== undefined &&
      programmatic.length > 0 &&
      !isRelativeOrPathSpecifier(programmatic)
    ) {
      specifiers.add(programmatic);
    }
  }
  return specifiers;
}

export function matchesExtensionSpecifier(
  specifiers: ReadonlySet<string> | undefined,
  source: string,
): boolean {
  if (specifiers === undefined || specifiers.size === 0) return false;
  if (specifiers.has(source)) return true;
  for (const specifier of specifiers) {
    if (source.startsWith(`${specifier}/`)) return true;
  }
  return false;
}

export function createExtensionMountPlugin(
  mounts: readonly Mount[],
  overridePaths: ReadonlyMap<string, string> = new Map(),
  options: { readonly bindHandles?: boolean } = {},
): Plugin | null {
  if (mounts.length === 0) return null;
  const bindHandles = options.bindHandles === true;
  const canonicalPaths = new Map<string, string>();
  const canonical = (path: string): string => {
    let canonicalPath = canonicalPaths.get(path);
    if (canonicalPath === undefined) {
      canonicalPath = canonicalizePath(path);
      canonicalPaths.set(path, canonicalPath);
    }
    return canonicalPath;
  };
  const roots = mounts.map((mount) => ({
    ...mount,
    bundleSpecifiers: collectExtensionBundleSpecifiers([mount]),
    root: canonical(mount.sourceRoot),
  }));
  const declarationPaths = new Map<string, (typeof roots)[number][]>();
  for (const mount of roots) {
    if (mount.mountSourcePath === undefined || mount.programmaticImport !== undefined) continue;
    const path = canonical(resolve(mount.mountSourcePath));
    declarationPaths.set(path, [...(declarationPaths.get(path) ?? []), mount]);
  }
  const byId = new Map(roots.map((mount) => [mount.mountId, mount]));
  const overrideMounts = new Map(
    [...overridePaths].map(([path, id]) => [canonical(path), byId.get(id)]),
  );
  const packageEntryPaths = new Set<string>();
  const handleFilesByRoot = new Map<string, Promise<ReadonlySet<string>>>();
  const resolveHandleFiles = (
    canonicalRoot: string,
    resolveImport: (source: string, importer: string) => ReturnType<PluginContext["resolve"]>,
  ): Promise<ReadonlySet<string>> => {
    let cached = handleFilesByRoot.get(canonicalRoot);
    if (cached !== undefined) return cached;
    cached = (async () => {
      const files = new Set<string>();
      let entries: string[];
      try {
        entries = readdirSync(canonicalRoot);
      } catch {
        return files;
      }
      const declarationNames = entries
        .filter((entry) => EXTENSION_DECLARATION_BASENAME.test(entry))
        .sort();
      for (const name of declarationNames) {
        const visited = new Set<string>();
        let currentPath = canonical(join(canonicalRoot, name));
        let exportName = "default";
        while (!visited.has(`${currentPath}\0${exportName}`)) {
          visited.add(`${currentPath}\0${exportName}`);
          files.add(currentPath);
          let sourceText: string;
          try {
            sourceText = readFileSync(currentPath, "utf8");
          } catch {
            break;
          }
          const parsed = await parseWithRolldownModule(currentPath, sourceText);
          if (parsed.errors.length > 0) break;
          const origin = findReexportedBindingOrigin(parsed, exportName);
          if (origin === undefined) break;
          const resolved = await resolveImport(origin.source, currentPath);
          if (resolved === null || Boolean(resolved.external) || resolved.id.startsWith("\0")) {
            break;
          }
          const nextPath = canonical(resolved.id);
          if (!isExtensionModule(nextPath, canonicalRoot)) break;
          currentPath = nextPath;
          exportName = origin.importedName;
        }
      }
      return files;
    })();
    handleFilesByRoot.set(canonicalRoot, cached);
    return cached;
  };
  const loadFilter = bindHandles
    ? [new RegExp(escapeRegex(MOUNT_QUERY)), prefixRegex(MOUNT_BIND_PREFIX)]
    : new RegExp(escapeRegex(MOUNT_QUERY));
  return {
    name: "eve-extension-mount",
    async resolveId(source, importer, resolveOptions) {
      if (source === "eve/context" || source.startsWith("\0")) return undefined;
      const fromMountBind = importer?.startsWith(MOUNT_BIND_PREFIX) === true;
      const { filePath: cleanSource, mountId: tagged } = parseExtensionMountId(source);
      const parsedImporter = importer === undefined ? undefined : parseExtensionMountId(importer);
      const inherited = parsedImporter?.mountId;
      const cleanImporter = parsedImporter?.filePath;
      const importerPath =
        cleanImporter === undefined || cleanImporter.startsWith("\0")
          ? undefined
          : canonical(cleanImporter);
      const declarations =
        importerPath === undefined ? [] : (declarationPaths.get(importerPath) ?? []);
      const declarationMount =
        declarations.length === 1
          ? declarations[0]
          : declarations.find(
              (candidate) =>
                inherited !== undefined && candidate.mountId.startsWith(`${inherited}/`),
            );
      const declaredSource =
        declarationMount !== undefined &&
        (cleanSource === declarationMount.specifier ||
          cleanSource === declarationMount.programmaticImport?.specifier)
          ? declarationMount
          : undefined;
      const overrideMount =
        importerPath === undefined ? undefined : overrideMounts.get(importerPath);
      const mountId =
        tagged ??
        declaredSource?.mountId ??
        inherited ??
        declarationMount?.mountId ??
        overrideMount?.mountId;
      const mount = mountId === undefined ? undefined : byId.get(mountId);
      if (mountId !== undefined && mount === undefined)
        throw new Error(`Unknown extension mount "${mountId}".`);

      const override =
        mount !== undefined &&
        importerPath !== undefined &&
        !isExtensionModule(importerPath, mount.root) &&
        overrideMounts.get(importerPath) === mount;
      const sourceMount =
        mount !== undefined &&
        (cleanSource === mount.specifier || cleanSource === mount.programmaticImport?.specifier)
          ? mount
          : undefined;
      const resolved = await this.resolve(
        sourceMount?.programmaticImport?.entryPath ?? cleanSource,
        fromMountBind ? undefined : cleanImporter,
        {
          skipSelf: true,
          kind:
            sourceMount !== undefined || fromMountBind ? "import-statement" : resolveOptions.kind,
          attributes: resolveOptions.attributes,
        },
      );
      if (resolved === null || resolved.id.startsWith("\0")) return resolved;
      if (resolved.external) {
        if (sourceMount !== undefined) {
          throw new Error(
            `Extension export "${cleanSource}" for mount "${mountId}" was externalized; it must be bundled to isolate its configuration.`,
          );
        }
        const externalMount = roots.find((root) =>
          matchesExtensionSpecifier(root.bundleSpecifiers, cleanSource),
        );
        if (externalMount !== undefined) {
          throw new Error(
            `Extension export "${cleanSource}" for mount "${externalMount.mountId}" was externalized; it must be bundled to isolate its configuration.`,
          );
        }
        return resolved;
      }
      if (!/\.(?:[cm]?[jt]sx?|json)$/.test(resolved.id)) return resolved;
      const path = canonical(resolved.id);
      const isBindBypassImporter =
        fromMountBind ||
        declarations.length > 0 ||
        (inherited !== undefined &&
          importerPath !== undefined &&
          packageEntryPaths.has(importerPath));
      const isHandleFile = async (filePath: string, canonicalRoot: string): Promise<boolean> => {
        if (isExtensionDeclarationFile(filePath, canonicalRoot)) return true;
        const handleFiles = await resolveHandleFiles(canonicalRoot, (specifier, from) =>
          this.resolve(specifier, from, { skipSelf: true, kind: "import-statement" }),
        );
        return handleFiles.has(filePath);
      };
      const tagTarget = async (
        targetMount: (typeof roots)[number],
        isSourceSpecifier: boolean,
        preserveSideEffects: boolean,
      ) => {
        if (isSourceSpecifier) packageEntryPaths.add(path);
        if (
          bindHandles &&
          !isBindBypassImporter &&
          (isSourceSpecifier || (await isHandleFile(path, targetMount.root))) &&
          !(
            inherited === targetMount.mountId &&
            importerPath !== undefined &&
            (await isHandleFile(importerPath, targetMount.root))
          )
        ) {
          return {
            id: `${MOUNT_BIND_PREFIX}${encodeURIComponent(targetMount.mountId)}:${path}${MOUNT_BIND_SUFFIX}`,
          };
        }
        const taggedId = tagExtensionMountId(path, targetMount.mountId);
        return preserveSideEffects
          ? { id: taggedId, moduleSideEffects: "no-treeshake" as const }
          : { id: taggedId };
      };
      if (
        mount !== undefined &&
        (sourceMount !== undefined ||
          (fromMountBind && packageEntryPaths.has(path)) ||
          (!override && isExtensionModule(path, mount.root)))
      ) {
        return await tagTarget(mount, sourceMount !== undefined, false);
      }
      if (override) return resolved;
      if (mount === undefined && (importer === undefined || importer.startsWith("\0"))) {
        return undefined;
      }
      const isMountDeclaration = declarationPaths.has(path);
      const owners = roots.filter((root) => isExtensionModule(path, root.root));
      if (mount !== undefined) {
        const owner =
          owners
            .filter((candidate) => mount.mountId.startsWith(`${candidate.mountId}/`))
            .sort((left, right) => right.mountId.length - left.mountId.length)[0] ??
          (owners.length === 1 ? owners[0] : undefined);
        if (owner !== undefined)
          return await tagTarget(owner, false, fromMountBind || isMountDeclaration);
        return fromMountBind || isMountDeclaration
          ? { id: path, moduleSideEffects: "no-treeshake" as const }
          : resolved;
      }
      const applicationOwners = owners.filter(
        (owner) => !roots.some((other) => owner.mountId.startsWith(`${other.mountId}/`)),
      );
      const candidates = applicationOwners.length > 0 ? applicationOwners : owners;
      if (candidates.length > 1) {
        throw new Error(
          `Import "${source}" from "${importer}" refers to multiple extension mounts (${candidates.map((owner) => owner.mountId).join(", ")}). Import it from an owned mount or contribution instead.`,
        );
      }
      if (candidates.length === 1) return await tagTarget(candidates[0]!, false, false);
      return isMountDeclaration
        ? { id: path, moduleSideEffects: "no-treeshake" as const }
        : undefined;
    },
    load: {
      filter: { id: loadFilter },
      async handler(id: string) {
        if (bindHandles && id.startsWith(MOUNT_BIND_PREFIX) && id.endsWith(MOUNT_BIND_SUFFIX)) {
          const rest = id.slice(MOUNT_BIND_PREFIX.length, -MOUNT_BIND_SUFFIX.length);
          const separator = rest.indexOf(":");
          if (separator < 0) return undefined;
          const mountId = decodeURIComponent(rest.slice(0, separator));
          const targetFile = rest.slice(separator + 1);
          const mount = byId.get(mountId);
          if (mount === undefined) return undefined;
          const chain = roots
            .filter(
              (candidate) =>
                candidate.mountId === mount.mountId ||
                mount.mountId.startsWith(`${candidate.mountId}/`),
            )
            .sort((left, right) => left.mountId.length - right.mountId.length);
          const lines: string[] = [];
          for (const [index, entry] of chain.entries()) {
            if (entry.programmaticImport !== undefined) {
              lines.push(
                `import * as __eveMount_${index} from ${JSON.stringify(tagExtensionMountId(entry.programmaticImport.specifier, entry.mountId))};`,
                `__eveMount_${index}.default(${JSON.stringify(entry.programmaticImport.config)});`,
              );
            } else if (entry.mountSourcePath !== undefined) {
              lines.push(
                `import ${JSON.stringify(tagExtensionMountId(entry.mountSourcePath, entry.mountId))};`,
              );
            }
          }
          const targetId = tagExtensionMountId(targetFile, mountId);
          const targetInfo = await this.load({ id: targetId });
          const targetSpecifier = JSON.stringify(targetId);
          lines.push(`export * from ${targetSpecifier};`);
          if (targetInfo.exports.includes("default") || targetInfo.inputFormat !== "es") {
            lines.push(`export { default } from ${targetSpecifier};`);
          }
          return {
            code: `${lines.join("\n")}\n`,
            moduleSideEffects: "no-treeshake" as const,
            moduleType: "js" as const,
          };
        }
        const { filePath, mountId } = parseExtensionMountId(id);
        if (mountId === undefined || !/\.(?:[cm]?[jt]sx?|json)$/.test(filePath)) return undefined;
        return { code: readFileSync(filePath, "utf8"), moduleType: extensionModuleType(filePath) };
      },
    },
  };
}

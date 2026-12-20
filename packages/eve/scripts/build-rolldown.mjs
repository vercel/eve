import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildWithRolldown, loadRolldownParseAst } from "./rolldown.mjs";
import { parsePackageName, runPass2VendorBuild, specifierToFacadeId } from "./build-vendor.mjs";
import vendorPolicy from "../vendor.policy.mjs";
import { createAuthoredAssetImportPlugin } from "../src/internal/authored-asset-import-plugin.ts";
import { onVendoredDependencyLog } from "../src/internal/bundler/vendored-dependency-log.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC_ROOT = "src";
const SRC_ABS_DIR = resolve(PACKAGE_ROOT, SRC_ROOT);
const DIST_DIR = resolve(PACKAGE_ROOT, "dist");
const OUTPUT_DIR = "dist/src";
const DIST_SRC_ABS_DIR = resolve(PACKAGE_ROOT, OUTPUT_DIR);
const DIST_VENDOR_ABS_DIR = resolve(PACKAGE_ROOT, "dist", "vendor");
const PACKAGE_JSON = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));

const ROLLDOWN_RUNTIME_HELPER_NAMES = [
  "__commonJS",
  "__commonJSMin",
  "__copyProps",
  "__create",
  "__defProp",
  "__esm",
  "__esmMin",
  "__exportAll",
  "__getOwnPropDesc",
  "__getOwnPropNames",
  "__getProtoOf",
  "__hasOwnProp",
  "__name",
  "__reExport",
  "__require",
  "__toBinary",
  "__toBinaryNode",
  "__toCommonJS",
  "__toESM",
];

const ROLLDOWN_RUNTIME_REFERENCE_PATTERN = new RegExp(
  `\\b(?:${ROLLDOWN_RUNTIME_HELPER_NAMES.join("|")})\\b`,
);

const ROLLDOWN_RUNTIME_IMPORT_PATTERN =
  /^import\s*(?:"|')(?:\.{1,2}\/)+_virtual\/_rolldown\/runtime\.js(?:"|');\n?/m;

function createStripUnusedRolldownRuntimeImportPlugin() {
  return {
    name: "eve-strip-unused-rolldown-runtime-import",
    renderChunk(code) {
      const match = code.match(ROLLDOWN_RUNTIME_IMPORT_PATTERN);

      if (match === null) {
        return null;
      }

      const before = code.slice(0, match.index);
      const after = code.slice(match.index + match[0].length);

      if (ROLLDOWN_RUNTIME_REFERENCE_PATTERN.test(`${before}${after}`)) {
        return null;
      }

      return { code: `${before}${after}`, map: null };
    },
  };
}

function createDynamicToolTransformPlugin() {
  let transformFn;
  return {
    name: "eve:dynamic-tool-transform",
    async transform(code, id) {
      if (!id.includes("/framework-tools/")) return null;
      if (!code.includes("defineDynamic")) return null;
      if (!transformFn) {
        const mod = await import("../src/internal/workflow-bundle/dynamic-tool-transform.ts");
        transformFn = mod.transformDynamicToolExecute;
      }
      const result = await transformFn(id, code);
      return result ? { code: result.code, map: null } : null;
    },
  };
}

function createWorkflowMetadataTransformPlugin() {
  let transformPromise;
  return {
    name: "eve:workflow-metadata-transform",
    async transform(code, id) {
      if (!code.includes("use workflow")) return null;
      transformPromise ??= import("../src/internal/workflow-build/workflow-builders.ts").then(
        (mod) => mod.applyWorkflowTransform,
      );
      const transformFn = await transformPromise;
      const filename = relative(process.cwd(), id).replaceAll("\\", "/");
      const result = await transformFn(filename, code, "metadata", id, process.cwd());
      return result.code === code ? null : { code: result.code, map: null };
    },
  };
}

const EXCLUDED_FILE_PATTERNS = [
  /\.test\.ts$/,
  /\.integration\.test\.ts$/,
  /\.scenario\.test\.ts$/,
  /\.e2e\.test\.ts$/,
  /\.fixtures\.ts$/,
  /\/setup\/build\.ts$/,
];

const EXCLUDED_DIRECTORIES = new Set(["testing"]);

const DIRECT_EXTERNAL_PACKAGES = new Set([...vendorPolicy.dependencies, ...vendorPolicy.peers]);
const VENDORED_PACKAGES = new Set(vendorPolicy.vendored);

function isBareSpecifier(source) {
  return (
    source.length > 0 &&
    !source.startsWith(".") &&
    !source.startsWith("/") &&
    !source.startsWith("#") &&
    !source.startsWith("\0") &&
    !source.includes(":") &&
    !isBuiltin(source)
  );
}

const DIST_HASH_IMPORT_OVERRIDES = new Map([
  ["#hosts/workflow/default-world-modules.js", "hosts/workflow/default-world-modules.dist.js"],
  [
    "#framework/adapters/next/with-eve-loader.js",
    "framework/adapters/next/with-eve-loader.dist.js",
  ],
]);

function resolveInternalHashTarget(source) {
  const override = DIST_HASH_IMPORT_OVERRIDES.get(source);
  if (override !== undefined) return override;
  if (!source.startsWith("#") || !source.endsWith(".js")) return undefined;
  const subpath = source.slice(1, -".js".length);
  for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
    if (existsSync(join(SRC_ABS_DIR, `${subpath}${ext}`))) {
      return `${subpath}.js`;
    }
  }
  return undefined;
}

function isPass1External(source) {
  if (source === "eve" || source.startsWith("eve/")) return true;
  if (source.startsWith("#")) return resolveInternalHashTarget(source) === undefined;
  if (isBuiltin(source)) return true;
  if (isBareSpecifier(source)) {
    const pkg = parsePackageName(source);
    if (DIRECT_EXTERNAL_PACKAGES.has(pkg)) return true;
  }
  return false;
}

function getOrCreateUsage(collectedFacades, specifier) {
  let usage = collectedFacades.get(specifier);
  if (usage === undefined) {
    usage = { hasDefault: false, named: new Set(), sideEffect: false, wildcard: false };
    collectedFacades.set(specifier, usage);
  }
  return usage;
}

function walkDynamicImports(node, onSource) {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkDynamicImports(item, onSource);
    return;
  }
  if (
    node.type === "ImportExpression" &&
    node.source?.type === "Literal" &&
    typeof node.source.value === "string"
  ) {
    onSource(node.source.value);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    walkDynamicImports(value, onSource);
  }
}

function createPass1VendorCollectorPlugin(collectedFacades, facadeIdToSpecifier, parseAst) {
  return {
    name: "eve:pass1-vendor-collector",
    resolveId(source, importer) {
      if (importer === undefined) return null;
      if (source.startsWith("#") && typeof importer === "string") {
        const targetSubpath = resolveInternalHashTarget(source);
        if (targetSubpath !== undefined) {
          const cleanImporter = importer.split(/[?#]/u, 1)[0];
          const relFromSrc = relative(SRC_ABS_DIR, cleanImporter);
          if (!relFromSrc.startsWith("..")) {
            const emittedFilePath = join(
              DIST_SRC_ABS_DIR,
              relFromSrc.replace(/\.(?:[cm]?ts|tsx)$/u, ".js"),
            );
            const targetPath = join(DIST_SRC_ABS_DIR, targetSubpath);
            const relativeTarget = relative(dirname(emittedFilePath), targetPath).replaceAll(
              "\\",
              "/",
            );
            return {
              id: relativeTarget.startsWith(".") ? relativeTarget : `./${relativeTarget}`,
              external: true,
            };
          }
        }
        return null;
      }
      if (!isBareSpecifier(source)) return null;
      if (source === "eve" || source.startsWith("eve/")) return null;
      const pkg = parsePackageName(source);
      if (DIRECT_EXTERNAL_PACKAGES.has(pkg)) return null;
      if (!VENDORED_PACKAGES.has(pkg)) {
        throw new Error(
          `${importer ?? "eve"} imports "${source}" (package "${pkg}"), which is not listed in vendor.policy.mjs (dependencies, peers, or vendored).`,
        );
      }
      if (typeof importer !== "string") {
        throw new Error(`Cannot rewrite bare vendor import "${source}" without an importer path.`);
      }
      const cleanImporter = importer.split(/[?#]/u, 1)[0];
      const relFromSrc = relative(SRC_ABS_DIR, cleanImporter);
      if (relFromSrc.startsWith("..")) {
        throw new Error(
          `Unexpected importer "${importer}" outside src/ importing vendored "${source}".`,
        );
      }
      const emittedFilePath = join(
        DIST_SRC_ABS_DIR,
        relFromSrc.replace(/\.(?:[cm]?ts|tsx)$/u, ".js"),
      );
      const facadeId = specifierToFacadeId(source, vendorPolicy.extraEntries);
      const existingSpec = facadeIdToSpecifier.get(facadeId);
      if (existingSpec !== undefined && existingSpec !== source) {
        throw new Error(
          `Facade ID collision "${facadeId}" between "${existingSpec}" and "${source}".`,
        );
      }
      facadeIdToSpecifier.set(facadeId, source);
      getOrCreateUsage(collectedFacades, source);
      const targetPath = join(DIST_VENDOR_ABS_DIR, `${facadeId}.js`);
      const relativeTarget = relative(dirname(emittedFilePath), targetPath).replaceAll("\\", "/");
      return { id: relativeTarget, external: true };
    },
    generateBundle(_outputOptions, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const chunkPath = join(DIST_SRC_ABS_DIR, output.fileName);
        const chunkDir = dirname(chunkPath);
        const ast = parseAst(output.code, { lang: "js", sourceType: "module" }, output.fileName);

        const resolveVendorSpecifier = (rawSource) => {
          if (typeof rawSource !== "string" || !rawSource.startsWith(".")) return undefined;
          const resolved = resolve(chunkDir, rawSource);
          const relToVendor = relative(DIST_VENDOR_ABS_DIR, resolved).replaceAll("\\", "/");
          if (relToVendor.startsWith("..") || !relToVendor.endsWith(".js")) return undefined;
          const facadeId = relToVendor.slice(0, -".js".length);
          return facadeIdToSpecifier.get(facadeId);
        };

        for (const stmt of ast.body ?? []) {
          if (stmt.type === "ImportDeclaration") {
            const spec = resolveVendorSpecifier(stmt.source?.value);
            if (spec === undefined) continue;
            const usage = getOrCreateUsage(collectedFacades, spec);
            const specifiers = stmt.specifiers ?? [];
            if (specifiers.length === 0) {
              usage.sideEffect = true;
            }
            for (const item of specifiers) {
              if (item.type === "ImportNamespaceSpecifier") {
                usage.wildcard = true;
              } else if (item.type === "ImportDefaultSpecifier") {
                usage.hasDefault = true;
              } else if (item.type === "ImportSpecifier") {
                const importedName = item.imported?.name ?? item.imported?.value;
                if (importedName === "default") usage.hasDefault = true;
                else if (typeof importedName === "string") usage.named.add(importedName);
              }
            }
          } else if (stmt.type === "ExportAllDeclaration") {
            const spec = resolveVendorSpecifier(stmt.source?.value);
            if (spec === undefined) continue;
            getOrCreateUsage(collectedFacades, spec).wildcard = true;
          } else if (stmt.type === "ExportNamedDeclaration" && stmt.source != null) {
            const spec = resolveVendorSpecifier(stmt.source?.value);
            if (spec === undefined) continue;
            const usage = getOrCreateUsage(collectedFacades, spec);
            for (const item of stmt.specifiers ?? []) {
              if (item.type === "ExportNamespaceSpecifier") {
                usage.wildcard = true;
              } else if (item.type === "ExportSpecifier") {
                const localName = item.local?.name ?? item.local?.value;
                if (localName === "default") usage.hasDefault = true;
                else if (typeof localName === "string") usage.named.add(localName);
              }
            }
          }
        }

        walkDynamicImports(ast.body ?? [], (rawSource) => {
          const spec = resolveVendorSpecifier(rawSource);
          if (spec === undefined) return;
          getOrCreateUsage(collectedFacades, spec).wildcard = true;
        });
      }
    },
  };
}

async function collectSourceFiles(directory, relativeRoot = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const sourceFiles = [];

  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    const relativePath = join(relativeRoot, entry.name);

    if (entry.isDirectory()) {
      if (EXCLUDED_DIRECTORIES.has(relativePath)) {
        continue;
      }
      sourceFiles.push(...(await collectSourceFiles(fullPath, relativePath)));
      continue;
    }

    if (!entry.isFile() || !fullPath.endsWith(".ts")) {
      continue;
    }

    if (EXCLUDED_FILE_PATTERNS.some((pattern) => pattern.test(fullPath))) {
      continue;
    }

    sourceFiles.push(fullPath);
  }

  return sourceFiles;
}

const sourceFiles = await collectSourceFiles(SRC_ROOT);

if (sourceFiles.length === 0) {
  throw new Error(`No TypeScript sources found under ${SRC_ROOT}.`);
}

const input = Object.fromEntries(
  sourceFiles.map((sourcePath) => {
    const relativeFromSrc = relative(SRC_ROOT, sourcePath);
    const parsed = parse(relativeFromSrc);
    const entryName = join(parsed.dir, parsed.name).replaceAll("\\", "/");
    return [entryName, sourcePath];
  }),
);

const { parseAst } = await loadRolldownParseAst();
const collectedFacades = new Map();
const facadeIdToSpecifier = new Map();

await buildWithRolldown({
  input,
  external: isPass1External,
  platform: "node",
  plugins: [
    createAuthoredAssetImportPlugin({ packageRoot: PACKAGE_ROOT }),
    createPass1VendorCollectorPlugin(collectedFacades, facadeIdToSpecifier, parseAst),
    createStripUnusedRolldownRuntimeImportPlugin(),
    createDynamicToolTransformPlugin(),
    createWorkflowMetadataTransformPlugin(),
  ],
  resolve: {
    conditionNames: ["eve-source"],
    mainFields: ["module", "main"],
  },
  treeshake: false,
  output: {
    comments: false,
    dir: OUTPUT_DIR,
    entryFileNames: (chunk) =>
      `${chunk.name.replaceAll("node_modules", "vendor").replaceAll("?", ".")}.js`,
    format: "esm",
    minify: {
      compress: { joinVars: false },
      mangle: {
        keepNames: { class: true, function: true },
        toplevel: false,
      },
    },
    polyfillRequire: false,
    preserveModules: true,
    preserveModulesRoot: SRC_ROOT,
    sourcemap: false,
    topLevelVar: false,
  },
  onLog: onVendoredDependencyLog,
});

await runPass2VendorBuild({
  collectedFacades,
  distDir: DIST_DIR,
  packageJson: PACKAGE_JSON,
  packageRoot: PACKAGE_ROOT,
  policy: vendorPolicy,
});

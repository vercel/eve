import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildWithRolldown, loadRolldownParseAst } from "./rolldown.mjs";
import { onVendoredDependencyLog } from "../src/internal/bundler/vendored-dependency-log.ts";

const VIRTUAL_FACADE_PREFIX = "\0eve-vendor-facade:";
const ESM_INTEROP_PREFIX = "\0eve-vendor-esm-interop:";
const REPLACE_PREFIX = "\0eve-vendor-replace:";
const NEUTRAL_REF_PREFIX = "__EVE_NEUTRAL_VENDOR_REF__/";

export function parsePackageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/", 1)[0];
}

export function specifierToFacadeId(specifier, extraEntries = []) {
  for (const entry of extraEntries) {
    if (entry.input === specifier) return entry.id;
  }
  const pkg = parsePackageName(specifier);
  const subpath = specifier.length > pkg.length ? specifier.slice(pkg.length + 1) : "";
  const normalizedPkg = pkg.replace(/^@/u, "").replaceAll("/", "-");
  if (subpath.length === 0) return normalizedPkg;
  const normalizedSub = subpath.replace(/\.js$/u, "").replaceAll("/", "-");
  return `${normalizedPkg}--${normalizedSub}`;
}

function isBareSpecifier(specifier) {
  return (
    specifier.length > 0 &&
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("#") &&
    !specifier.startsWith("\0") &&
    !specifier.includes(":") &&
    !isBuiltin(specifier)
  );
}

function matchesPackageOrSubpath(specifier, packageSet) {
  const pkg = parsePackageName(specifier);
  return packageSet.has(pkg);
}

function findOwningPackageInfo(filePath) {
  let current = dirname(filePath);
  for (;;) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        if (typeof manifest.name === "string" && typeof manifest.version === "string") {
          return {
            license: readManifestLicense(manifest),
            name: manifest.name,
            packageRoot: current,
            version: manifest.version,
          };
        }
      } catch {}
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function readManifestLicense(manifest) {
  if (typeof manifest.license === "string" && manifest.license.trim().length > 0) {
    return manifest.license.trim();
  }
  if (
    manifest.license !== null &&
    typeof manifest.license === "object" &&
    typeof manifest.license.type === "string" &&
    manifest.license.type.trim().length > 0
  ) {
    return manifest.license.type.trim();
  }
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses
      .map((entry) => (typeof entry === "string" ? entry : entry?.type))
      .filter((entry) => typeof entry === "string" && entry.trim().length > 0);
    if (types.length > 0) return types.join(" OR ");
  }
  return undefined;
}

function tokenizeSpdx(expression) {
  const tokens = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression[index];
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push(char);
      index += 1;
      continue;
    }
    let end = index;
    while (end < expression.length && !/[\s()]/u.test(expression[end])) {
      end += 1;
    }
    tokens.push(expression.slice(index, end));
    index = end;
  }
  return tokens;
}

export function isSpdxExpressionAllowed(expression, allowedLicenses) {
  const tokens = tokenizeSpdx(expression);
  if (tokens.length === 0) return false;
  let pos = 0;

  function parseOr() {
    let value = parseAnd();
    while (pos < tokens.length && tokens[pos] === "OR") {
      pos += 1;
      const right = parseAnd();
      value = value || right;
    }
    return value;
  }

  function parseAnd() {
    let value = parseAtom();
    while (pos < tokens.length && tokens[pos] === "AND") {
      pos += 1;
      const right = parseAtom();
      value = value && right;
    }
    return value;
  }

  function parseAtom() {
    if (pos >= tokens.length) return false;
    const token = tokens[pos];
    if (token === "(") {
      pos += 1;
      const inner = parseOr();
      if (tokens[pos] !== ")") return false;
      pos += 1;
      return inner;
    }
    pos += 1;
    const normalized = token.endsWith("+") ? token.slice(0, -1) : token;
    if (pos < tokens.length && tokens[pos] === "WITH") {
      pos += 2;
    }
    return allowedLicenses.has(normalized);
  }

  const result = parseOr();
  return pos === tokens.length && result;
}

function resolvePackageEntryFile(specifier, packageRoot) {
  const pkg = parsePackageName(specifier);
  if (specifier === pkg) {
    const directManifestPath = join(packageRoot, "node_modules", pkg, "package.json");
    if (existsSync(directManifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(directManifestPath, "utf8"));
        if (manifest.exports === undefined && typeof manifest.module === "string") {
          const modulePath = resolve(dirname(directManifestPath), manifest.module);
          if (existsSync(modulePath)) return modulePath;
        }
      } catch {}
    }
  }
  const anchorUrl = pathToFileURL(join(packageRoot, "package.json")).href;
  try {
    const resolvedUrl = import.meta.resolve(specifier, anchorUrl);
    if (resolvedUrl.startsWith("file:")) {
      return fileURLToPath(resolvedUrl);
    }
  } catch {}
  try {
    const req = createRequire(join(packageRoot, "package.json"));
    return req.resolve(specifier);
  } catch {}
  return undefined;
}

function moduleHasDefaultExport(filePath, parseAst, visited = new Set()) {
  if (filePath === undefined || !existsSync(filePath) || visited.has(filePath)) return false;
  visited.add(filePath);
  if (filePath.endsWith(".cjs")) return true;
  let source;
  try {
    source = readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  const lang = /\.(?:[cm]?ts|tsx)$/u.test(filePath) ? "ts" : "js";
  const ast = parseAst(source, { astType: "ts", lang, sourceType: "unambiguous" }, filePath);
  let hasEsmSyntax = false;
  for (const node of ast.body ?? []) {
    if (node.type === "ExportDefaultDeclaration") return true;
    if (node.type === "ExportNamedDeclaration") {
      hasEsmSyntax = true;
      for (const spec of node.specifiers ?? []) {
        const exportedName = spec.exported?.name ?? spec.exported?.value;
        if (exportedName === "default") return true;
      }
    } else if (node.type === "ExportAllDeclaration") {
      hasEsmSyntax = true;
      const target = node.source?.value;
      if (typeof target === "string" && target.startsWith(".")) {
        const resolved = resolve(dirname(filePath), target);
        if (moduleHasDefaultExport(resolved, parseAst, visited)) return true;
      }
    } else if (node.type === "ImportDeclaration") {
      hasEsmSyntax = true;
    }
  }
  if (!hasEsmSyntax) return true;
  return false;
}

function resolvePackageVersion(pkgName, packageRoot) {
  const entry = resolvePackageEntryFile(pkgName, packageRoot);
  if (entry !== undefined) {
    const info = findOwningPackageInfo(entry);
    if (info !== undefined && info.name === pkgName) return info.version;
  }
  const direct = join(packageRoot, "node_modules", pkgName, "package.json");
  if (existsSync(direct)) {
    return JSON.parse(readFileSync(direct, "utf8")).version;
  }
  throw new Error(`Failed to resolve installed version for ${pkgName} from ${packageRoot}.`);
}

function readPackageLicenseText(pkgRoot) {
  const candidates = [
    "LICENSE",
    "LICENSE.md",
    "LICENSE.txt",
    "LICENCE",
    "LICENCE.md",
    "LICENCE.txt",
    "license",
    "license.md",
    "license.txt",
  ];
  for (const candidate of candidates) {
    const full = join(pkgRoot, candidate);
    if (existsSync(full)) {
      try {
        return readFileSync(full, "utf8").trim();
      } catch {}
    }
  }
  return undefined;
}

function createPolicyReplacePlugin(policy, packageRoot) {
  const rules = policy.replace ?? [];
  const virtualModules = new Map();

  return {
    name: "eve:vendor-policy-replace",
    resolveId(source, importer) {
      for (let index = 0; index < rules.length; index += 1) {
        const rule = rules[index];
        if (!rule.specifiers.includes(source)) continue;
        if (rule.importer !== "*") {
          if (typeof importer !== "string") continue;
          const normalized = importer.replaceAll("\\", "/");
          if (!normalized.includes(`/${rule.importer}/`)) continue;
        }
        if (rule.kind === "module") {
          return resolve(packageRoot, rule.with);
        }
        const id = `${REPLACE_PREFIX}${index}:${source}`;
        if (!virtualModules.has(id)) {
          if (rule.kind === "throw-on-import") {
            virtualModules.set(
              id,
              `throw Object.assign(new Error(${JSON.stringify(`Optional dependency "${source}" is not installed.`)}), { code: "MODULE_NOT_FOUND" });\n`,
            );
          } else if (rule.kind === "throw-on-call") {
            const exportsCode = (rule.exports ?? [])
              .map(
                (name) =>
                  `export function ${name}() { throw new Error(${JSON.stringify(`Unsupported in eve: ${rule.importer} ${name}() from "${source}".`)}); }`,
              )
              .join("\n");
            virtualModules.set(id, `${exportsCode}\n`);
          }
        }
        return id;
      }
      return null;
    },
    load(id) {
      return virtualModules.get(id) ?? null;
    },
  };
}

function createWorldLocalVersionPlugin(packageRoot) {
  let resolvedVersion;
  return {
    name: "eve:workflow-world-local-version",
    transform(source, id) {
      if (!id.replaceAll("\\", "/").endsWith("/@workflow/world-local/dist/init.js")) {
        return null;
      }
      const needle = "version: 'bundled',";
      if (!source.includes(needle)) {
        throw new Error("Failed to find the bundled @workflow/world-local version fallback.");
      }
      resolvedVersion ??= resolvePackageVersion("@workflow/world-local", packageRoot);
      return {
        code: source.replace(needle, `version: ${JSON.stringify(resolvedVersion)},`),
        map: null,
      };
    },
  };
}

function createExternalContractPlugin(externalPackages, packageRoot, parseAst) {
  const interopSources = new Map();
  return {
    name: "eve:vendor-external-contracts",
    resolveId(source, importer, options) {
      if (importer?.startsWith(ESM_INTEROP_PREFIX)) {
        return { id: source, external: true };
      }
      if (!isBareSpecifier(source)) return null;
      if (!matchesPackageOrSubpath(source, externalPackages)) return null;
      if (options.kind === "require-call") {
        const id = `${ESM_INTEROP_PREFIX}${source}`;
        if (!interopSources.has(id)) {
          const entryFile = resolvePackageEntryFile(source, packageRoot);
          const hasDefault = moduleHasDefaultExport(entryFile, parseAst);
          const lines = [`export * from ${JSON.stringify(source)};`];
          if (hasDefault) {
            lines.push(`export { default } from ${JSON.stringify(source)};`);
          }
          interopSources.set(id, `${lines.join("\n")}\n`);
        }
        return id;
      }
      return { id: source, external: true };
    },
    load(id) {
      return interopSources.get(id) ?? null;
    },
  };
}

function createNeutralCrossReferencePlugin(neutralSpecifiers, extraEntries) {
  return {
    name: "eve:vendor-neutral-cross-ref",
    resolveId(source) {
      if (!isBareSpecifier(source)) return null;
      if (!neutralSpecifiers.has(source)) return null;
      const facadeId = specifierToFacadeId(source, extraEntries);
      return { id: `${NEUTRAL_REF_PREFIX}${facadeId}.js`, external: true };
    },
    renderChunk(code, chunk) {
      if (!code.includes(NEUTRAL_REF_PREFIX)) return null;
      const chunkDir = posix.dirname(chunk.fileName.replaceAll("\\", "/"));
      const rewritten = code.replace(
        new RegExp(`${NEUTRAL_REF_PREFIX}([A-Za-z0-9_./-]+)`, "gu"),
        (_match, targetFile) => {
          const rel = posix.relative(chunkDir, targetFile);
          return rel.startsWith(".") ? rel : `./${rel}`;
        },
      );
      return { code: rewritten, map: null };
    },
  };
}

function createFacadeSource(specifier, usage, packageRoot, parseAst) {
  const entryFile = resolvePackageEntryFile(specifier, packageRoot);
  const hasDefault = moduleHasDefaultExport(entryFile, parseAst);
  if (usage.wildcard) {
    const lines = [`export * from ${JSON.stringify(specifier)};`];
    if (hasDefault) {
      lines.push(`export { default } from ${JSON.stringify(specifier)};`);
    }
    return `${lines.join("\n")}\n`;
  }
  const lines = [];
  const sortedNames = [...usage.named].sort();
  if (sortedNames.length > 0) {
    lines.push(`export { ${sortedNames.join(", ")} } from ${JSON.stringify(specifier)};`);
  }
  if (usage.hasDefault) {
    lines.push(`export { default } from ${JSON.stringify(specifier)};`);
  }
  if (lines.length === 0 && usage.sideEffect) {
    lines.push(`import ${JSON.stringify(specifier)};`);
  }
  if (lines.length === 0) {
    lines.push(`export * from ${JSON.stringify(specifier)};`);
    if (hasDefault) {
      lines.push(`export { default } from ${JSON.stringify(specifier)};`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function createFacadeVirtualPlugin(facadeMap) {
  return {
    name: "eve:vendor-virtual-facades",
    resolveId(source) {
      return facadeMap.has(source) ? source : null;
    },
    load(id) {
      return facadeMap.get(id) ?? null;
    },
  };
}

function collectBundlePackages(bundle, passName, packagesByName) {
  const emittedFiles = [];
  for (const output of Object.values(bundle)) {
    emittedFiles.push(output.fileName.replaceAll("\\", "/"));
    if (output.type !== "chunk") continue;
    const moduleIds = output.moduleIds ?? Object.keys(output.modules ?? {});
    for (const moduleId of moduleIds) {
      if (typeof moduleId !== "string" || moduleId.startsWith("\0") || !existsSync(moduleId)) {
        continue;
      }
      const info = findOwningPackageInfo(moduleId);
      if (info === undefined) continue;
      let versions = packagesByName.get(info.name);
      if (versions === undefined) {
        versions = new Map();
        packagesByName.set(info.name, versions);
      }
      let record = versions.get(info.version);
      if (record === undefined) {
        record = {
          license: info.license,
          name: info.name,
          packageRoot: info.packageRoot,
          passes: new Set(),
          version: info.version,
        };
        versions.set(info.version, record);
      }
      record.passes.add(passName);
    }
  }
  return emittedFiles;
}

function hasTopLevelAwait(node) {
  if (node === null || node === undefined || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasTopLevelAwait);
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "MethodDefinition" ||
    node.type === "PropertyDefinition" ||
    node.type === "StaticBlock"
  ) {
    return false;
  }
  if (node.type === "AwaitExpression") return true;
  if (node.type === "ForOfStatement" && node.await === true) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    if (hasTopLevelAwait(value)) return true;
  }
  return false;
}

async function assertSynchronousRequireSafe(vendorDir, entryIds, parseAst) {
  for (const entryId of entryIds) {
    const entryFile = join(vendorDir, `${entryId}.js`);
    if (!existsSync(entryFile)) {
      throw new Error(`Expected world require wrapper target ${entryFile} to exist.`);
    }
    const visited = new Set();
    const queue = [entryFile];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      const source = await readFile(file, "utf8");
      const ast = parseAst(source, { lang: "js", sourceType: "module" }, file);
      if (hasTopLevelAwait(ast.body ?? [])) {
        throw new Error(
          `Vendor chunk "${relative(vendorDir, file)}" reachable from require()-loaded "${entryId}.js" contains top-level await, which fails under synchronous require() with ERR_REQUIRE_ASYNC_MODULE.`,
        );
      }
      for (const stmt of ast.body ?? []) {
        if (
          (stmt.type === "ImportDeclaration" ||
            stmt.type === "ExportAllDeclaration" ||
            stmt.type === "ExportNamedDeclaration") &&
          typeof stmt.source?.value === "string" &&
          stmt.source.value.startsWith(".")
        ) {
          const target = resolve(dirname(file), stmt.source.value);
          if (existsSync(target) && !visited.has(target)) {
            queue.push(target);
          }
        }
      }
    }
  }
}

function buildNoticesText(records) {
  const sections = [
    "THIRD-PARTY SOFTWARE NOTICES AND INFORMATION",
    "Generated from rendered vendor bundle chunks.",
    "",
  ];
  const groups = new Map();
  for (const record of records) {
    const licenseText = readPackageLicenseText(record.packageRoot)?.trim() ?? "";
    const key = licenseText.length > 0 ? licenseText : `SPDX:${record.license ?? "UNSPECIFIED"}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { packages: [], text: licenseText };
      groups.set(key, group);
    }
    group.packages.push(`${record.name}@${record.version} (${record.license ?? "UNSPECIFIED"})`);
  }
  for (const group of groups.values()) {
    sections.push(
      "================================================================================",
    );
    sections.push(...group.packages);
    sections.push(
      "================================================================================",
    );
    if (group.text.length > 0) {
      sections.push("");
      sections.push(group.text);
    }
    sections.push("");
  }
  return `${sections.join("\n")}\n`;
}

function buildCycloneDxSbom(packageJson, records) {
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        name: packageJson.name,
        type: "library",
        version: packageJson.version,
      },
    },
    components: records.map((record) => ({
      ...(record.license !== undefined ? { licenses: [{ expression: record.license }] } : {}),
      name: record.name,
      purl: `pkg:npm/${record.name.startsWith("@") ? `${encodeURIComponent(record.name.split("/")[0])}/${record.name.split("/")[1]}` : record.name}@${record.version}`,
      type: "library",
      version: record.version,
    })),
  };
}

export async function runPass2VendorBuild({
  collectedFacades,
  distDir,
  packageJson,
  packageRoot,
  policy,
}) {
  const { parseAst } = await loadRolldownParseAst();
  const vendorDir = join(distDir, "vendor");
  await rm(vendorDir, { recursive: true, force: true });
  await mkdir(vendorDir, { recursive: true });

  const externalPackages = new Set([...(policy.dependencies ?? []), ...(policy.peers ?? [])]);
  const neutralPackages = new Set(policy.neutralEntries ?? []);
  const wildcardSet = new Set(policy.wildcardFacades ?? []);
  const extraEntries = policy.extraEntries ?? [];

  const allSpecifiers = new Map();
  for (const [specifier, usage] of collectedFacades.entries()) {
    allSpecifiers.set(specifier, {
      hasDefault: usage.hasDefault,
      named: new Set(usage.named),
      sideEffect: usage.sideEffect,
      wildcard: usage.wildcard || wildcardSet.has(specifier),
    });
  }
  for (const extra of extraEntries) {
    const existing = allSpecifiers.get(extra.input);
    if (existing !== undefined) {
      existing.wildcard = true;
    } else {
      allSpecifiers.set(extra.input, {
        hasDefault: false,
        named: new Set(),
        sideEffect: false,
        wildcard: true,
      });
    }
  }

  const neutralInputs = {};
  const neutralFacades = new Map();
  const neutralSpecifiers = new Set();
  const nodeInputs = {};
  const nodeFacades = new Map();

  for (const [specifier, usage] of allSpecifiers.entries()) {
    const facadeId = specifierToFacadeId(specifier, extraEntries);
    const virtualId = `${VIRTUAL_FACADE_PREFIX}${facadeId}`;
    const facadeSource = createFacadeSource(specifier, usage, packageRoot, parseAst);
    if (matchesPackageOrSubpath(specifier, neutralPackages)) {
      neutralInputs[facadeId] = virtualId;
      neutralFacades.set(virtualId, facadeSource);
      neutralSpecifiers.add(specifier);
    } else {
      nodeInputs[facadeId] = virtualId;
      nodeFacades.set(virtualId, facadeSource);
    }
  }

  const packagesByName = new Map();
  const expectedFiles = new Set();
  const emittedNeutralChunks = [];
  const emittedNodeChunks = [];

  if (Object.keys(neutralInputs).length > 0) {
    await buildWithRolldown({
      input: neutralInputs,
      platform: "neutral",
      plugins: [
        createFacadeVirtualPlugin(neutralFacades),
        createExternalContractPlugin(externalPackages, packageRoot, parseAst),
        {
          name: "eve:vendor-neutral-audit",
          generateBundle(_outputOptions, bundle) {
            for (const output of Object.values(bundle)) {
              if (output.type !== "chunk") continue;
              emittedNeutralChunks.push({ code: output.code, fileName: output.fileName });
              for (const imported of [...output.imports, ...output.dynamicImports]) {
                if (imported.startsWith("node:") || isBuiltin(imported)) {
                  throw new Error(
                    `Neutral VM vendor chunk "${output.fileName}" imports Node builtin "${imported}".`,
                  );
                }
              }
            }
            for (const file of collectBundlePackages(bundle, "neutral", packagesByName)) {
              expectedFiles.add(file);
            }
          },
        },
      ],
      resolve: {
        mainFields: ["module", "main"],
      },
      treeshake: true,
      output: {
        chunkFileNames: "_chunks/vm-[name]-[hash].js",
        codeSplitting: true,
        comments: { legal: true },
        dir: vendorDir,
        entryFileNames: "[name].js",
        format: "esm",
        minify: true,
        sourcemap: false,
      },
      onLog: onVendoredDependencyLog,
    });
  }

  if (Object.keys(nodeInputs).length > 0) {
    await buildWithRolldown({
      input: nodeInputs,
      platform: "node",
      plugins: [
        createFacadeVirtualPlugin(nodeFacades),
        createNeutralCrossReferencePlugin(neutralSpecifiers, extraEntries),
        createPolicyReplacePlugin(policy, packageRoot),
        createExternalContractPlugin(externalPackages, packageRoot, parseAst),
        createWorldLocalVersionPlugin(packageRoot),
        {
          name: "eve:vendor-node-audit",
          generateBundle(_outputOptions, bundle) {
            for (const output of Object.values(bundle)) {
              if (output.type === "chunk") {
                emittedNodeChunks.push({ code: output.code, fileName: output.fileName });
              }
            }
            for (const file of collectBundlePackages(bundle, "node", packagesByName)) {
              expectedFiles.add(file);
            }
          },
        },
      ],
      resolve: {
        conditionNames: ["eve-source"],
        mainFields: ["module", "main"],
      },
      treeshake: true,
      output: {
        chunkFileNames: "_chunks/[name]-[hash].js",
        codeSplitting: true,
        comments: { legal: true },
        dir: vendorDir,
        entryFileNames: "[name].js",
        format: "esm",
        minify: true,
        sourcemap: false,
      },
      onLog: onVendoredDependencyLog,
    });
  }

  for (const assetSpec of policy.assets ?? []) {
    const entryFile = resolvePackageEntryFile(assetSpec.from, packageRoot);
    const pkgInfo = entryFile === undefined ? undefined : findOwningPackageInfo(entryFile);
    const pkgRoot = pkgInfo?.packageRoot ?? join(packageRoot, "node_modules", assetSpec.from);
    for (let index = 0; index < assetSpec.files.length; index += 1) {
      const sourceRel = assetSpec.files[index];
      const destRel = assetSpec.destFiles?.[index] ?? posix.basename(sourceRel);
      const sourcePath = join(pkgRoot, sourceRel);
      if (!existsSync(sourcePath)) {
        throw new Error(`Missing declared vendor asset "${sourcePath}".`);
      }
      const destPath = join(vendorDir, destRel);
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(sourcePath, destPath);
      expectedFiles.add(destRel.replaceAll("\\", "/"));
    }
    if (assetSpec.coLocateWith !== undefined) {
      const entryPath = join(vendorDir, `${assetSpec.coLocateWith}.js`);
      if (!existsSync(entryPath)) {
        throw new Error(`Expected co-located entry "${entryPath}" for "${assetSpec.from}".`);
      }
      const entrySource = await readFile(entryPath, "utf8");
      for (const destRel of assetSpec.destFiles ?? assetSpec.files.map((f) => posix.basename(f))) {
        if (!entrySource.includes(destRel)) {
          throw new Error(
            `Expected pinned entry "${assetSpec.coLocateWith}.js" to retain direct reference to co-located asset "${destRel}".`,
          );
        }
      }
    }
  }

  const allowedLicenses = new Set(policy.licenses ?? []);
  const allowMissingLicense = new Set(policy.allowMissingLicense ?? []);
  const duplicateRules = new Map(
    (policy.allowDuplicateVersions ?? []).map((entry) => [entry.name, entry]),
  );
  const crossBuildAllowed = new Set(policy.crossBuildSharedUtilities ?? []);
  const renderedRecords = [];
  const auditErrors = [];

  for (const [pkgName, versions] of [...packagesByName.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (pkgName === packageJson.name) continue;
    const versionList = [...versions.values()].sort((a, b) => a.version.localeCompare(b.version));
    if (versionList.length > 1) {
      const rule = duplicateRules.get(pkgName);
      if (rule === undefined) {
        auditErrors.push(
          `Duplicate vendored package "${pkgName}" (${versionList.map((v) => v.version).join(", ")}) is not in vendor.policy.mjs#allowDuplicateVersions.`,
        );
      } else if (versionList.length > rule.maxVersions) {
        auditErrors.push(
          `Vendored package "${pkgName}" grew to ${versionList.length} versions (${versionList.map((v) => v.version).join(", ")}; max allowed: ${rule.maxVersions}).`,
        );
      }
    }
    for (const record of versionList) {
      if (record.passes.size > 1 && !crossBuildAllowed.has(pkgName)) {
        auditErrors.push(
          `Package "${pkgName}@${record.version}" is bundled into both neutral VM and node vendor builds without being listed in vendor.policy.mjs#crossBuildSharedUtilities.`,
        );
      }
      if (record.license === undefined) {
        if (!allowMissingLicense.has(pkgName)) {
          auditErrors.push(
            `Vendored package "${pkgName}@${record.version}" has no license field and is not in vendor.policy.mjs#allowMissingLicense.`,
          );
        }
      } else if (!isSpdxExpressionAllowed(record.license, allowedLicenses)) {
        auditErrors.push(
          `Vendored package "${pkgName}@${record.version}" has disallowed license "${record.license}".`,
        );
      }
      renderedRecords.push(record);
    }
  }

  for (const rule of policy.allowEmbeddedCopies ?? []) {
    const matchedChunks = [...emittedNeutralChunks, ...emittedNodeChunks].filter((chunk) =>
      chunk.code.includes(rule.signature),
    );
    const totalBytes = matchedChunks.reduce(
      (sum, chunk) => sum + Buffer.byteLength(chunk.code, "utf8"),
      0,
    );
    if (matchedChunks.length > rule.maxChunks) {
      auditErrors.push(
        `Embedded copy signature "${rule.signature}" (${rule.name}) appeared in ${matchedChunks.length} vendor chunks (max allowed: ${rule.maxChunks}): ${matchedChunks.map((c) => c.fileName).join(", ")}.`,
      );
    }
    if (totalBytes > rule.maxBytes) {
      auditErrors.push(
        `Embedded copy signature "${rule.signature}" (${rule.name}) chunks totaled ${totalBytes} B (max allowed: ${rule.maxBytes} B).`,
      );
    }
  }

  if (auditErrors.length > 0) {
    throw new Error(
      `Vendor policy audit failed:\n${auditErrors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }

  await assertSynchronousRequireSafe(vendorDir, policy.worldRequireEntries ?? [], parseAst);

  const sbomPath = join(vendorDir, "sbom.cdx.json");
  await writeFile(
    sbomPath,
    `${JSON.stringify(buildCycloneDxSbom(packageJson, renderedRecords), null, 2)}\n`,
  );
  expectedFiles.add("sbom.cdx.json");

  await writeFile(join(distDir, "THIRD_PARTY_NOTICES.txt"), buildNoticesText(renderedRecords));

  const actualEntries = (await readdir(vendorDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(vendorDir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();

  for (const rel of actualEntries) {
    const segments = rel.split("/");
    if (segments.at(-1) === "package.json") {
      throw new Error(`Forbidden package.json emitted under dist/vendor: ${rel}`);
    }
    if (segments.includes("node_modules")) {
      throw new Error(`Forbidden node_modules path segment emitted under dist/vendor: ${rel}`);
    }
    if (!expectedFiles.has(rel)) {
      throw new Error(`Unexpected file under dist/vendor not in build manifest: ${rel}`);
    }
  }
  const missingManifestFiles = [...expectedFiles].filter((file) => !actualEntries.includes(file));
  if (missingManifestFiles.length > 0) {
    throw new Error(
      `Expected vendor manifest files missing on disk: ${missingManifestFiles.join(", ")}`,
    );
  }

  return {
    emittedFileCount: actualEntries.length,
    packageCount: renderedRecords.length,
  };
}

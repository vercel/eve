import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildWithRolldown,
  isBareSpecifier,
  loadRolldownParseAst,
  parsePackageName,
  specifierToFacadeId,
} from "./rolldown.mjs";
import { onVendoredDependencyLog } from "../src/internal/bundler/vendored-dependency-log.ts";

export { specifierToFacadeId };

const VIRTUAL_FACADE_PREFIX = "\0eve-vendor-facade:";
const ESM_INTEROP_PREFIX = "\0eve-vendor-esm-interop:";
const REPLACE_PREFIX = "\0eve-vendor-replace:";
const NEUTRAL_REF_PREFIX = "__EVE_NEUTRAL_VENDOR_REF__/";
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

function isSpdxExpressionAllowed(expression, allowedLicenses) {
  const tokens = expression.match(/\(|\)|[^\s()]+/gu) ?? [];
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

function moduleHasDefaultExport(filePath, parseAst) {
  if (filePath === undefined || !existsSync(filePath)) return false;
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
    } else if (node.type === "ExportAllDeclaration" || node.type === "ImportDeclaration") {
      hasEsmSyntax = true;
    }
  }
  if (!hasEsmSyntax) return true;
  return false;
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

function resolvePolicyPackageFile(pkgName, file, packageRoot) {
  const entry = resolvePackageEntryFile(pkgName, packageRoot);
  const info = entry === undefined ? undefined : findOwningPackageInfo(entry);
  const root = info?.packageRoot ?? join(packageRoot, "node_modules", pkgName);
  const target = join(root, file);
  if (!existsSync(target)) {
    throw new Error(`Vendor policy target "${target}" for "${pkgName}/${file}" does not exist.`);
  }
  return target;
}

function createPolicyReplacePlugin(policy, packageRoot) {
  const rules = policy.replace ?? [];
  const validKinds = new Set([
    "module",
    "package-file",
    "stamp-package-version",
    "throw-on-call",
    "throw-on-import",
  ]);
  for (const rule of rules) {
    if (!validKinds.has(rule.kind)) {
      throw new Error(`Unknown vendor policy replace rule kind: "${String(rule.kind)}".`);
    }
  }
  const virtualModules = new Map();
  const matchedSpecifiers = new Set();
  const matchedStampedRules = new Set();
  const stampRules = rules.flatMap((rule, index) => {
    if (rule.kind !== "stamp-package-version") return [];
    const suffix = escapeRe(`${rule.package}/${rule.file}`).replaceAll("/", "[\\\\/]");
    return [{ index, rule, id: new RegExp(`[\\\\/]${suffix}$`) }];
  });

  return {
    name: "eve:vendor-policy-replace",
    resolveId(source, importer) {
      for (let index = 0; index < rules.length; index += 1) {
        const rule = rules[index];
        if (!Array.isArray(rule.specifiers) || !rule.specifiers.includes(source)) continue;
        if (rule.importer === "facade") {
          if (typeof importer !== "string" || !importer.startsWith(VIRTUAL_FACADE_PREFIX)) {
            continue;
          }
        } else if (rule.importer !== "*") {
          if (typeof importer !== "string") continue;
          const normalized = importer.replaceAll("\\", "/");
          if (!normalized.includes(`/${rule.importer}/`)) continue;
        }
        matchedSpecifiers.add(`${index}:${source}`);
        if (rule.kind === "module") {
          return resolve(packageRoot, rule.with);
        }
        if (rule.kind === "package-file") {
          return resolvePolicyPackageFile(rule.package, rule.file, packageRoot);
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
    load: (id) => virtualModules.get(id) ?? null,
    ...(stampRules.length > 0 && {
      transform: {
        filter: { id: stampRules.map((entry) => entry.id) },
        handler(code, id) {
          for (const { index, rule, id: pattern } of stampRules) {
            if (!pattern.test(id)) continue;
            const info = findOwningPackageInfo(id);
            if (info === undefined) {
              throw new Error(`Could not resolve owning package.json for "${id}".`);
            }
            if (!code.includes(rule.find)) {
              throw new Error(
                `Expected "${rule.find}" in "${rule.package}/${rule.file}" for stamp-package-version rule.`,
              );
            }
            matchedStampedRules.add(index);
            return {
              code: code.replace(rule.find, `version: ${JSON.stringify(info.version)}`),
              map: null,
            };
          }
          return null;
        },
      },
    }),
    buildEnd(error) {
      if (error !== undefined) return;
      for (let index = 0; index < rules.length; index += 1) {
        const rule = rules[index];
        if (rule.kind === "stamp-package-version") {
          if (!matchedStampedRules.has(index)) {
            throw new Error(
              `Vendor policy replace rule (stamp-package-version: ${rule.package}/${rule.file}) was not applied.`,
            );
          }
          continue;
        }
        if (
          rule.kind === "package-file" ||
          rule.kind === "module" ||
          rule.kind === "throw-on-call"
        ) {
          for (const specifier of rule.specifiers ?? []) {
            if (!matchedSpecifiers.has(`${index}:${specifier}`)) {
              throw new Error(
                `Vendor policy replace rule (${rule.kind}: ${specifier}) was not applied.`,
              );
            }
          }
        }
      }
    },
  };
}

function createWildcardFacadeSource(specifier, packageRoot, parseAst, policy) {
  const packageFileRule = (policy?.replace ?? []).find(
    (rule) =>
      rule.kind === "package-file" &&
      rule.importer === "facade" &&
      rule.specifiers.includes(specifier),
  );
  const entryFile =
    packageFileRule !== undefined
      ? resolvePolicyPackageFile(packageFileRule.package, packageFileRule.file, packageRoot)
      : resolvePackageEntryFile(specifier, packageRoot);
  const lines = [`export * from ${JSON.stringify(specifier)};`];
  if (moduleHasDefaultExport(entryFile, parseAst)) {
    lines.push(`export { default } from ${JSON.stringify(specifier)};`);
  }
  return `${lines.join("\n")}\n`;
}

function createExternalContractPlugin(externalPackages, packageRoot, parseAst) {
  const interopSources = new Map();
  return {
    name: "eve:vendor-external-contracts",
    resolveId(source, importer, options) {
      if (importer?.startsWith(ESM_INTEROP_PREFIX)) return { id: source, external: true };
      if (!isBareSpecifier(source) || !matchesPackageOrSubpath(source, externalPackages)) {
        return null;
      }
      if (options.kind === "require-call") {
        const id = `${ESM_INTEROP_PREFIX}${source}`;
        if (!interopSources.has(id)) {
          interopSources.set(id, createWildcardFacadeSource(source, packageRoot, parseAst));
        }
        return id;
      }
      return { id: source, external: true };
    },
    load: (id) => interopSources.get(id) ?? null,
  };
}

function createNeutralCrossReferencePlugin(neutralSpecifiers, extraEntries) {
  return {
    name: "eve:vendor-neutral-cross-ref",
    resolveId(source) {
      if (!isBareSpecifier(source) || !neutralSpecifiers.has(source)) return null;
      return {
        id: `${NEUTRAL_REF_PREFIX}${specifierToFacadeId(source, extraEntries)}.js`,
        external: true,
      };
    },
    renderChunk: {
      filter: { code: NEUTRAL_REF_PREFIX },
      handler(code, chunk) {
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
    },
  };
}

function createFacadeSource(specifier, usage, packageRoot, parseAst, policy) {
  if (usage.wildcard) {
    return createWildcardFacadeSource(specifier, packageRoot, parseAst, policy);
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
    return createWildcardFacadeSource(specifier, packageRoot, parseAst, policy);
  }
  return `${lines.join("\n")}\n`;
}

function createFacadeVirtualPlugin(facadeMap) {
  return {
    name: "eve:vendor-virtual-facades",
    resolveId: (source) => (facadeMap.has(source) ? source : null),
    load: (id) => facadeMap.get(id) ?? null,
  };
}

function recordPackageInfo(packagesByName, info, passName) {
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
      if (info !== undefined) {
        recordPackageInfo(packagesByName, info, passName);
      }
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

function assertSynchronousRequireSafe(chunkByFile, entryIds, parseAst) {
  for (const entryId of entryIds) {
    const entryFile = `${entryId}.js`;
    if (!chunkByFile.has(entryFile)) {
      throw new Error(`Expected world require wrapper target ${entryFile} to exist.`);
    }
    const visited = new Set();
    const queue = [entryFile];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      const chunk = chunkByFile.get(file);
      if (chunk === undefined) continue;
      if (
        chunk.code.includes("await") &&
        hasTopLevelAwait(
          parseAst(chunk.code, { lang: "js", sourceType: "module" }, file).body ?? [],
        )
      ) {
        throw new Error(
          `Vendor chunk "${file}" reachable from require()-loaded "${entryFile}" contains top-level await, which fails under synchronous require() with ERR_REQUIRE_ASYNC_MODULE.`,
        );
      }
      for (const imported of chunk.imports) {
        const target = imported.startsWith(NEUTRAL_REF_PREFIX)
          ? imported.slice(NEUTRAL_REF_PREFIX.length)
          : imported;
        if (chunkByFile.has(target) && !visited.has(target)) queue.push(target);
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
  const stagingDir = join(
    distDir,
    `.vendor-staging-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  await mkdir(stagingDir, { recursive: true });
  try {
    return await runStagedVendorBuild({
      collectedFacades,
      distDir,
      packageJson,
      packageRoot,
      parseAst,
      policy,
      stagingDir,
      vendorDir,
    });
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

async function runStagedVendorBuild({
  collectedFacades,
  distDir,
  packageJson,
  packageRoot,
  parseAst,
  policy,
  stagingDir,
  vendorDir,
}) {
  const outputDir = stagingDir;

  const externalPackages = new Set([...(policy.dependencies ?? []), ...(policy.peers ?? [])]);
  const neutralPackages = new Set(policy.neutralEntries ?? []);
  const extraEntries = policy.extraEntries ?? [];

  const allSpecifiers = new Map();
  for (const [specifier, usage] of collectedFacades.entries()) {
    allSpecifiers.set(specifier, {
      hasDefault: usage.hasDefault,
      named: new Set(usage.named),
      sideEffect: usage.sideEffect,
      wildcard: usage.wildcard,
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
    const facadeSource = createFacadeSource(specifier, usage, packageRoot, parseAst, policy);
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

  const runVendorRolldownPass = async ({
    assertNoBuiltins = false,
    chunkFileNames,
    conditionNames,
    emittedChunks,
    input,
    passName,
    platform,
    plugins,
  }) => {
    if (Object.keys(input).length === 0) return;
    await buildWithRolldown({
      input,
      platform,
      plugins: [
        ...plugins,
        {
          name: `eve:vendor-${passName}-audit`,
          generateBundle(_outputOptions, bundle) {
            for (const output of Object.values(bundle)) {
              if (output.type !== "chunk") continue;
              emittedChunks.push({
                code: output.code,
                fileName: output.fileName,
                imports: output.imports,
              });
              if (!assertNoBuiltins) continue;
              for (const imported of [...output.imports, ...output.dynamicImports]) {
                if (imported.startsWith("node:") || isBuiltin(imported)) {
                  throw new Error(
                    `Neutral VM vendor chunk "${output.fileName}" imports Node builtin "${imported}".`,
                  );
                }
              }
            }
            for (const file of collectBundlePackages(bundle, passName, packagesByName)) {
              expectedFiles.add(file);
            }
            if (passName === "node" && bundle["vercel-oidc.js"]?.type === "chunk") {
              const visited = new Set();
              const queue = ["vercel-oidc.js"];
              let hasDynamicImport = false;
              while (queue.length > 0) {
                const fileName = queue.pop();
                if (visited.has(fileName)) continue;
                visited.add(fileName);
                const chunk = bundle[fileName];
                if (chunk?.type !== "chunk") continue;
                const moduleIds = chunk.moduleIds ?? Object.keys(chunk.modules ?? {});
                for (const moduleId of moduleIds) {
                  if (findOwningPackageInfo(moduleId)?.name === "@vercel/cli-exec") {
                    throw new Error(
                      `Static closure of dist/vendor/vercel-oidc.js inlines @vercel/cli-exec via "${fileName}".`,
                    );
                  }
                }
                if (chunk.dynamicImports.length > 0) hasDynamicImport = true;
                for (const imported of chunk.imports) {
                  if (!visited.has(imported)) queue.push(imported);
                }
              }
              if (!hasDynamicImport) {
                throw new Error(
                  "Expected dist/vendor/vercel-oidc.js static closure to keep token-util lazily imported.",
                );
              }
            }
          },
        },
      ],
      resolve: {
        ...(conditionNames !== undefined ? { conditionNames } : {}),
        mainFields: ["module", "main"],
      },
      treeshake: true,
      output: {
        chunkFileNames,
        codeSplitting: true,
        comments: { legal: true },
        dir: outputDir,
        entryFileNames: "[name].js",
        format: "esm",
        minify: true,
        sourcemap: false,
      },
      onLog: onVendoredDependencyLog,
    });
  };

  await runVendorRolldownPass({
    assertNoBuiltins: true,
    chunkFileNames: "_chunks/vm-[name]-[hash].js",
    emittedChunks: emittedNeutralChunks,
    input: neutralInputs,
    passName: "neutral",
    platform: "neutral",
    plugins: [
      createFacadeVirtualPlugin(neutralFacades),
      createExternalContractPlugin(externalPackages, packageRoot, parseAst),
    ],
  });

  await runVendorRolldownPass({
    chunkFileNames: "_chunks/[name]-[hash].js",
    conditionNames: ["eve-source"],
    emittedChunks: emittedNodeChunks,
    input: nodeInputs,
    passName: "node",
    platform: "node",
    plugins: [
      createFacadeVirtualPlugin(nodeFacades),
      createNeutralCrossReferencePlugin(neutralSpecifiers, extraEntries),
      createPolicyReplacePlugin(policy, packageRoot),
      createExternalContractPlugin(externalPackages, packageRoot, parseAst),
    ],
  });

  for (const assetSpec of policy.assets ?? []) {
    let pkgInfo;
    if (assetSpec.resolveFrom !== undefined) {
      const anchorFile = resolvePackageEntryFile(assetSpec.resolveFrom, packageRoot);
      if (anchorFile === undefined) {
        throw new Error(
          `Could not resolve asset anchor package "${assetSpec.resolveFrom}" for "${assetSpec.from}".`,
        );
      }
      const assetManifestPath = createRequire(anchorFile).resolve(`${assetSpec.from}/package.json`);
      pkgInfo = findOwningPackageInfo(assetManifestPath);
    } else {
      const entryFile = resolvePackageEntryFile(assetSpec.from, packageRoot);
      pkgInfo = entryFile === undefined ? undefined : findOwningPackageInfo(entryFile);
    }
    const pkgRoot = pkgInfo?.packageRoot ?? join(packageRoot, "node_modules", assetSpec.from);
    if (pkgInfo !== undefined) {
      recordPackageInfo(packagesByName, pkgInfo, "node");
    }
    for (let index = 0; index < assetSpec.files.length; index += 1) {
      const sourceRel = assetSpec.files[index];
      const destRel = assetSpec.destFiles?.[index] ?? posix.basename(sourceRel);
      const sourcePath = join(pkgRoot, sourceRel);
      if (!existsSync(sourcePath)) {
        throw new Error(`Missing declared vendor asset "${sourcePath}".`);
      }
      const destPath = join(outputDir, destRel);
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(sourcePath, destPath);
      expectedFiles.add(destRel.replaceAll("\\", "/"));
    }
    if (assetSpec.coLocateWith !== undefined) {
      const entryPath = join(outputDir, `${assetSpec.coLocateWith}.js`);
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

  assertSynchronousRequireSafe(
    new Map([...emittedNeutralChunks, ...emittedNodeChunks].map((c) => [c.fileName, c])),
    policy.worldRequireEntries ?? [],
    parseAst,
  );

  const sbomPath = join(outputDir, "sbom.cdx.json");
  await writeFile(
    sbomPath,
    `${JSON.stringify(buildCycloneDxSbom(packageJson, renderedRecords), null, 2)}\n`,
  );
  expectedFiles.add("sbom.cdx.json");

  await writeFile(join(distDir, "THIRD_PARTY_NOTICES.txt"), buildNoticesText(renderedRecords));

  const actualEntries = (await readdir(outputDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(outputDir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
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

  const previousDir = join(
    distDir,
    `.vendor-old-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  let movedPrevious = false;
  if (existsSync(vendorDir)) {
    try {
      await rename(vendorDir, previousDir);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  try {
    await rename(outputDir, vendorDir);
  } catch (error) {
    if (movedPrevious && !existsSync(vendorDir)) {
      await rename(previousDir, vendorDir).catch(() => undefined);
    }
    throw error;
  } finally {
    if (movedPrevious) {
      await rm(previousDir, { recursive: true, force: true });
    }
  }

  return {
    emittedFileCount: actualEntries.length,
    packageCount: renderedRecords.length,
  };
}

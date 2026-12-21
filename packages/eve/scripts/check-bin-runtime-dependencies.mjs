import { existsSync, statSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ZERO_ZOD_BROWSER_ENTRY_STEMS,
  collectModuleSpecifiers,
  isBareSpecifier,
  loadRolldownParseAst,
  parsePackageName,
} from "./rolldown.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const runtimeDependencies = new Set(Object.keys(packageJson.dependencies ?? {}));
const allowedDistPackages = new Set([
  packageJson.name,
  ...runtimeDependencies,
  ...Object.keys(packageJson.peerDependencies ?? {}),
]);
const { parseAst } = await loadRolldownParseAst();

async function* walkJavaScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkJavaScriptFiles(path);
    } else if (entry.isFile() && /\.(?:[cm]?js)$/u.test(entry.name)) {
      yield path;
    }
  }
}

const violations = [];

for await (const path of walkJavaScriptFiles(join(packageRoot, "bin"))) {
  const source = await readFile(path, "utf8");
  const relPath = relative(packageRoot, path).replaceAll("\\", "/");
  const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, relPath);
  for (const specifier of collectModuleSpecifiers(ast)) {
    if (!isBareSpecifier(specifier)) continue;
    const dependency = parsePackageName(specifier);
    if (!runtimeDependencies.has(dependency)) {
      violations.push(
        `${relPath} imports "${specifier}", but "${dependency}" is not in package.json dependencies.`,
      );
    }
  }
}

const distRoot = join(packageRoot, "dist");
const distSrcRoot = join(distRoot, "src");
const distVendorRoot = join(distRoot, "vendor");

function isExistingFile(filePath) {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function isInsideDirectory(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath).replaceAll("\\", "/");
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

function extractRawExportSummary(ast, filePath) {
  const names = new Set();
  const starSources = [];
  let hasExternalWildcard = false;

  for (const node of ast.body ?? []) {
    if (node.type === "ExportDefaultDeclaration") {
      names.add("default");
    } else if (node.type === "ExportNamedDeclaration") {
      for (const spec of node.specifiers ?? []) {
        const exported = spec.exported?.name ?? spec.exported?.value;
        if (typeof exported === "string") names.add(exported);
      }
      const decl = node.declaration;
      if (decl?.id?.name !== undefined) {
        names.add(decl.id.name);
      } else if (decl?.type === "VariableDeclaration") {
        for (const item of decl.declarations ?? []) {
          if (item.id?.name !== undefined) names.add(item.id.name);
        }
      }
    } else if (node.type === "ExportAllDeclaration") {
      const exported = node.exported?.name ?? node.exported?.value;
      if (typeof exported === "string") {
        names.add(exported);
        continue;
      }
      const src = node.source?.value;
      if (typeof src === "string" && src.startsWith(".")) {
        starSources.push(resolve(dirname(filePath), src.split(/[?#]/u, 1)[0] ?? src));
      } else {
        hasExternalWildcard = true;
      }
    }
  }

  return { hasExternalWildcard, names, starSources };
}

function collectStaticImportedBindings(ast) {
  const imports = [];
  for (const node of ast.body ?? []) {
    if (node.type === "ImportDeclaration" && typeof node.source?.value === "string") {
      const needed = [];
      for (const spec of node.specifiers ?? []) {
        if (spec.type === "ImportDefaultSpecifier") {
          needed.push("default");
        } else if (spec.type === "ImportSpecifier") {
          const name = spec.imported?.name ?? spec.imported?.value;
          if (typeof name === "string") needed.push(name);
        }
      }
      if (needed.length > 0) imports.push({ needed, source: node.source.value });
    } else if (
      node.type === "ExportNamedDeclaration" &&
      typeof node.source?.value === "string" &&
      Array.isArray(node.specifiers)
    ) {
      const needed = [];
      for (const spec of node.specifiers) {
        const name = spec.local?.name ?? spec.local?.value;
        if (typeof name === "string") needed.push(name);
      }
      if (needed.length > 0) imports.push({ needed, source: node.source.value });
    }
  }
  return imports;
}

const hashImportOverrides = new Map(
  Object.entries(packageJson.imports ?? {}).flatMap(([key, value]) => {
    if (!key.startsWith("#") || key.includes("*")) return [];
    const target = typeof value === "string" ? value : value?.default;
    if (typeof target !== "string") return [];
    return [[key, resolve(packageRoot, target)]];
  }),
);

function resolveDistHashTarget(specifier) {
  const subpath = specifier.slice(1).split(/[?#]/u, 1)[0] ?? "";
  const override = hashImportOverrides.get(`#${subpath}`);
  if (override !== undefined) return override;
  if (!subpath.endsWith(".js") || subpath.startsWith("/") || subpath.includes("\\")) {
    return undefined;
  }
  const segments = subpath.split("/");
  if (
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment === "node_modules" ||
        segment.includes("%"),
    )
  ) {
    return undefined;
  }
  const target = resolve(distSrcRoot, subpath);
  return isInsideDirectory(distSrcRoot, target) ? target : undefined;
}

if (existsSync(distRoot)) {
  const fileSpecifiers = new Map();
  const rawVendorExports = new Map();
  const pendingVendorChecks = [];

  for await (const path of walkJavaScriptFiles(distRoot)) {
    const relPath = relative(packageRoot, path).replaceAll("\\", "/");
    if (relPath.split("/").includes("node_modules")) {
      violations.push(`Forbidden node_modules path segment emitted under dist: ${relPath}`);
    }
    const source = await readFile(path, "utf8");
    const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, relPath);
    const specifiers = collectModuleSpecifiers(ast);
    fileSpecifiers.set(path, specifiers);

    if (isInsideDirectory(distVendorRoot, path)) {
      rawVendorExports.set(path, extractRawExportSummary(ast, path));
    }

    for (const specifier of specifiers) {
      if (specifier.startsWith("#compiled/")) {
        violations.push(`${relPath} contains banned #compiled/* import "${specifier}".`);
        continue;
      }
      if (specifier.startsWith("#")) {
        if (!relPath.startsWith("dist/src/self-modification/")) {
          violations.push(
            `${relPath} contains unexpected # import "${specifier}" outside dist/src/self-modification/.`,
          );
          continue;
        }
        const target = resolveDistHashTarget(specifier);
        if (target === undefined || !isExistingFile(target)) {
          violations.push(
            `${relPath} has invalid or unresolved # import "${specifier}"${target !== undefined ? ` -> ${relative(packageRoot, target).replaceAll("\\", "/")}` : ""}.`,
          );
        }
        continue;
      }
      if (specifier.startsWith(".")) {
        const cleanSpec = specifier.split(/[?#]/u, 1)[0] ?? specifier;
        const target = resolve(dirname(path), cleanSpec);
        if (!isExistingFile(target)) {
          violations.push(
            `${relPath} has unresolved relative import "${specifier}" -> ${relative(packageRoot, target).replaceAll("\\", "/")}.`,
          );
        }
        continue;
      }
      if (!isBareSpecifier(specifier)) continue;
      const dependency = parsePackageName(specifier);
      if (!allowedDistPackages.has(dependency)) {
        violations.push(
          `${relPath} imports "${specifier}", but "${dependency}" is not in package.json dependencies or peerDependencies.`,
        );
      }
    }

    if (relPath.startsWith("dist/src/")) {
      for (const { needed, source: importSource } of collectStaticImportedBindings(ast)) {
        if (!importSource.startsWith(".")) continue;
        const cleanSpec = importSource.split(/[?#]/u, 1)[0] ?? importSource;
        const target = resolve(dirname(path), cleanSpec);
        if (isInsideDirectory(distVendorRoot, target) && isExistingFile(target)) {
          pendingVendorChecks.push({ needed, relPath, target });
        }
      }
    }
  }

  const resolvedVendorExports = new Map();
  const resolveVendorExports = (filePath, activeStack = new Set()) => {
    const cached = resolvedVendorExports.get(filePath);
    if (cached !== undefined) return cached;
    if (activeStack.has(filePath)) {
      return { hasCycle: true, hasExternalWildcard: false, names: new Set() };
    }
    const raw = rawVendorExports.get(filePath);
    if (raw === undefined) {
      return { hasCycle: false, hasExternalWildcard: false, names: new Set() };
    }
    activeStack.add(filePath);
    const names = new Set(raw.names);
    let hasExternalWildcard = raw.hasExternalWildcard;
    let hasCycle = false;
    for (const starTarget of raw.starSources) {
      const child = resolveVendorExports(starTarget, activeStack);
      if (child.hasExternalWildcard) hasExternalWildcard = true;
      if (child.hasCycle) hasCycle = true;
      for (const name of child.names) {
        if (name !== "default") names.add(name);
      }
    }
    activeStack.delete(filePath);
    const result = { hasCycle, hasExternalWildcard, names };
    if (!hasCycle) resolvedVendorExports.set(filePath, result);
    return result;
  };

  for (const { needed, relPath, target } of pendingVendorChecks) {
    const exported = resolveVendorExports(target);
    if (exported.hasExternalWildcard) continue;
    const relToVendor = relative(distVendorRoot, target).replaceAll("\\", "/");
    for (const name of needed) {
      if (!exported.names.has(name)) {
        violations.push(
          `${relPath} imports "${name}" from dist/vendor/${relToVendor}, which does not export "${name}".`,
        );
      }
    }
  }

  const ZERO_ZOD_BROWSER_ENTRIES = ZERO_ZOD_BROWSER_ENTRY_STEMS.map((stem) => `${stem}.js`);
  const ZERO_VENDOR_BROWSER_ENTRIES = [
    ...ZERO_ZOD_BROWSER_ENTRIES,
    "public/experimental/agent/browser.js",
    "public/experimental/agent/storage/browser.js",
  ];

  const checkBrowserClosure = (entryRel, forbidZod) => {
    const entryPath = join(distSrcRoot, entryRel);
    if (!isExistingFile(entryPath)) {
      violations.push(`Expected browser entrypoint "${entryRel}" was not emitted under dist/src.`);
      return;
    }
    const visited = new Set();
    const queue = [entryPath];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file)) continue;
      const specifiers = fileSpecifiers.get(file);
      if (specifiers === undefined) continue;
      visited.add(file);
      const rel = relative(packageRoot, file).replaceAll("\\", "/");
      for (const specifier of specifiers) {
        if (specifier.startsWith("node:") || isBuiltin(specifier)) {
          violations.push(
            `Browser entrypoint "${entryRel}" reaches Node builtin "${specifier}" via ${rel}.`,
          );
          continue;
        }
        if (forbidZod && (specifier === "zod" || specifier.startsWith("zod/"))) {
          violations.push(
            `Browser entrypoint "${entryRel}" reaches Zod "${specifier}" via ${rel}.`,
          );
          continue;
        }
        let target;
        if (specifier.startsWith("#")) {
          target = resolveDistHashTarget(specifier);
        } else if (specifier.startsWith(".")) {
          const cleanSpec = specifier.split(/[?#]/u, 1)[0] ?? specifier;
          target = resolve(dirname(file), cleanSpec);
        }
        if (target !== undefined) {
          if (isInsideDirectory(distVendorRoot, target)) {
            const relToVendor = relative(distVendorRoot, target).replaceAll("\\", "/");
            violations.push(
              `Browser entrypoint "${entryRel}" reaches dist/vendor/${relToVendor} via ${rel}.`,
            );
            continue;
          }
          if (isExistingFile(target) && !visited.has(target)) queue.push(target);
        }
      }
    }
  };

  for (const entry of ZERO_VENDOR_BROWSER_ENTRIES) {
    checkBrowserClosure(entry, ZERO_ZOD_BROWSER_ENTRIES.includes(entry));
  }
}

if (violations.length > 0) {
  for (const violation of violations) {
    process.stderr.write(`${violation}\n`);
  }
  process.exit(1);
}

process.stdout.write("[eve:check-bin-runtime-dependencies] ok\n");

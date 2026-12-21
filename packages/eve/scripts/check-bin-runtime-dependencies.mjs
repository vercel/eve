import { existsSync, statSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectModuleSpecifiers,
  isBareSpecifier,
  loadRolldownParseAst,
  parsePackageName,
  ZERO_ZOD_BROWSER_ENTRY_STEMS,
} from "./rolldown.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const runtimeDependencies = new Set(Object.keys(packageJson.dependencies ?? {}));
const allowedDistPackages = new Set([
  ...runtimeDependencies,
  ...Object.keys(packageJson.peerDependencies ?? {}),
  packageJson.name,
]);
const binRoot = join(packageRoot, "bin");
const distRoot = join(packageRoot, "dist");
const distSrcRoot = join(distRoot, "src");
const distVendorRoot = join(distRoot, "vendor");
const { parseAst } = await loadRolldownParseAst();

async function* walkJavaScriptFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkJavaScriptFiles(path);
    } else if (entry.isFile() && /\.(?:c|m)?js$/.test(entry.name)) {
      yield path;
    }
  }
}

const violations = [];

for await (const path of walkJavaScriptFiles(binRoot)) {
  const source = await readFile(path, "utf8");
  const ast = parseAst(
    source,
    { astType: "ts", lang: "js", range: true, sourceType: "module" },
    relative(packageRoot, path),
  );

  for (const specifier of collectModuleSpecifiers(ast)) {
    if (!isBareSpecifier(specifier)) continue;
    const dependency = parsePackageName(specifier);
    if (!runtimeDependencies.has(dependency)) {
      violations.push(
        `${relative(packageRoot, path)} imports "${specifier}", but "${dependency}" is not declared in package.json dependencies.`,
      );
    }
  }
}

const vendorExportsCache = new Map();

function isExistingFile(filePath) {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function isInsideDirectory(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath).replaceAll("\\", "/");
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

function collectPatternNames(pattern, names) {
  if (pattern === null || pattern === undefined || typeof pattern !== "object") return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    names.add(pattern.name);
  } else if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties ?? []) {
      collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, names);
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements ?? []) {
      collectPatternNames(element, names);
    }
  } else if (pattern.type === "RestElement") {
    collectPatternNames(pattern.argument, names);
  } else if (pattern.type === "AssignmentPattern") {
    collectPatternNames(pattern.left, names);
  }
}

async function collectExportedBindings(filePath, activeStack = new Set()) {
  const cached = vendorExportsCache.get(filePath);
  if (cached !== undefined) return cached;
  if (activeStack.has(filePath)) {
    return { hasCycle: true, hasExternalWildcard: false, names: new Set() };
  }
  if (!isExistingFile(filePath)) {
    return { hasCycle: false, hasExternalWildcard: false, names: new Set() };
  }
  activeStack.add(filePath);
  const source = await readFile(filePath, "utf8");
  const relPath = relative(packageRoot, filePath).replaceAll("\\", "/");
  const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, relPath);
  const names = new Set();
  let hasExternalWildcard = false;
  let hasCycle = false;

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
          collectPatternNames(item.id, names);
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
        const target = resolve(dirname(filePath), src.split(/[?#]/u, 1)[0] ?? src);
        const child = await collectExportedBindings(target, activeStack);
        if (child.hasExternalWildcard) hasExternalWildcard = true;
        if (child.hasCycle) hasCycle = true;
        for (const name of child.names) {
          if (name !== "default") names.add(name);
        }
      } else {
        hasExternalWildcard = true;
      }
    }
  }

  activeStack.delete(filePath);
  const result = { hasCycle, hasExternalWildcard, names };
  if (!hasCycle) {
    vendorExportsCache.set(filePath, result);
  }
  return result;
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
  for await (const path of walkJavaScriptFiles(distRoot)) {
    const relPath = relative(packageRoot, path).replaceAll("\\", "/");
    if (relPath.split("/").includes("node_modules")) {
      violations.push(`Forbidden node_modules path segment emitted under dist: ${relPath}`);
    }
    const source = await readFile(path, "utf8");
    const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, relPath);
    for (const specifier of collectModuleSpecifiers(ast)) {
      if (specifier.startsWith("#compiled/")) {
        violations.push(`${relPath} contains banned #compiled/* import "${specifier}".`);
        continue;
      }
      if (specifier.startsWith("#")) {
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
        if (!isInsideDirectory(distVendorRoot, target) || !isExistingFile(target)) continue;
        const relToVendor = relative(distVendorRoot, target).replaceAll("\\", "/");
        const exported = await collectExportedBindings(target);
        if (exported.hasExternalWildcard) continue;
        for (const name of needed) {
          if (!exported.names.has(name)) {
            violations.push(
              `${relPath} imports "${name}" from dist/vendor/${relToVendor}, which does not export "${name}".`,
            );
          }
        }
      }
    }
  }

  const ZERO_ZOD_BROWSER_ENTRIES = ZERO_ZOD_BROWSER_ENTRY_STEMS.map((stem) => `${stem}.js`);
  const ZERO_VENDOR_BROWSER_ENTRIES = [
    ...ZERO_ZOD_BROWSER_ENTRIES,
    "public/experimental/agent/browser.js",
    "public/experimental/agent/storage/browser.js",
  ];

  const checkBrowserClosure = async (entryRel, forbidZod) => {
    const entryPath = join(distSrcRoot, entryRel);
    if (!existsSync(entryPath)) {
      violations.push(`Expected browser entrypoint "${entryRel}" was not emitted under dist/src.`);
      return;
    }
    const visited = new Set();
    const queue = [entryPath];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file) || !existsSync(file)) continue;
      visited.add(file);
      const source = await readFile(file, "utf8");
      const rel = relative(packageRoot, file).replaceAll("\\", "/");
      const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, rel);
      for (const specifier of collectModuleSpecifiers(ast)) {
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
          target = resolve(dirname(file), specifier);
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
    await checkBrowserClosure(entry, ZERO_ZOD_BROWSER_ENTRIES.includes(entry));
  }
}

if (violations.length > 0) {
  for (const violation of violations) {
    process.stderr.write(`${violation}\n`);
  }
  process.exit(1);
}

process.stdout.write("[eve:check-bin-runtime-dependencies] ok\n");

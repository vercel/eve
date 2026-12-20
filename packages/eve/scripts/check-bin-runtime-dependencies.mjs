import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadRolldownParseAst } from "./rolldown.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const runtimeDependencies = new Set(Object.keys(packageJson.dependencies ?? {}));
const allowedDistPackages = new Set([
  ...runtimeDependencies,
  ...Object.keys(packageJson.peerDependencies ?? {}),
  "@sveltejs/kit",
  packageJson.name,
]);
const binRoot = join(packageRoot, "bin");
const distRoot = join(packageRoot, "dist");
const distSrcRoot = join(distRoot, "src");
const distVendorRoot = join(distRoot, "vendor");
const { parseAst } = await loadRolldownParseAst();

function packageName(specifier) {
  if (specifier.startsWith("@")) {
    return specifier.split("/").slice(0, 2).join("/");
  }
  return specifier.split("/", 1)[0];
}

function isBarePackageImport(specifier) {
  return (
    specifier.length > 0 &&
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("#") &&
    !specifier.includes(":") &&
    !isBuiltin(specifier)
  );
}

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

function collectSpecifiers(ast) {
  const specifiers = [];
  for (const statement of ast.body ?? []) {
    if (
      (statement.type === "ImportDeclaration" ||
        statement.type === "ExportAllDeclaration" ||
        statement.type === "ExportNamedDeclaration") &&
      typeof statement.source?.value === "string"
    ) {
      specifiers.push(statement.source.value);
    }
  }
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (
      node.type === "ImportExpression" &&
      node.source?.type === "Literal" &&
      typeof node.source.value === "string"
    ) {
      specifiers.push(node.source.value);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      visit(value);
    }
  };
  visit(ast.body ?? []);
  return specifiers;
}

const violations = [];

for await (const path of walkJavaScriptFiles(binRoot)) {
  const source = await readFile(path, "utf8");
  const ast = parseAst(
    source,
    { astType: "ts", lang: "js", range: true, sourceType: "module" },
    relative(packageRoot, path),
  );

  for (const specifier of collectSpecifiers(ast)) {
    if (!isBarePackageImport(specifier)) continue;
    const dependency = packageName(specifier);
    if (!runtimeDependencies.has(dependency)) {
      violations.push(
        `${relative(packageRoot, path)} imports "${specifier}", but "${dependency}" is not declared in package.json dependencies.`,
      );
    }
  }
}

if (existsSync(distRoot)) {
  for await (const path of walkJavaScriptFiles(distRoot)) {
    const relPath = relative(packageRoot, path).replaceAll("\\", "/");
    if (relPath.split("/").includes("node_modules")) {
      violations.push(`Forbidden node_modules path segment emitted under dist: ${relPath}`);
    }
    const source = await readFile(path, "utf8");
    const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, relPath);
    for (const specifier of collectSpecifiers(ast)) {
      if (specifier.startsWith("#compiled/")) {
        violations.push(`${relPath} contains banned #compiled/* import "${specifier}".`);
        continue;
      }
      if (specifier.startsWith(".")) {
        const cleanSpec = specifier.split(/[?#]/u, 1)[0] ?? specifier;
        const target = resolve(dirname(path), cleanSpec);
        if (!existsSync(target)) {
          violations.push(
            `${relPath} has unresolved relative import "${specifier}" -> ${relative(packageRoot, target).replaceAll("\\", "/")}.`,
          );
        }
        continue;
      }
      if (!isBarePackageImport(specifier)) continue;
      const dependency = packageName(specifier);
      if (!allowedDistPackages.has(dependency)) {
        violations.push(
          `${relPath} imports "${specifier}", but "${dependency}" is not in package.json dependencies or peerDependencies.`,
        );
      }
    }
  }

  const ZERO_ZOD_BROWSER_ENTRIES = [
    "client/index.js",
    "client/errors.js",
    "public/react/index.js",
    "public/vue/index.js",
    "public/svelte/index.js",
    "public/solid/index.js",
  ];
  const ZERO_VENDOR_BROWSER_ENTRIES = [
    ...ZERO_ZOD_BROWSER_ENTRIES,
    "public/experimental/agent/browser.js",
    "public/experimental/agent/storage/browser.js",
  ];

  const checkBrowserClosure = async (entryRel, forbidZod) => {
    const entryPath = join(distSrcRoot, entryRel);
    if (!existsSync(entryPath)) return;
    const visited = new Set();
    const queue = [entryPath];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file) || !existsSync(file)) continue;
      visited.add(file);
      const source = await readFile(file, "utf8");
      const rel = relative(packageRoot, file).replaceAll("\\", "/");
      const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, rel);
      for (const specifier of collectSpecifiers(ast)) {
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
          target = join(distSrcRoot, specifier.slice(1));
        } else if (specifier.startsWith(".")) {
          target = resolve(dirname(file), specifier);
        }
        if (target !== undefined) {
          const relToVendor = relative(distVendorRoot, target).replaceAll("\\", "/");
          if (!relToVendor.startsWith("..")) {
            violations.push(
              `Browser entrypoint "${entryRel}" reaches dist/vendor/${relToVendor} via ${rel}.`,
            );
            continue;
          }
          if (!visited.has(target)) queue.push(target);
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

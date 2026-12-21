import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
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
      if (!isBareSpecifier(specifier)) continue;
      const dependency = parsePackageName(specifier);
      if (!allowedDistPackages.has(dependency)) {
        violations.push(
          `${relPath} imports "${specifier}", but "${dependency}" is not in package.json dependencies or peerDependencies.`,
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

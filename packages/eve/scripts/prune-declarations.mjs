import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, realpath, rm } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { loadRolldownParseAst } from "./rolldown.mjs";

const RESOLUTIONS = [
  ["--module", "nodenext", "--moduleResolution", "nodenext"],
  ["--module", "preserve", "--moduleResolution", "bundler"],
];

const CHECK = [
  "--ignoreConfig",
  "--noEmit",
  "--skipLibCheck",
  "false",
  "--listFiles",
  "--types",
  "",
];

const require = createRequire(import.meta.url);
const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
const packageRoot = await realpath(resolve(process.argv[2] ?? ".package"));
const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const targets = (value) =>
  typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(targets);
const DECLARATION = /\.d\.[cm]?ts$/u;
for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
  if (subpath.startsWith("./internal/compiled/")) continue;
  const subpathTargets = targets(value);
  if (
    subpathTargets.some((target) => /\.[cm]?js$/u.test(target)) &&
    !subpathTargets.some((target) => DECLARATION.test(target))
  ) {
    throw new Error(`The "${subpath}" export has no declaration target.`);
  }
}
const exported = targets([manifest.exports, manifest.types])
  .filter((target) => DECLARATION.test(target))
  .map((target) => resolve(packageRoot, target));

const templatesDirectory = resolve(import.meta.dirname, "..", "..", "..", "apps", "templates");
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".next",
  ".nuxt",
  ".output",
  ".eve",
  ".vercel",
]);
const SOURCE_FILE = /\.(?:[cm]?ts|tsx)$/u;
const DIST_IMPORT = /node_modules\/eve\/(dist\/[^"'`\s]+?)\.js["'`]/gu;
const sourceFiles = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path);
      return entry.isFile() && SOURCE_FILE.test(entry.name) ? [path] : [];
    }),
  );
  return nested.flat();
};
const templateImported = [];
for (const file of await sourceFiles(templatesDirectory)) {
  for (const [, target] of (await readFile(file, "utf8")).matchAll(DIST_IMPORT)) {
    const declaration = resolve(packageRoot, `${target}.d.ts`);
    if (!existsSync(declaration)) {
      throw new Error(`${file} imports eve/${target}.js, which has no declaration to keep.`);
    }
    templateImported.push(declaration);
  }
}

const roots = [...new Set([...exported, ...templateImported])];

const execFileAsync = promisify(execFile);
const results = await Promise.allSettled(
  RESOLUTIONS.map((resolution) =>
    execFileAsync(process.execPath, [tsc, ...CHECK, ...resolution, ...roots], {
      cwd: packageRoot,
      maxBuffer: 64 * 1024 * 1024,
    }).catch((error) => {
      const errors = String(error.stdout)
        .split(/\r?\n/u)
        .filter((line) => line.includes(" TS"));
      throw new Error(
        `eve's declarations do not typecheck:\n${errors.join("\n") || error.message}`,
      );
    }),
  ),
);
for (const result of results) {
  if (result.status === "rejected") throw result.reason;
}
const reachable = new Set();
for (const result of results) {
  for (const file of result.value.stdout.split(/\r?\n/u)) {
    if (file !== "") reachable.add(resolve(file));
  }
}
const missing = roots.filter((root) => !reachable.has(root));
if (missing.length > 0) throw new Error(`tsc did not list the root ${missing.join(", ")}.`);

const dist = join(packageRoot, "dist");
const allDeclarations = (await readdir(dist, { recursive: true }))
  .filter((file) => file.endsWith(".d.ts"))
  .map((file) => join(dist, file));
const unreachable = allDeclarations.filter((file) => !reachable.has(file));
await Promise.all(unreachable.map((file) => rm(file)));

const { parseAst } = await loadRolldownParseAst();
const surviving = allDeclarations.filter((file) => reachable.has(file));
const allowedDeclarationPackages = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
  manifest.name,
]);

function extractPackageName(specifier) {
  if (specifier.startsWith("@")) {
    return specifier.split("/").slice(0, 2).join("/");
  }
  return specifier.split("/", 1)[0];
}

function collectAstSpecifiers(node, specs) {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectAstSpecifiers(item, specs);
    return;
  }
  if (
    (node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ExportNamedDeclaration") &&
    typeof node.source?.value === "string"
  ) {
    specs.push(node.source.value);
  } else if (node.type === "TSImportType") {
    const literal = node.argument?.literal?.value ?? node.argument?.value ?? node.source?.value;
    if (typeof literal === "string") {
      specs.push(literal);
    }
  } else if (
    node.type === "TSExternalModuleReference" &&
    typeof node.expression?.value === "string"
  ) {
    specs.push(node.expression.value);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    collectAstSpecifiers(value, specs);
  }
}

function extractDeclarationSpecifiers(source, filePath) {
  const ast = parseAst(source, { astType: "ts", lang: "dts", sourceType: "module" }, filePath);
  const specs = [];
  collectAstSpecifiers(ast.body ?? [], specs);
  return specs;
}

const declarationLeaks = [];
for (const file of surviving) {
  const rel = relative(packageRoot, file).replaceAll("\\", "/");
  const source = await readFile(file, "utf8");
  for (const specifier of extractDeclarationSpecifiers(source, rel)) {
    if (
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.startsWith("#") ||
      isBuiltin(specifier)
    ) {
      if (specifier.startsWith("#compiled/")) {
        declarationLeaks.push(`${rel} imports banned #compiled/* specifier "${specifier}".`);
      }
      continue;
    }
    const pkg = extractPackageName(specifier);
    if (!allowedDeclarationPackages.has(pkg)) {
      declarationLeaks.push(
        `${rel} leaks vendored or undeclared package "${specifier}" (package "${pkg}").`,
      );
    }
  }
}

const distSrc = join(dist, "src");
const BROWSER_DTS_ENTRIES = [
  "client/index.d.ts",
  "client/errors.d.ts",
  "public/react/index.d.ts",
  "public/vue/index.d.ts",
  "public/svelte/index.d.ts",
  "public/solid/index.d.ts",
];

for (const entryRel of BROWSER_DTS_ENTRIES) {
  const entryPath = join(distSrc, entryRel);
  if (!existsSync(entryPath)) continue;
  const visited = new Set();
  const queue = [entryPath];
  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file) || !existsSync(file)) continue;
    visited.add(file);
    const source = await readFile(file, "utf8");
    const rel = relative(packageRoot, file).replaceAll("\\", "/");
    for (const specifier of extractDeclarationSpecifiers(source, rel)) {
      if (specifier === "zod" || specifier.startsWith("zod/")) {
        declarationLeaks.push(
          `Browser declaration entrypoint "${entryRel}" reaches "${specifier}" via ${rel}.`,
        );
        continue;
      }
      let target;
      if (specifier.startsWith("#")) {
        target = join(distSrc, specifier.slice(1).replace(/\.js$/u, ".d.ts"));
      } else if (specifier.startsWith(".")) {
        target = resolve(dirname(file), specifier.replace(/\.js$/u, ".d.ts"));
      }
      if (target !== undefined && !visited.has(target)) {
        queue.push(target);
      }
    }
  }
}

if (declarationLeaks.length > 0) {
  throw new Error(
    `Declaration boundary check failed:\n${declarationLeaks.map((line) => `  - ${line}`).join("\n")}`,
  );
}

console.log(
  `Removed ${unreachable.length} declarations that no export or template import reaches.`,
);

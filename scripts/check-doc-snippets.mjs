#!/usr/bin/env node
/**
 * Validates the `eve` imports in every ```ts / ```tsx / ```typescript block
 * under docs/: each `from "eve..."` / `import("eve...")` specifier must be a
 * subpath in packages/eve/package.json#exports, and each name a static import
 * takes must be an export of that entry. Snippets are often intentional
 * fragments, so this checks imports instead of typechecking whole blocks. Run
 * eve's build first to materialize generated extension sources.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  docsMarkdownFiles,
  docsRoot,
  finishDocsCheck,
  loadTypeScript,
  readJson,
  repoRoot,
} from "./lib/maintenance.mjs";

const ts = loadTypeScript();
const pkg = readJson(join(repoRoot, "packages/eve/package.json"));
const specifierFor = (key) => (key === "." ? "eve" : `eve/${key.slice(2)}`);

const validSpecifiers = new Set(
  Object.keys(pkg.exports ?? {})
    .filter((key) => key !== "./package.json")
    .map(specifierFor),
);
const entries = new Map();
for (const [key, value] of Object.entries(pkg.exports ?? {})) {
  const declaration = typeof value === "object" ? value.types : value;
  if (typeof declaration !== "string" || !declaration.endsWith(".d.ts")) continue;
  const source = resolve(repoRoot, "packages/eve", declaration.replace(/^\.\/dist\//u, ""));
  const implementation = source.replace(/\.d\.ts$/u, ".ts");
  entries.set(specifierFor(key), existsSync(implementation) ? implementation : source);
}

const program = ts.createProgram([...entries.values()], {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
  customConditions: ["eve-source"],
  noEmit: true,
  skipLibCheck: true,
});
const checker = program.getTypeChecker();
const exportedNames = new Map();
for (const [entry, source] of entries) {
  const file = program.getSourceFile(source);
  if (file === undefined) throw new Error(`Build eve before checking docs: missing ${source}`);
  const symbol = checker.getSymbolAtLocation(file);
  const names = symbol === undefined ? [] : checker.getExportsOfModule(symbol);
  exportedNames.set(entry, new Set(names.map((name) => name.name)));
}

function importedNames(statement) {
  const clause = statement.importClause;
  const names = clause?.name === undefined ? [] : ["default"];
  if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
    for (const element of clause.namedBindings.elements)
      names.push((element.propertyName ?? element.name).text);
  }
  return names;
}

const fenceRe = /```(ts|tsx|typescript)\b[^\n]*\n([\s\S]*?)```/g;
const specRe = /(?:from|import|export\s+\*\s+from)\s*\(?\s*["']([^"']+)["']/g;
const failures = [];
let blockCount = 0;
let specCount = 0;

for (const file of docsMarkdownFiles()) {
  for (const [, , code] of readFileSync(join(docsRoot, file), "utf8").matchAll(fenceRe)) {
    blockCount += 1;
    const parsed = ts.createSourceFile(
      "snippet.tsx",
      code,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    for (const statement of parsed.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
        continue;
      const spec = statement.moduleSpecifier.text;
      const names = exportedNames.get(spec);
      if (names === undefined) continue;
      for (const name of importedNames(statement)) {
        if (!names.has(name))
          failures.push({ file, issue: `\`${spec}\` does not export \`${name}\`` });
      }
    }
    for (const [, spec] of code.matchAll(specRe)) {
      if (spec !== "eve" && !spec.startsWith("eve/")) continue;
      specCount += 1;
      if (!validSpecifiers.has(spec)) {
        failures.push({
          file,
          issue: `imports \`${spec}\`, which is not an exported subpath of \`eve\``,
        });
      }
    }
  }
}

finishDocsCheck(
  "docs:snippets",
  failures,
  `${specCount} eve import path${specCount === 1 ? "" : "s"} across ${blockCount} code blocks resolve, with valid imported names.`,
  "Valid `eve` subpaths come from packages/eve/package.json#exports. Fix the import or add the export.\n",
);

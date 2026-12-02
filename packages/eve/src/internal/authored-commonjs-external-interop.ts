import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { PluginContext } from "rolldown";

import { hasEsmModuleSyntaxWithRolldown } from "#internal/bundler/rolldown.js";

type ParsedProgram = ReturnType<PluginContext["parse"]>;
type ProgramStatement = ParsedProgram["body"][number];
type ParsedImportDeclaration = Extract<ProgramStatement, { type: "ImportDeclaration" }>;

interface ImportRewriteCandidate {
  readonly source: string;
  readonly statement: ParsedImportDeclaration;
  readonly targetPath: string;
}

export async function rewriteCommonJsExternalImports(input: {
  readonly chunkImports: readonly string[];
  readonly code: string;
  readonly commonJsByFilePath: Map<string, boolean>;
  readonly externalImportTargets: ReadonlyMap<string, string>;
  readonly parse: (source: string) => ParsedProgram;
}): Promise<{ readonly code: string; readonly map: null } | null> {
  if (input.externalImportTargets.size === 0) return null;
  if (!input.chunkImports.some((specifier) => input.externalImportTargets.has(specifier))) {
    return null;
  }

  const program = input.parse(input.code);
  const candidates = collectImportRewriteCandidates(program.body, input.externalImportTargets);
  if (candidates.length === 0) return null;

  const rewrites: ImportRewriteCandidate[] = [];
  for (const candidate of candidates) {
    if (await isCommonJsModuleFile(candidate.targetPath, input.commonJsByFilePath)) {
      rewrites.push(candidate);
    }
  }
  if (rewrites.length === 0) return null;

  const prefix = allocateCollisionFreePrefix(input.code);
  const namespaceHelperName = `${prefix}Namespace`;
  let bindingCounter = 0;
  const nextBinding = () => `${prefix}${bindingCounter++}`;
  let usesNamespaceHelper = false;

  let cursor = 0;
  let updated = "";
  for (const { source, statement } of rewrites) {
    const trailingNewlines = "\n".repeat(
      countNewlines(input.code.slice(statement.start, statement.end)),
    );
    const rewritten = rewriteImportDeclaration({
      namespaceHelperName,
      nextBinding,
      source,
      statement,
    });
    if (rewritten.usesNamespaceHelper) {
      usesNamespaceHelper = true;
    }
    updated += input.code.slice(cursor, statement.start);
    updated += `${rewritten.code}${trailingNewlines}`;
    cursor = statement.end;
  }
  updated += input.code.slice(cursor);
  if (usesNamespaceHelper) {
    updated += `\n${createCommonJsNamespaceHelper(namespaceHelperName)}\n`;
  }
  return { code: updated, map: null };
}

function collectImportRewriteCandidates(
  statements: readonly ProgramStatement[],
  externalImportTargets: ReadonlyMap<string, string>,
): ImportRewriteCandidate[] {
  const candidates: ImportRewriteCandidate[] = [];
  for (const statement of statements) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.phase !== null ||
      statement.attributes.length > 0
    ) {
      continue;
    }
    const source = statement.source.value;
    const targetPath = externalImportTargets.get(source);
    if (
      targetPath !== undefined &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === "ImportSpecifier" || specifier.type === "ImportNamespaceSpecifier",
      )
    ) {
      candidates.push({ source, statement, targetPath });
    }
  }
  return candidates;
}

function rewriteImportDeclaration(input: {
  readonly namespaceHelperName: string;
  readonly nextBinding: () => string;
  readonly source: string;
  readonly statement: ParsedImportDeclaration;
}): { readonly code: string; readonly usesNamespaceHelper: boolean } {
  const { namespaceHelperName, nextBinding, source, statement } = input;
  let defaultLocalName: string | undefined;
  let namespaceLocalName: string | undefined;
  const defaultAliases: string[] = [];
  const propertyBindings: string[] = [];

  for (const specifier of statement.specifiers) {
    if (specifier.type === "ImportDefaultSpecifier") {
      defaultLocalName = specifier.local.name;
    } else if (specifier.type === "ImportNamespaceSpecifier") {
      namespaceLocalName = specifier.local.name;
    } else {
      const importedName =
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value;
      if (importedName === "default") {
        defaultAliases.push(specifier.local.name);
      } else {
        propertyBindings.push(`${JSON.stringify(importedName)}: ${specifier.local.name}`);
      }
    }
  }

  const defaultId = defaultLocalName ?? nextBinding();
  const parts = [`import ${defaultId} from ${JSON.stringify(source)};`];
  const usesNamespaceHelper = namespaceLocalName !== undefined;
  if (namespaceLocalName !== undefined) {
    parts.push(`const ${namespaceLocalName} = ${namespaceHelperName}(${defaultId});`);
  }
  for (const alias of defaultAliases) {
    parts.push(`const ${alias} = ${defaultId};`);
  }
  if (propertyBindings.length > 0) {
    parts.push(`const { ${propertyBindings.join(", ")} } = ${defaultId} ?? {};`);
  }
  return { code: parts.join(" "), usesNamespaceHelper };
}

function allocateCollisionFreePrefix(code: string): string {
  let prefix = "__eveCjs";
  while (code.includes(prefix)) {
    prefix = `_${prefix}`;
  }
  return prefix;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function createCommonJsNamespaceHelper(helperName: string): string {
  return [
    `function ${helperName}(mod) {`,
    '  const isObject = (typeof mod === "object" && mod !== null) || typeof mod === "function";',
    "  const ns = Object.create(isObject ? Object.getPrototypeOf(mod) : null);",
    '  Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" });',
    '  Object.defineProperty(ns, "default", { enumerable: true, value: mod });',
    "  if (isObject) {",
    "    for (const key of Object.getOwnPropertyNames(mod)) {",
    '      if (key !== "default" && !Object.prototype.hasOwnProperty.call(ns, key)) {',
    "        const desc = Object.getOwnPropertyDescriptor(mod, key);",
    "        Object.defineProperty(ns, key, {",
    "          enumerable: desc === undefined || desc.enumerable,",
    "          get: () => mod[key],",
    "        });",
    "      }",
    "    }",
    "  }",
    "  return ns;",
    "}",
  ].join("\n");
}

async function isCommonJsModuleFile(
  filePath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cleanPath = stripFileQuery(
    filePath.startsWith("file:") ? fileURLToPath(filePath) : filePath,
  );
  const cached = cache.get(cleanPath);
  if (cached !== undefined) return cached;
  const result = await detectCommonJsModuleFile(cleanPath);
  cache.set(cleanPath, result);
  return result;
}

async function detectCommonJsModuleFile(cleanPath: string): Promise<boolean> {
  const extension = extname(cleanPath).toLowerCase();
  if (extension === ".cjs" || extension === ".cts") return true;
  if (
    extension === ".mjs" ||
    extension === ".mts" ||
    extension === ".json" ||
    extension === ".wasm" ||
    extension === ".node"
  ) {
    return false;
  }

  const packageType = nearestPackageType(cleanPath);
  if (packageType === "module") return false;
  if (packageType === "commonjs") return true;

  let source: string;
  try {
    source = readFileSync(cleanPath, "utf8");
  } catch {
    return false;
  }
  return !(await hasEsmModuleSyntaxWithRolldown(cleanPath, source));
}

function nearestPackageType(filePath: string): "commonjs" | "module" | undefined {
  let directory = dirname(toCanonicalPath(filePath));
  while (true) {
    if (basename(directory) === "node_modules") return undefined;
    const manifestPath = join(directory, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { type?: unknown };
        if (manifest.type === "module" || manifest.type === "commonjs") {
          return manifest.type;
        }
      } catch {}
      return undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function stripFileQuery(filePath: string): string {
  return filePath.split(/[?#]/u, 1)[0] ?? filePath;
}

function toCanonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

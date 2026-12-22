import { createRequire, isBuiltin } from "node:module";

let rolldownPromise;
let rolldownParseAstPromise;

export const ZERO_ZOD_BROWSER_ENTRY_STEMS = [
  "client/index",
  "client/errors",
  "public/react/index",
  "public/vue/index",
  "public/svelte/index",
  "public/solid/index",
];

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

export function isBareSpecifier(specifier) {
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

export function staticStringLiteralValue(node) {
  if (node === null || node === undefined || typeof node !== "object") return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const value = node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

export function walkAst(node, visitor) {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor);
    return;
  }
  visitor(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    walkAst(value, visitor);
  }
}

export function collectModuleSpecifiers(ast, options = {}) {
  const { includeDynamic = true, includeTypes = false } = options;
  const specifiers = [];
  walkAst(ast.body ?? [], (node) => {
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ExportNamedDeclaration") &&
      typeof node.source?.value === "string"
    ) {
      specifiers.push(node.source.value);
    } else if (includeDynamic && node.type === "ImportExpression") {
      const value = staticStringLiteralValue(node.source);
      if (value !== undefined) specifiers.push(value);
    } else if (includeTypes && node.type === "TSImportType") {
      const value = node.argument?.literal?.value ?? node.argument?.value ?? node.source?.value;
      if (typeof value === "string") specifiers.push(value);
    } else if (
      includeTypes &&
      node.type === "TSExternalModuleReference" &&
      typeof node.expression?.value === "string"
    ) {
      specifiers.push(node.expression.value);
    }
  });
  return specifiers;
}

export function resolveRolldownVersion() {
  const packageJson = createRequire(import.meta.url)("rolldown/package.json");
  if (typeof packageJson.version !== "string") {
    throw new Error("eve's Rolldown package does not declare a version.");
  }
  return packageJson.version;
}

export async function loadRolldown() {
  rolldownPromise ??= import("rolldown");
  return await rolldownPromise;
}

export async function loadRolldownParseAst() {
  rolldownParseAstPromise ??= import("rolldown/parseAst");
  return await rolldownParseAstPromise;
}

export async function buildWithRolldown(options) {
  assertCustomRolldownConditionNames(options);
  const { build } = await loadRolldown();
  return await build(options);
}

const ROLLDOWN_STANDARD_CONDITION_NAMES = new Set([
  "browser",
  "default",
  "import",
  "node",
  "require",
]);

function assertCustomRolldownConditionNames(options) {
  for (const conditionName of options.resolve?.conditionNames ?? []) {
    if (ROLLDOWN_STANDARD_CONDITION_NAMES.has(conditionName)) {
      throw new Error(
        `Rolldown resolves the standard condition ${JSON.stringify(conditionName)} per import edge; conditionNames may contain only eve-specific additions.`,
      );
    }
  }
}

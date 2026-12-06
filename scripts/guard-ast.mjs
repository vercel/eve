import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const extractorRequire = createRequire(require.resolve("@microsoft/api-extractor/package.json"));

/** @type {import("typescript")} */
export const ts = extractorRequire("typescript");

/**
 * @param {string} path
 * @returns {import("typescript").ScriptKind}
 */
export function scriptKind(path) {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * @param {import("typescript").SourceFile} sourceFile
 * @param {import("typescript").Node} node
 */
export function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * @param {import("typescript").Expression} expr
 * @returns {import("typescript").Expression}
 */
export function unwrapParens(expr) {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Shared cache of parsed TypeScript `SourceFile`s keyed by absolute path.
 * Reused across `public-exports.mjs`, `comment-policy.mjs`, and `guard-invariants.mjs`
 * so each file is parsed at most once per guard run.
 */
export function createSourceFileCache() {
  /** @type {Map<string, import("typescript").SourceFile>} */
  const files = new Map();
  /** @type {WeakMap<import("typescript").SourceFile, ReturnType<typeof extractImportsUncached>>} */
  const importsByFile = new WeakMap();

  return {
    files,
    /**
     * @param {string} absPath
     * @param {string} content
     * @returns {import("typescript").SourceFile}
     */
    getOrParse(absPath, content) {
      const cached = files.get(absPath);
      if (cached !== undefined && cached.text === content) return cached;
      const sf = ts.createSourceFile(
        absPath,
        content,
        ts.ScriptTarget.Latest,
        true,
        scriptKind(absPath),
      );
      files.set(absPath, sf);
      return sf;
    },
    /**
     * @param {string} absPath
     * @returns {import("typescript").SourceFile | undefined}
     */
    get(absPath) {
      return files.get(absPath);
    },
    /**
     * @param {import("typescript").SourceFile} sourceFile
     */
    getImports(sourceFile) {
      let cached = importsByFile.get(sourceFile);
      if (cached === undefined) {
        cached = extractImportsUncached(sourceFile);
        importsByFile.set(sourceFile, cached);
      }
      return cached;
    },
    /**
     * Creates a `ts.CompilerHost` that reads from and populates this cache.
     *
     * @param {import("typescript").CompilerOptions} options
     * @returns {import("typescript").CompilerHost}
     */
    createCompilerHost(options) {
      const host = ts.createCompilerHost(options);
      const originalGetSourceFile = host.getSourceFile.bind(host);
      host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNew) => {
        if (!shouldCreateNew) {
          const cached = files.get(fileName);
          if (cached !== undefined) return cached;
        }
        const sf = originalGetSourceFile(
          fileName,
          languageVersionOrOptions,
          onError,
          shouldCreateNew,
        );
        if (sf !== undefined) files.set(fileName, sf);
        return sf;
      };
      return host;
    },
  };
}

/**
 * @typedef {{
 *   specifier: string;
 *   node: import("typescript").Node;
 *   statement: import("typescript").Node;
 *   kind: "import" | "export" | "dynamic-import" | "require" | "import-type" | "import-equals";
 *   isTypeOnly: boolean;
 * }} ExtractedImport
 */

/**
 * Extracts every static, dynamic, require, export-from, import-equals, and
 * `import("...")` type specifier from a `SourceFile` in a single AST pass.
 *
 * @param {import("typescript").SourceFile} sourceFile
 * @returns {{ imports: ExtractedImport[]; nonLiteralDynamicImports: import("typescript").CallExpression[] }}
 */
function extractImportsUncached(sourceFile) {
  /** @type {ExtractedImport[]} */
  const imports = [];
  /** @type {import("typescript").CallExpression[]} */
  const nonLiteralDynamicImports = [];

  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const clause = node.importClause;
        const allNamedTypeOnly =
          clause !== undefined &&
          clause.name === undefined &&
          clause.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly);
        imports.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          statement: node,
          kind: "import",
          isTypeOnly: Boolean(clause?.isTypeOnly) || allNamedTypeOnly,
        });
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const allNamedTypeOnly =
          node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly);
        imports.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          statement: node,
          kind: "export",
          isTypeOnly: node.isTypeOnly || allNamedTypeOnly,
        });
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      imports.push({
        specifier: node.moduleReference.expression.text,
        node: node.moduleReference.expression,
        statement: node,
        kind: "import-equals",
        isTypeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      imports.push({
        specifier: node.argument.literal.text,
        node: node.argument.literal,
        statement: node,
        kind: "import-type",
        isTypeOnly: true,
      });
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) {
          imports.push({
            specifier: arg.text,
            node: arg,
            statement: node,
            kind: "dynamic-import",
            isTypeOnly: false,
          });
        } else {
          nonLiteralDynamicImports.push(node);
        }
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        imports.push({
          specifier: node.arguments[0].text,
          node: node.arguments[0],
          statement: node,
          kind: "require",
          isTypeOnly: false,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { imports, nonLiteralDynamicImports };
}

/**
 * Extracts imports from a `SourceFile` without caching (useful in unit tests).
 *
 * @param {import("typescript").SourceFile} sourceFile
 */
export function extractImports(sourceFile) {
  return extractImportsUncached(sourceFile);
}

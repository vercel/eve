import * as ts from "typescript/ast";
import { JsxEmit, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/sync";

const RELEASE_BATCH = 256;

/** @param {string} path */
export function scriptKind(path) {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * @param {import("typescript/ast").SourceFile} sourceFile
 * @param {import("typescript/ast").Node} node
 */
export function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * @param {import("typescript/ast").Expression} expr
 * @returns {import("typescript/ast").Expression}
 */
export function unwrapParens(expr) {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Parses detached source files through `api`, releasing their remote copies in
 * batches. The returned ASTs stay readable after release; the last partial batch
 * is released when `api` closes.
 *
 * @param {import("typescript/sync").API} api
 */
export function createParser(api) {
  /** @type {import("typescript/sync").RetainedSourceFile[]} */
  let leases = [];
  /**
   * @param {string} fileName
   * @param {string} content
   * @param {import("typescript/ast").ScriptKind} [kind]
   * @returns {import("typescript/ast").SourceFile}
   */
  return (fileName, content, kind = scriptKind(fileName)) => {
    const lease = api.createSourceFile(fileName, content, { scriptKind: kind });
    leases.push(lease);
    if (leases.length >= RELEASE_BATCH) {
      api.batch(...leases.map((retained) => retained.dispose.gen()));
      leases = [];
    }
    return lease.sourceFile;
  };
}

/** @param {string} path */
const normKey = (path) => (path.includes("\\") ? path.replace(/\\/g, "/") : path);

/**
 * Shared cache of parsed TypeScript `SourceFile`s keyed by normalized absolute path,
 * so each file is parsed at most once per guard run.
 *
 * @param {import("typescript/sync").API} api
 */
export function createSourceFileCache(api) {
  const parse = createParser(api);
  /** @type {Map<string, import("typescript/ast").SourceFile>} */
  const files = new Map();
  /** @type {WeakMap<import("typescript/ast").SourceFile, ReturnType<typeof extractImportsUncached>>} */
  const importsByFile = new WeakMap();

  const cache = {
    /**
     * @param {string} absPath
     * @param {string} content
     * @returns {import("typescript/ast").SourceFile}
     */
    getOrParse(absPath, content) {
      const key = normKey(absPath);
      const cached = files.get(key);
      if (cached !== undefined && cached.text === content) return cached;
      const sf = parse(absPath, content);
      files.set(key, sf);
      return sf;
    },
    /**
     * @param {string} absPath
     * @returns {import("typescript/ast").SourceFile | undefined}
     */
    get(absPath) {
      return files.get(normKey(absPath));
    },
    /** @param {import("typescript/ast").SourceFile} sourceFile */
    getImports(sourceFile) {
      let cached = importsByFile.get(sourceFile);
      if (cached === undefined) {
        cached = extractImportsUncached(sourceFile);
        importsByFile.set(sourceFile, cached);
      }
      return cached;
    },
    /**
     * Creates a lazy per-file view backed by this cache.
     *
     * @param {string} posix
     * @param {string} absPath
     * @param {string} content
     */
    createFile(posix, absPath, content) {
      /** @type {import("typescript/ast").SourceFile | undefined} */
      let ast;
      return {
        posix,
        content,
        getAst() {
          if (ast === undefined) ast = cache.getOrParse(absPath, content);
          return ast;
        },
        getImports() {
          return cache.getImports(this.getAst());
        },
      };
    },
  };
  return cache;
}

/**
 * Builds a TypeScript `Program` with shared default compiler options. Dispose it
 * when done.
 *
 * @param {import("typescript/sync").API} api
 * @param {string[]} rootFiles
 * @param {{ bundler?: boolean }} [options]
 */
export function createTsProgram(api, rootFiles, { bundler = false } = {}) {
  return api.createProgram(rootFiles, {
    module: bundler ? ModuleKind.ESNext : ModuleKind.NodeNext,
    moduleResolution: bundler ? ModuleResolutionKind.Bundler : ModuleResolutionKind.NodeNext,
    target: ScriptTarget.ES2022,
    jsx: JsxEmit.Preserve,
    customConditions: ["eve-source"],
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    noEmit: true,
    skipLibCheck: true,
  });
}

/**
 * Resolves a symbol's declaration handles to their AST nodes.
 *
 * @param {import("typescript/sync").Symbol | undefined} symbol
 * @returns {import("typescript/ast").Declaration[]}
 */
export function declarationsOf(symbol) {
  /** @type {import("typescript/ast").Declaration[]} */
  const nodes = [];
  for (const handle of symbol?.declarations ?? []) {
    const node = handle.resolve();
    if (node !== undefined) nodes.push(node);
  }
  return nodes;
}

/**
 * @typedef {{
 *   specifier: string;
 *   node: import("typescript/ast").Node;
 *   statement: import("typescript/ast").Node;
 *   kind: "import" | "export" | "dynamic-import" | "require" | "import-type" | "import-equals";
 *   isTypeOnly: boolean;
 * }} ExtractedImport
 */

/**
 * Extracts every static, dynamic, require, export-from, import-equals, and
 * `import("...")` type specifier from a `SourceFile` in a single AST pass.
 *
 * Under `verbatimModuleSyntax`, only statement-level `import type` / `export type`
 * declarations are guaranteed erased; inline `import { type X }` still loads the module.
 *
 * @param {import("typescript/ast").SourceFile} sourceFile
 * @returns {{ imports: ExtractedImport[]; nonLiteralDynamicImports: import("typescript/ast").CallExpression[] }}
 */
function extractImportsUncached(sourceFile) {
  /** @type {ExtractedImport[]} */
  const imports = [];
  /** @type {import("typescript/ast").CallExpression[]} */
  const nonLiteralDynamicImports = [];

  /** @param {import("typescript/ast").Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLikeNode(node.moduleSpecifier)) {
        imports.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          statement: node,
          kind: "import",
          isTypeOnly: isTypeOnlyImportClause(node.importClause),
        });
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLikeNode(node.moduleSpecifier)) {
        imports.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          statement: node,
          kind: "export",
          isTypeOnly: node.isTypeOnly,
        });
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined &&
      ts.isStringLiteralLikeNode(node.moduleReference.expression)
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
      ts.isStringLiteralLikeNode(node.argument.literal)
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
        if (arg !== undefined && ts.isStringLiteralLikeNode(arg)) {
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
        ts.isStringLiteralLikeNode(node.arguments[0])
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
    node.forEachChild(visit);
  };

  visit(sourceFile);
  return { imports, nonLiteralDynamicImports };
}

/**
 * Whether an import clause is `import type ...`.
 *
 * @param {import("typescript/ast").ImportClause | undefined} clause
 */
export function isTypeOnlyImportClause(clause) {
  return clause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
}

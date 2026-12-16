import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const extractorRequire = createRequire(require.resolve("@microsoft/api-extractor/package.json"));

/** @type {import("typescript")} */
export const ts = extractorRequire("typescript");

/** @param {string} path */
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

/** @param {string} path */
const normKey = (path) => (path.includes("\\") ? path.replace(/\\/g, "/") : path);

/**
 * Shared cache of parsed TypeScript `SourceFile`s keyed by normalized absolute path.
 * Reused across `public-exports.mjs`, `comment-policy.mjs`, and `guard-invariants.mjs`
 * so each file is parsed at most once per guard run.
 */
export function createSourceFileCache() {
  /** @type {Map<string, import("typescript").SourceFile>} */
  const files = new Map();
  /** @type {Map<string, Map<string, import("typescript").SourceFile>>} */
  const programCaches = new Map();
  /** @type {WeakMap<import("typescript").SourceFile, ReturnType<typeof extractImportsUncached>>} */
  const importsByFile = new WeakMap();

  const cache = {
    /**
     * @param {string} absPath
     * @param {string} content
     * @returns {import("typescript").SourceFile}
     */
    getOrParse(absPath, content) {
      const key = normKey(absPath);
      const cached = files.get(key);
      if (cached !== undefined && cached.text === content) return cached;
      const sf = ts.createSourceFile(
        absPath,
        content,
        ts.ScriptTarget.Latest,
        true,
        scriptKind(absPath),
      );
      files.set(key, sf);
      return sf;
    },
    /**
     * @param {string} absPath
     * @returns {import("typescript").SourceFile | undefined}
     */
    get(absPath) {
      return files.get(normKey(absPath));
    },
    /** @param {import("typescript").SourceFile} sourceFile */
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
      /** @type {import("typescript").SourceFile | undefined} */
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
    /**
     * Creates a `ts.CompilerHost` whose `SourceFile` cache is scoped to
     * compatible parsing/binding options (`module`, `moduleResolution`, `jsx`,
     * `target`) so a `NodeNext`-bound `SourceFile` is never reused inside a
     * `Bundler` program, while still populating `files` for read-only syntax passes.
     *
     * @param {import("typescript").CompilerOptions} options
     * @returns {import("typescript").CompilerHost}
     */
    createCompilerHost(options) {
      const scopeKey = `${options.module ?? ""}:${options.moduleResolution ?? ""}:${options.jsx ?? ""}:${options.target ?? ""}`;
      let scoped = programCaches.get(scopeKey);
      if (scoped === undefined) {
        scoped = new Map();
        programCaches.set(scopeKey, scoped);
      }
      const host = ts.createCompilerHost(options);
      const originalGetSourceFile = host.getSourceFile.bind(host);
      host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNew) => {
        const key = normKey(fileName);
        if (!shouldCreateNew) {
          const cached = scoped.get(key);
          if (cached !== undefined) return cached;
        }
        const sf = originalGetSourceFile(
          fileName,
          languageVersionOrOptions,
          onError,
          shouldCreateNew,
        );
        if (sf !== undefined) {
          scoped.set(key, sf);
          if (!files.has(key)) files.set(key, sf);
        }
        return sf;
      };
      return host;
    },
  };
  return cache;
}

/**
 * Builds a TypeScript `Program` with shared default compiler options and optional `sourceFileCache`.
 *
 * @param {string[]} rootFiles
 * @param {{
 *   sourceFileCache?: ReturnType<typeof createSourceFileCache>;
 *   bundler?: boolean;
 * }} [options]
 */
export function createTsProgram(rootFiles, { sourceFileCache, bundler = false } = {}) {
  const programOptions = {
    module: bundler ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
    moduleResolution: bundler ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.Preserve,
    customConditions: ["eve-source"],
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    noEmit: true,
    skipLibCheck: true,
  };
  return ts.createProgram(
    rootFiles,
    programOptions,
    sourceFileCache?.createCompilerHost(programOptions),
  );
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
 * Under `verbatimModuleSyntax`, only statement-level `import type` / `export type`
 * declarations are guaranteed erased; inline `import { type X }` still loads the module.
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
        imports.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          statement: node,
          kind: "import",
          isTypeOnly: Boolean(node.importClause?.isTypeOnly),
        });
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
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

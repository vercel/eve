import { inferRolldownParserLanguage, parseWithRolldownAst } from "#internal/bundler/rolldown.js";

export type WorkflowDirective = "use step" | "use workflow";

export interface WorkflowAstNode {
  readonly [key: string]: unknown;
  readonly argument?: WorkflowAstNode | null;
  readonly arguments?: readonly WorkflowAstNode[];
  readonly async?: boolean;
  readonly body?:
    | readonly WorkflowAstNode[]
    | { readonly body?: readonly WorkflowAstNode[] }
    | null;
  readonly callee?: WorkflowAstNode | null;
  readonly computed?: boolean;
  readonly declaration?: WorkflowAstNode | null;
  readonly declarations?: readonly WorkflowAstNode[];
  readonly directive?: string;
  readonly end?: number;
  readonly exportKind?: string;
  readonly exported?: { readonly name?: string; readonly value?: unknown } | null;
  readonly expression?: WorkflowAstNode | boolean | null;
  readonly expressions?: readonly WorkflowAstNode[];
  readonly generator?: boolean;
  readonly id?: WorkflowAstNode | null;
  readonly importKind?: string;
  readonly imported?: WorkflowAstNode | null;
  readonly init?: WorkflowAstNode | null;
  readonly key?: WorkflowAstNode | null;
  readonly kind?: string;
  readonly local?: WorkflowAstNode | null;
  readonly method?: boolean;
  readonly name?: string;
  readonly object?: WorkflowAstNode | null;
  readonly params?: readonly WorkflowAstNode[];
  readonly properties?: readonly WorkflowAstNode[];
  readonly property?: WorkflowAstNode | null;
  readonly returnType?: WorkflowAstNode | null;
  readonly source?: { readonly value?: unknown } | null;
  readonly specifiers?: readonly WorkflowAstNode[];
  readonly start?: number;
  readonly type: string;
  readonly typeParameters?: WorkflowAstNode | null;
  readonly value?: unknown;
}

export interface WorkflowAstProgram {
  readonly body?: readonly WorkflowAstNode[];
}

const MAX_CACHED_SOURCE_LENGTH = 1024 * 1024;

const cache = new Map<string, WorkflowAstProgram>();
let cachedSourceLength = 0;

export async function parseWorkflowSourceAst(
  filename: string,
  source: string,
): Promise<WorkflowAstProgram> {
  const key = `${inferRolldownParserLanguage(filename)}\0${source}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const ast = (await parseWithRolldownAst(filename, source)) as WorkflowAstProgram;
  if (key.length > MAX_CACHED_SOURCE_LENGTH) return ast;
  cache.set(key, ast);
  cachedSourceLength += key.length;
  for (const cachedKey of cache.keys()) {
    if (cachedSourceLength <= MAX_CACHED_SOURCE_LENGTH) break;
    cache.delete(cachedKey);
    cachedSourceLength -= cachedKey.length;
  }
  return ast;
}

export function isWorkflowAstNode(value: unknown): value is WorkflowAstNode {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { readonly type?: unknown }).type === "string"
  );
}

export function visitWorkflowAst(node: unknown, visitor: (node: WorkflowAstNode) => void): void {
  if (!isWorkflowAstNode(node) || node.type.startsWith("TS")) return;
  visitor(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) visitWorkflowAst(item, visitor);
    } else {
      visitWorkflowAst(value, visitor);
    }
  }
}

export function mayContainWorkflowDirective(source: string): boolean {
  return source.includes("use step") || source.includes("use workflow") || source.includes("\\");
}

export function readWorkflowDirective(
  statement: WorkflowAstNode | undefined,
): WorkflowDirective | undefined {
  const expression = statement?.expression;
  const value =
    statement?.directive ??
    (statement?.type === "ExpressionStatement" &&
    isWorkflowAstNode(expression) &&
    expression.type === "Literal"
      ? expression.value
      : undefined);
  return value === "use step" || value === "use workflow" ? value : undefined;
}

export function readWorkflowLeadingDirective(fn: WorkflowAstNode): WorkflowDirective | undefined {
  const body = fn.body;
  if (!isWorkflowAstNode(body) || body.type !== "BlockStatement") return undefined;
  const statements = body.body;
  if (!Array.isArray(statements)) return undefined;
  return readWorkflowDirective(statements[0]);
}

export function isWorkflowFunctionLike(node: WorkflowAstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

export function readWorkflowDeclaration(statement: WorkflowAstNode): WorkflowAstNode | undefined {
  return statement.type === "ExportNamedDeclaration"
    ? (statement.declaration ?? undefined)
    : statement;
}

export function readWorkflowBlockStatements(
  block: WorkflowAstNode["body"],
): readonly WorkflowAstNode[] | undefined {
  if (block === undefined || block === null) return undefined;
  return isWorkflowAstNodeList(block) ? block : block.body;
}

function isWorkflowAstNodeList(value: unknown): value is readonly WorkflowAstNode[] {
  return Array.isArray(value);
}

export function readWorkflowPropertyName(
  key: WorkflowAstNode | null | undefined,
): string | undefined {
  if (key === null || key === undefined) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

export function sliceWorkflowAstSource(
  source: string,
  node: WorkflowAstNode | null | undefined,
): string {
  if (node === null || node === undefined || node.start === undefined || node.end === undefined) {
    return "";
  }
  return source.slice(node.start, node.end);
}

const VALUE_BEARING_TS_EXPRESSIONS = new Set([
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

const UNWRAPPABLE_EXPRESSIONS = new Set([
  ...VALUE_BEARING_TS_EXPRESSIONS,
  "ParenthesizedExpression",
]);

export function unwrapWorkflowAstExpression(node: unknown): WorkflowAstNode | undefined {
  let current = node;
  while (isWorkflowAstNode(current) && UNWRAPPABLE_EXPRESSIONS.has(current.type)) {
    current = current.expression;
  }
  return isWorkflowAstNode(current) ? current : undefined;
}

function collectBindingPatternReferences(node: unknown, identifiers: Set<string>): void {
  if (!isWorkflowAstNode(node)) return;
  if (node.type === "Identifier") return;
  if (node.type === "AssignmentPattern") {
    collectBindingPatternReferences(node.left, identifiers);
    collectAstReferencedIdentifiers(node.right, identifiers);
    return;
  }
  if (node.type === "RestElement") {
    collectBindingPatternReferences(node.argument, identifiers);
    return;
  }
  if (node.type === "ArrayPattern" && Array.isArray(node.elements)) {
    for (const element of node.elements) collectBindingPatternReferences(element, identifiers);
    return;
  }
  if (node.type === "ObjectPattern" && Array.isArray(node.properties)) {
    for (const property of node.properties) {
      if (!isWorkflowAstNode(property)) continue;
      if (property.type === "RestElement") {
        collectBindingPatternReferences(property.argument, identifiers);
        continue;
      }
      if (property.computed === true) collectAstReferencedIdentifiers(property.key, identifiers);
      collectBindingPatternReferences(property.value, identifiers);
    }
  }
}

export function collectAstReferencedIdentifiers(
  node: unknown,
  identifiers: Set<string> = new Set(),
): Set<string> {
  if (!isWorkflowAstNode(node)) return identifiers;
  if (node.type === "ImportDeclaration") return identifiers;
  if (node.type.startsWith("TS")) {
    if (VALUE_BEARING_TS_EXPRESSIONS.has(node.type)) {
      collectAstReferencedIdentifiers(node.expression, identifiers);
    }
    return identifiers;
  }
  if (node.type === "Identifier") {
    if (typeof node.name === "string") identifiers.add(node.name);
    return identifiers;
  }
  if (node.type === "ExportNamedDeclaration" && node.source != null) return identifiers;
  if (node.type === "ExportSpecifier") {
    if (node.exportKind !== "type") collectAstReferencedIdentifiers(node.local, identifiers);
    return identifiers;
  }
  if (node.type === "VariableDeclarator") {
    collectBindingPatternReferences(node.id, identifiers);
    collectAstReferencedIdentifiers(node.init, identifiers);
    return identifiers;
  }
  const skipPropertyKey =
    (node.type === "Property" ||
      node.type === "MethodDefinition" ||
      node.type === "PropertyDefinition") &&
    node.computed !== true;
  const skipMemberProperty = node.type === "MemberExpression" && node.computed !== true;
  const skipDeclarationId =
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ClassDeclaration" ||
    node.type === "ClassExpression";
  const skipLabel =
    node.type === "LabeledStatement" ||
    node.type === "BreakStatement" ||
    node.type === "ContinueStatement";

  for (const [key, value] of Object.entries(node)) {
    if (
      (skipPropertyKey && key === "key") ||
      (skipMemberProperty && key === "property") ||
      (skipDeclarationId && key === "id") ||
      (skipLabel && key === "label")
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectAstReferencedIdentifiers(item, identifiers);
    } else if (isWorkflowAstNode(value)) {
      collectAstReferencedIdentifiers(value, identifiers);
    }
  }
  return identifiers;
}

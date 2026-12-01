import {
  isWorkflowAstNode,
  isWorkflowFunctionLike,
  mayContainWorkflowDirective,
  parseWorkflowSourceAst,
  readWorkflowDeclaration,
  readWorkflowDirective,
  readWorkflowLeadingDirective,
  readWorkflowPropertyName,
  sliceWorkflowAstSource,
  unwrapWorkflowAstExpression,
  visitWorkflowAst,
  type WorkflowAstNode,
  type WorkflowAstProgram,
  type WorkflowDirective,
} from "#internal/workflow-bundle/workflow-source-ast.js";
import { WORKFLOW_TOOL_ENTRY_POINTS } from "#tools/workflow-entry-point.js";

function formatEntryPointMethods(): string {
  return new Intl.ListFormat("en", { type: "disjunction" }).format(
    WORKFLOW_TOOL_ENTRY_POINTS.map((name) => `"${name}"`),
  );
}

const REMOVED_WORKFLOW_HELPERS = new Set(["agent", "ask"]);

interface DirectiveFunctionNode {
  readonly directive: WorkflowDirective;
  readonly fn: WorkflowAstNode;
}

interface EntryPointMethod {
  readonly fn: WorkflowAstNode;
  readonly hoistedName: string;
  readonly name: string;
  readonly owner: string;
  readonly property: WorkflowAstNode;
}

interface WorkflowToolDefiners {
  readonly names: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

export interface AuthoredWorkflowDirectiveSource {
  readonly hasDirectives: boolean;
  readonly hasWorkflowDirective: boolean;
  readonly source: string;
}

export async function prepareAuthoredWorkflowDirectives(input: {
  readonly filePath: string;
  readonly source: string;
}): Promise<AuthoredWorkflowDirectiveSource> {
  const unchanged = { hasDirectives: false, hasWorkflowDirective: false, source: input.source };
  if (
    !mayContainWorkflowDirective(input.source) &&
    !input.source.includes("workflow") &&
    !input.source.includes("defineWorkflowTool")
  ) {
    return unchanged;
  }

  const parsePath = /\.[cm]?js$/.test(input.filePath) ? `${input.filePath}.jsx` : input.filePath;
  const program = await parseWorkflowSourceAst(parsePath, input.source);
  const body = program.body ?? [];

  assertSupportedWorkflowImports(input.filePath, program);
  assertNoModuleLevelDirective(input.filePath, body);

  const definers = workflowToolDefiners(body);
  const entryPoints = [
    ...findDefaultExportEntryPoints(body),
    ...findTopLevelToolEntryPoints(body, definers),
  ];
  assertWorkflowToolEntryPoints(input.filePath, body, program, definers);

  const found = collectDirectiveFunctions(program);
  if (found.length === 0) return unchanged;

  const allowed = new Set<WorkflowAstNode>(entryPoints.map((entryPoint) => entryPoint.fn));
  for (const statement of body) {
    const declaration = readWorkflowDeclaration(statement);
    if (declaration?.type === "FunctionDeclaration") allowed.add(declaration);
  }
  const hasWorkflowDirective = found.some((entry) => entry.directive === "use workflow");
  for (const entry of found) {
    assertDirectivePlacement(input.filePath, program, definers, entry, allowed, entryPoints);
  }

  const hoisted = entryPoints.filter((entryPoint) =>
    found.some((entry) => entry.fn === entryPoint.fn),
  );
  if (hoisted.length === 0) {
    return { hasDirectives: true, hasWorkflowDirective, source: input.source };
  }

  for (const method of hoisted) {
    if (declaresTopLevelBinding(body, method.hoistedName)) {
      throw new Error(
        `"use workflow" in "${input.filePath}" marks the "${method.name}" method, but the module also declares a top-level "${method.hoistedName}" binding. ` +
          `eve hoists that method to a top-level "async function ${method.hoistedName}"; rename the existing binding.`,
      );
    }
  }

  return {
    hasDirectives: true,
    hasWorkflowDirective,
    source: hoistEntryPointMethods(input.source, hoisted),
  };
}

function assertSupportedWorkflowImports(filePath: string, program: WorkflowAstProgram): void {
  visitWorkflowAst(program, (node) => {
    const specifier =
      node.source?.value ??
      (node.type === "CallExpression" && node.callee?.name === "require"
        ? node.arguments?.[0]?.value
        : undefined);
    if (specifier === "eve/workflow") {
      const removed = node.specifiers?.find(isRemovedWorkflowHelper);
      if (removed !== undefined) {
        throw new Error(
          `${filePath}: "${specifierName(removed)}" is no longer exported from "eve/workflow". ` +
            'Use defineWorkflowTool() from "eve/tools" and call ctx.agent(target, input) or ctx.ask(request) in its executor.',
        );
      }
    }
    if (
      typeof specifier === "string" &&
      (specifier === "workflow" || specifier.startsWith("workflow/"))
    ) {
      throw new Error(
        `${filePath}: Import from \`eve/workflow\` (or \`eve/workflow/api\`) instead of "${specifier}". ` +
          "Only documented exports are supported; other Workflow SDK subpaths and exports are not public eve APIs.",
      );
    }
  });
}

function assertNoModuleLevelDirective(filePath: string, body: readonly WorkflowAstNode[]): void {
  for (const statement of body) {
    if (typeof statement.directive !== "string") return;
    const directive = readWorkflowDirective(statement);
    if (directive !== undefined) {
      throw new Error(
        `${JSON.stringify(directive)} in "${filePath}" is a module-level directive. ` +
          `Put it as the first statement of the function it marks: a top-level "async function" declaration` +
          ` or the ${formatEntryPointMethods()} method of a default-exported defineWorkflowTool().`,
      );
    }
  }
}

function assertDirectivePlacement(
  filePath: string,
  program: WorkflowAstProgram,
  definers: WorkflowToolDefiners,
  entry: DirectiveFunctionNode,
  allowed: ReadonlySet<WorkflowAstNode>,
  entryPoints: readonly EntryPointMethod[],
): void {
  if (!allowed.has(entry.fn)) {
    const nested = nestedToolEntryPoint(program, definers, entry.fn);
    if (nested !== undefined) {
      throw new Error(
        `${JSON.stringify(entry.directive)} in "${filePath}" marks the "${nested}" of a defineWorkflowTool() that isn't declared at the top level of the module, such as one created inside defineDynamic(). ` +
          `A workflow can't read the variables around it, so eve can only compile it at the top level: assign the defineWorkflowTool() to a top-level const, and return that const from defineDynamic().`,
      );
    }
    throw new Error(
      `${JSON.stringify(entry.directive)} in "${filePath}" marks ${describeFunction(entry.fn)}. ` +
        `Workflow directives must mark a top-level "async function" declaration` +
        ` or the ${formatEntryPointMethods()} method of a defineWorkflowTool() that is the default export or a top-level const.`,
    );
  }
  if (entry.fn.async !== true) {
    throw new Error(
      `${JSON.stringify(entry.directive)} in "${filePath}" marks ${describeFunction(entry.fn)}, which is not async. ` +
        `Declare it with "async function".`,
    );
  }
  const entryPoint = entryPoints.find((candidate) => candidate.fn === entry.fn);
  if (entryPoint !== undefined && entry.directive !== "use workflow") {
    throw new Error(
      `"use step" in "${filePath}" marks ${entryPoint.owner}'s "${entryPoint.name}" method. ` +
        `A tool's "${entryPoint.name}" can be a workflow ("use workflow"); steps are the helper functions it calls.`,
    );
  }
}

function assertWorkflowToolEntryPoints(
  filePath: string,
  body: readonly WorkflowAstNode[],
  program: WorkflowAstProgram,
  definers: WorkflowToolDefiners,
): void {
  if (definers.names.size === 0 && definers.namespaces.size === 0) return;
  const exported = body.find((statement) => statement.type === "ExportDefaultDeclaration");
  visitWorkflowAst(program, (node) => {
    if (node === exported?.declaration) return;
    for (const property of toolDefinitionProperties(node, definers)) {
      if (property.type !== "Property" || property.computed === true) continue;
      const name = readWorkflowPropertyName(property.key);
      if (name === undefined || !WORKFLOW_TOOL_ENTRY_POINTS.some((entry) => entry === name)) {
        continue;
      }
      const value = unwrapWorkflowAstExpression(property.value);
      const fn = localFunction(body, value);
      if (fn === undefined) continue;
      const directive = readWorkflowLeadingDirective(fn);
      if (directive === "use workflow" || (directive !== undefined && fn === value)) continue;
      throw new Error(
        `The "${name}" of a defineWorkflowTool() in "${filePath}" is ${fn.type === "FunctionDeclaration" ? `the function "${fn.id?.name}"` : describeFunction(fn)} without "use workflow", so it can't run as a workflow. ` +
          `Declare it as a top-level "async function" that starts with "use workflow", and pass that function as "${name}".`,
      );
    }
  });
}

function toolDefinitionProperties(
  node: WorkflowAstNode,
  definers: WorkflowToolDefiners,
): readonly WorkflowAstNode[] {
  if (node.type !== "CallExpression" || !isWorkflowToolDefiner(node.callee, definers)) return [];
  const definition = node.arguments?.[0];
  return definition?.type === "ObjectExpression" ? (definition.properties ?? []) : [];
}

function workflowToolDefiners(body: readonly WorkflowAstNode[]): WorkflowToolDefiners {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of body) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = statement.source?.value;
    if (source !== "eve" && source !== "eve/tools") continue;
    for (const specifier of statement.specifiers ?? []) {
      const local = specifier.local?.name;
      if (local === undefined) continue;
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(local);
      if (
        specifier.type === "ImportSpecifier" &&
        specifierName(specifier) === "defineWorkflowTool"
      ) {
        names.add(local);
      }
    }
  }
  return { names, namespaces };
}

function isWorkflowToolDefiner(
  callee: WorkflowAstNode | null | undefined,
  definers: WorkflowToolDefiners,
): boolean {
  if (callee?.type === "Identifier") return definers.names.has(callee.name ?? "");
  if (callee?.type !== "MemberExpression" || callee.computed === true) return false;
  return (
    callee.object?.type === "Identifier" &&
    definers.namespaces.has(callee.object.name ?? "") &&
    readWorkflowPropertyName(callee.property) === "defineWorkflowTool"
  );
}

function localFunction(
  body: readonly WorkflowAstNode[],
  value: WorkflowAstNode | undefined,
): WorkflowAstNode | undefined {
  if (value === undefined) return undefined;
  if (isWorkflowFunctionLike(value)) return value;
  if (value.type !== "Identifier") return undefined;
  for (const statement of body) {
    const declaration = readWorkflowDeclaration(statement);
    if (declaration === undefined) continue;
    if (declaration.type === "FunctionDeclaration" && declaration.id?.name === value.name) {
      return declaration;
    }
    if (declaration.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id?.name !== value.name) continue;
      const init = unwrapWorkflowAstExpression(declarator.init);
      return init !== undefined && isWorkflowFunctionLike(init) ? init : undefined;
    }
  }
  return undefined;
}

function findDefaultExportEntryPoints(body: readonly WorkflowAstNode[]): EntryPointMethod[] {
  const exported = body.find((statement) => statement.type === "ExportDefaultDeclaration");
  const declaration = exported?.declaration;
  const definition =
    declaration?.type === "CallExpression" ? declaration.arguments?.[0] : declaration;
  return inlineEntryPoints(definition ?? undefined, "the default export", (name) => name);
}

function findTopLevelToolEntryPoints(
  body: readonly WorkflowAstNode[],
  definers: WorkflowToolDefiners,
): EntryPointMethod[] {
  const methods: EntryPointMethod[] = [];
  for (const statement of body) {
    const declaration = readWorkflowDeclaration(statement);
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations ?? []) {
      const binding = declarator.id?.type === "Identifier" ? declarator.id.name : undefined;
      const call = unwrapWorkflowAstExpression(declarator.init);
      if (binding === undefined || call?.type !== "CallExpression") continue;
      if (!isWorkflowToolDefiner(call.callee, definers)) continue;
      methods.push(
        ...inlineEntryPoints(call.arguments?.[0], `"${binding}"`, (name) => `${binding}$${name}`),
      );
    }
  }
  return methods;
}

function inlineEntryPoints(
  definition: WorkflowAstNode | undefined,
  owner: string,
  hoistedName: (name: string) => string,
): EntryPointMethod[] {
  if (definition?.type !== "ObjectExpression") return [];
  const methods: EntryPointMethod[] = [];
  for (const property of definition.properties ?? []) {
    if (property.type !== "Property" || property.kind !== "init" || property.computed === true) {
      continue;
    }
    const name = readWorkflowPropertyName(property.key);
    const fn = property.value;
    if (name === undefined || !WORKFLOW_TOOL_ENTRY_POINTS.some((entry) => entry === name)) continue;
    if (!isWorkflowAstNode(fn) || !isWorkflowFunctionLike(fn)) continue;
    methods.push({ fn, hoistedName: hoistedName(name), name, owner, property });
  }
  return methods;
}

function nestedToolEntryPoint(
  program: WorkflowAstProgram,
  definers: WorkflowToolDefiners,
  fn: WorkflowAstNode,
): string | undefined {
  let found: string | undefined;
  visitWorkflowAst(program, (node) => {
    if (found !== undefined) return;
    for (const property of toolDefinitionProperties(node, definers)) {
      if (property.type === "Property" && property.value === fn) {
        found = readWorkflowPropertyName(property.key);
      }
    }
  });
  return found;
}

function hoistEntryPointMethods(source: string, methods: readonly EntryPointMethod[]): string {
  const ordered = [...methods].sort(
    (left, right) => (right.property.start ?? 0) - (left.property.start ?? 0),
  );
  let rewritten = source;
  const declarations: string[] = [];
  for (const method of ordered) {
    const hoisted = hoistEntryPointMethod(rewritten, method);
    rewritten = hoisted.source;
    declarations.unshift(hoisted.declaration);
  }
  return `${rewritten}${declarations.map((declaration) => `\n${declaration}\n`).join("")}`;
}

function hoistEntryPointMethod(
  source: string,
  method: EntryPointMethod,
): { readonly declaration: string; readonly source: string } {
  const { fn, hoistedName, name, property } = method;
  if (property.start === undefined || property.end === undefined) {
    throw new Error(`Cannot hoist a "${name}" method without source ranges.`);
  }
  const body = fn.body;
  if (!isWorkflowAstNode(body) || body.start === undefined || body.end === undefined) {
    throw new Error(`Cannot hoist a "${name}" method without source ranges.`);
  }

  const params = fn.params ?? [];
  const first = params[0];
  const last = params[params.length - 1];
  const paramsText =
    first?.start === undefined || last?.end === undefined
      ? ""
      : source.slice(first.start, last.end);
  const declaration =
    `async function${fn.generator === true ? "*" : ""} ${hoistedName}` +
    `${sliceWorkflowAstSource(source, fn.typeParameters)}(${paramsText})` +
    `${sliceWorkflowAstSource(source, fn.returnType)} ${source.slice(body.start, body.end)}`;
  const reference = hoistedName === name ? name : `${name}: ${hoistedName}`;

  return {
    declaration,
    source: `${source.slice(0, property.start)}${reference}${source.slice(property.end)}`,
  };
}

function declaresTopLevelBinding(body: readonly WorkflowAstNode[], name: string): boolean {
  for (const statement of body) {
    const declaration = readWorkflowDeclaration(statement);
    if (declaration === undefined) continue;
    if (
      (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
      declaration.id?.name === name
    ) {
      return true;
    }
    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations ?? []) {
        if (declarator.id?.name === name) return true;
      }
    }
    if (declaration.type === "ImportDeclaration") {
      for (const specifier of declaration.specifiers ?? []) {
        if (specifier.local?.name === name) return true;
      }
    }
  }
  return false;
}

function collectDirectiveFunctions(program: WorkflowAstProgram): DirectiveFunctionNode[] {
  const found: DirectiveFunctionNode[] = [];
  visitWorkflowAst(program, (node) => {
    if (!isWorkflowFunctionLike(node)) return;
    const directive = readWorkflowLeadingDirective(node);
    if (directive !== undefined) found.push({ directive, fn: node });
  });
  return found;
}

function describeFunction(fn: WorkflowAstNode): string {
  if (fn.type === "FunctionDeclaration") {
    return fn.id?.name === undefined
      ? "a nested function declaration"
      : `the nested function "${fn.id.name}"`;
  }
  if (fn.type === "ArrowFunctionExpression") return "an arrow function";
  return fn.id?.name === undefined ? "a function expression" : `the function "${fn.id.name}"`;
}

function specifierName(specifier: WorkflowAstNode): unknown {
  const name = specifier.type === "ImportSpecifier" ? specifier.imported : specifier.local;
  return name?.name ?? name?.value;
}

function isRemovedWorkflowHelper(specifier: WorkflowAstNode): boolean {
  if (specifier.type !== "ImportSpecifier" && specifier.type !== "ExportSpecifier") return false;
  const name = specifierName(specifier);
  return typeof name === "string" && REMOVED_WORKFLOW_HELPERS.has(name);
}

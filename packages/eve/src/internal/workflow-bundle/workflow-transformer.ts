import { WORKFLOW_REGISTRY_GLOBAL } from "#execution/workflow-registry.js";
import {
  collectAstReferencedIdentifiers,
  isWorkflowAstNode,
  mayContainWorkflowDirective,
  parseWorkflowSourceAst,
  readWorkflowBlockStatements,
  readWorkflowDeclaration,
  readWorkflowDirective,
  unwrapWorkflowAstExpression,
  type WorkflowAstNode,
  type WorkflowAstProgram,
  type WorkflowDirective,
} from "#internal/workflow-bundle/workflow-source-ast.js";

import type { WorkflowManifest } from "./workflow-builders.js";

const BUILTIN_STEP_NAMES = new Set([
  "__builtin_response_array_buffer",
  "__builtin_response_json",
  "__builtin_response_text",
  "__builtin_set_attributes",
]);

const AUTHORIZATION_STEP_SUFFIX = ":eve-authorization";
const WORKFLOW_STEP_IMPORT = "#execution/tools/workflow/step.js";
const STEP_EXECUTION_IMPORT = "#execution/tools/workflow/step-execution.js";
const AUTHORED_STEP_EXECUTION_IMPORT = "eve/internal/workflow-step-execution";
const STEP_REGISTRATION_IMPORT = "workflow/internal/private";
const NON_DEFINER_EVE_SPECIFIERS = new Set([
  "eve/experimental/workflow",
  "eve/extension",
  "eve/workflow",
  "eve/workflow/api",
]);
const LITERAL_DECLARATION_KINDS = new Set(["const", "var", "let"]);

type WorkflowDirectiveMode = "workflow" | "step" | "client" | "metadata" | false;

type SourceReplacement = {
  readonly end: number;
  readonly start: number;
  readonly text: string;
};

type DirectiveFunction = {
  readonly directive: WorkflowDirective;
  readonly directiveEnd: number;
  readonly directiveStart: number;
  readonly exported: boolean;
  readonly exportPrefix: string;
  readonly name: string;
  readonly rangeEnd: number;
  readonly rangeStart: number;
};

export async function findWorkflowDirectiveFunctions(
  filename: string,
  source: string,
): Promise<readonly { readonly directive: WorkflowDirective; readonly name: string }[]> {
  if (!mayContainWorkflowDirective(source)) return [];
  const program = await parseWorkflowSourceAst(filename, source);
  return findDirectiveFunctions(program).map((fn) => ({ directive: fn.directive, name: fn.name }));
}

export async function transformWorkflowDirectives(input: {
  authored?: boolean;
  authorizeSteps?: boolean;
  filename: string;
  mode: WorkflowDirectiveMode;
  moduleSpecifier: string | undefined;
  source: string;
  stableModuleSpecifier?: string | undefined;
  stableWorkflowNames?: ReadonlySet<string>;
}): Promise<{
  code: string;
  workflowManifest: WorkflowManifest;
}> {
  if (input.mode === false || !mayContainWorkflowDirective(input.source)) {
    return { code: input.source, workflowManifest: {} };
  }

  const program = await parseWorkflowSourceAst(input.filename, input.source);
  const functions = findDirectiveFunctions(program);
  if (functions.length === 0) {
    return { code: input.source, workflowManifest: {} };
  }

  const authorizeSteps = input.authorizeSteps === true;
  const hasAuthorizationSteps =
    authorizeSteps &&
    functions.some((fn) => fn.directive === "use step" && !BUILTIN_STEP_NAMES.has(fn.name));
  const defaultIdBase = input.moduleSpecifier ?? `./${stripJavaScriptExtension(input.filename)}`;
  const stableIdBase = input.stableModuleSpecifier ?? defaultIdBase;
  const manifest: WorkflowManifest = {};
  const replacements: SourceReplacement[] = [];
  const suffixes: string[] = [];
  const replacedStepStarts = new Set<number>();
  let hasStepRegistration = false;

  for (const fn of functions) {
    if (fn.directive === "use step") {
      const stepId = createStepId(defaultIdBase, fn.name);
      manifest.steps ??= {};
      const stepsForFile = (manifest.steps[input.filename] ??= {});
      stepsForFile[fn.name] = { stepId };
      const authorizationStepId = authorizationTwinId(defaultIdBase, fn.name, authorizeSteps);
      if (authorizationStepId !== undefined) {
        stepsForFile[`${fn.name}${AUTHORIZATION_STEP_SUFFIX}`] = { stepId: authorizationStepId };
      }

      if (input.mode === "workflow") {
        replacedStepStarts.add(fn.rangeStart);
        replacements.push({
          end: fn.rangeEnd,
          start: fn.rangeStart,
          text: `${fn.exportPrefix}var ${fn.name} = ${createStepProxy(defaultIdBase, fn.name, authorizeSteps)};`,
        });
      } else if (input.mode === "metadata") {
        continue;
      } else {
        replacements.push({ end: fn.directiveEnd, start: fn.directiveStart, text: "" });

        if (input.mode === "step") {
          hasStepRegistration = true;
          const plain =
            authorizationStepId === undefined ? fn.name : `withWorkflowStepScope(${fn.name})`;
          suffixes.push(`registerStepFunction(${JSON.stringify(stepId)}, ${plain});`);
          if (authorizationStepId !== undefined) {
            suffixes.push(
              `registerStepFunction(${JSON.stringify(authorizationStepId)}, withWorkflowStepAuthorization(${fn.name}));`,
            );
          }
        } else {
          suffixes.push(`${fn.name}.stepId = ${JSON.stringify(stepId)};`);
        }
      }

      continue;
    }

    const isStable = input.stableWorkflowNames?.has(fn.name) === true;
    const workflowId = createWorkflowId(isStable ? stableIdBase : defaultIdBase, fn.name);
    manifest.workflows ??= {};
    const workflowsForFile = (manifest.workflows[input.filename] ??= {});
    workflowsForFile[fn.name] = { workflowId };

    if (input.mode === "workflow") {
      replacements.push({ end: fn.directiveEnd, start: fn.directiveStart, text: "" });
      suffixes.push(`${fn.name}.workflowId = ${JSON.stringify(workflowId)};`);
      suffixes.push(
        `globalThis.${WORKFLOW_REGISTRY_GLOBAL}.set(${JSON.stringify(workflowId)}, ${fn.name});`,
      );
    } else if (input.mode === "metadata") {
      suffixes.push(`${fn.name}.workflowId = ${JSON.stringify(workflowId)};`);
    } else {
      replacements.push({
        end: fn.directiveEnd,
        start: fn.directiveStart,
        text: `throw new Error(${JSON.stringify(
          `You attempted to execute workflow ${fn.name} function directly. To start a workflow, use start(${fn.name}) from eve/workflow/api`,
        )});`,
      });
      suffixes.push(`${fn.name}.workflowId = ${JSON.stringify(workflowId)};`);
    }
  }

  const hasWorkflowDirective = functions.some((fn) => fn.directive === "use workflow");
  const imports: string[] = [];
  if (hasStepRegistration) {
    imports.push(
      `import { registerStepFunction } from ${JSON.stringify(STEP_REGISTRATION_IMPORT)};`,
    );
  }
  if (hasAuthorizationSteps && input.mode === "workflow") {
    imports.push(`import { workflowToolStep } from ${JSON.stringify(WORKFLOW_STEP_IMPORT)};`);
  } else if (hasAuthorizationSteps && hasStepRegistration) {
    const stepExecutionImport = input.authored
      ? AUTHORED_STEP_EXECUTION_IMPORT
      : STEP_EXECUTION_IMPORT;
    imports.push(
      `import { withWorkflowStepAuthorization, withWorkflowStepScope } from ${JSON.stringify(stepExecutionImport)};`,
    );
  }
  const prefix = [...imports, `/**__internal_workflows${JSON.stringify(manifest)}*/;`].join("\n");

  if (input.mode === "workflow" && !hasWorkflowDirective && input.authored !== true) {
    const proxies = createWorkflowStepProxySource(
      input.source,
      program,
      functions,
      defaultIdBase,
      authorizeSteps,
    );
    return { code: `${prefix}\n${proxies}`, workflowManifest: manifest };
  }

  const removals =
    input.mode === "workflow"
      ? findModulePrunings({
          authored: input.authored === true,
          program,
          replacedStepStarts,
          source: input.source,
        })
      : [];
  const transformedSource = applySourceReplacements(input.source, [...replacements, ...removals]);
  const suffix = suffixes.length > 0 ? `\n${suffixes.join("\n")}\n` : "";
  return { code: `${prefix}\n${transformedSource}${suffix}`, workflowManifest: manifest };
}

function findDirectiveFunctions(program: WorkflowAstProgram): DirectiveFunction[] {
  const body = program.body ?? [];
  const reExportedNames = collectLocalNamesReExportedAtModuleLevel(body);

  const functions: DirectiveFunction[] = [];
  for (const statement of body) {
    const declaration = readWorkflowDeclaration(statement);
    if (declaration?.type !== "FunctionDeclaration") continue;

    const name = declaration.id?.name;
    const bodyStatements = readWorkflowBlockStatements(declaration.body);
    if (name === undefined || bodyStatements === undefined || declaration.async !== true) {
      continue;
    }

    const directiveStatement = bodyStatements[0];
    const directive = readWorkflowDirective(directiveStatement);
    if (
      directive === undefined ||
      directiveStatement?.start === undefined ||
      directiveStatement.end === undefined
    ) {
      continue;
    }
    if (
      statement.start === undefined ||
      statement.end === undefined ||
      declaration.start === undefined ||
      declaration.end === undefined
    ) {
      continue;
    }

    const exportedByDeclaration = statement.type === "ExportNamedDeclaration";
    functions.push({
      directive,
      directiveEnd: directiveStatement.end,
      directiveStart: directiveStatement.start,
      exported: exportedByDeclaration || reExportedNames.has(name),
      exportPrefix: exportedByDeclaration ? "export " : "",
      name,
      rangeEnd: statement.end,
      rangeStart: statement.start,
    });
  }

  return functions;
}

function collectLocalNamesReExportedAtModuleLevel(
  body: readonly WorkflowAstNode[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of body) {
    if (!isLocalReExportDeclaration(statement)) continue;
    for (const specifier of statement.specifiers ?? []) {
      const localName = specifier.local?.name;
      if (localName !== undefined) names.add(localName);
    }
  }
  return names;
}

function isLocalReExportDeclaration(node: WorkflowAstNode): boolean {
  return (
    node.type === "ExportNamedDeclaration" &&
    node.exportKind !== "type" &&
    (node.declaration === undefined || node.declaration === null) &&
    (node.source === undefined || node.source === null)
  );
}

function createWorkflowStepProxySource(
  source: string,
  program: WorkflowAstProgram,
  functions: readonly DirectiveFunction[],
  idBase: string,
  authorizeSteps: boolean,
): string {
  const lines = [
    ...findExportedLiteralValueDeclarations(source, program),
    ...functions
      .filter((fn) => fn.directive === "use step")
      .map(
        (fn) =>
          `${fn.exported ? "export " : ""}var ${fn.name} = ${createStepProxy(idBase, fn.name, authorizeSteps)};`,
      ),
  ];

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function authorizationTwinId(idBase: string, name: string, enabled: boolean): string | undefined {
  if (!enabled || BUILTIN_STEP_NAMES.has(name)) return undefined;
  return createStepId(idBase, `${name}${AUTHORIZATION_STEP_SUFFIX}`);
}

function createStepProxy(idBase: string, name: string, authorizeSteps: boolean): string {
  const useStep = (id: string) =>
    `globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(id)})`;
  const proxy = useStep(createStepId(idBase, name));
  const twinId = authorizationTwinId(idBase, name, authorizeSteps);
  return twinId === undefined ? proxy : `workflowToolStep(${proxy}, ${useStep(twinId)})`;
}

function isEveDefinerCall(expression: unknown, eveBindings: ReadonlySet<string>): boolean {
  const call = unwrapWorkflowAstExpression(expression);
  if (call?.type !== "CallExpression") return false;
  const callee = call.callee;
  const binding = callee?.type === "MemberExpression" ? callee.object : callee;
  return binding?.type === "Identifier" && eveBindings.has(binding.name ?? "");
}

function readValueImportBindings(node: WorkflowAstNode): string[] {
  if (node.importKind === "type") return [];
  return (node.specifiers ?? [])
    .filter((specifier) => specifier.importKind !== "type")
    .map((specifier) => specifier.local?.name)
    .filter((name): name is string => name !== undefined);
}

function findModulePrunings(input: {
  readonly authored: boolean;
  readonly program: WorkflowAstProgram;
  readonly replacedStepStarts: ReadonlySet<number>;
  readonly source: string;
}): SourceReplacement[] {
  const removed = input.authored
    ? findUnusedEveDefinerDeclarations(input.program, input.replacedStepStarts)
    : undefined;
  const prunedStarts = new Set([...input.replacedStepStarts, ...(removed?.starts ?? [])]);
  return [...(removed?.replacements ?? []), ...findUnusedImportRemovals(input, prunedStarts)];
}

function findUnusedEveDefinerDeclarations(
  program: WorkflowAstProgram,
  replacedStepStarts: ReadonlySet<number>,
): { readonly replacements: SourceReplacement[]; readonly starts: ReadonlySet<number> } {
  const body = program.body ?? [];
  const eveBindings = collectEveDefinerBindings(body);
  if (eveBindings.size === 0) return { replacements: [], starts: new Set() };

  const removedNodes = new Set<WorkflowAstNode>();
  const removedNames = new Set<string>();
  const candidates = new Map<
    WorkflowAstNode,
    { readonly init: WorkflowAstNode; readonly name: string }
  >();

  for (const statement of body) {
    if (statement.start === undefined || statement.end === undefined) continue;
    if (statement.type === "ExportDefaultDeclaration") {
      if (isEveDefinerCall(statement.declaration, eveBindings)) removedNodes.add(statement);
      continue;
    }
    const declaration = readWorkflowDeclaration(statement);
    if (declaration?.type !== "VariableDeclaration" || declaration.declarations?.length !== 1) {
      continue;
    }
    const declarator = declaration.declarations[0]!;
    const name = declarator.id?.name;
    if (
      name !== undefined &&
      declarator.init != null &&
      isEveDefinerCall(declarator.init, eveBindings)
    ) {
      candidates.set(statement, { init: declarator.init, name });
    }
  }

  let changed = candidates.size > 0;
  while (changed) {
    changed = false;
    const referenced = new Set<string>();
    for (const statement of body) {
      if (
        removedNodes.has(statement) ||
        isLocalReExportDeclaration(statement) ||
        (statement.start !== undefined && replacedStepStarts.has(statement.start))
      ) {
        continue;
      }
      const candidate = candidates.get(statement);
      if (candidate === undefined) {
        collectAstReferencedIdentifiers(statement, referenced);
        continue;
      }
      const ownReferences = collectAstReferencedIdentifiers(candidate.init);
      ownReferences.delete(candidate.name);
      for (const name of ownReferences) referenced.add(name);
    }
    for (const [statement, candidate] of candidates) {
      if (referenced.has(candidate.name)) continue;
      removedNodes.add(statement);
      removedNames.add(candidate.name);
      candidates.delete(statement);
      changed = true;
    }
  }

  const replacements: SourceReplacement[] = [];
  for (const node of removedNodes) {
    replacements.push({ end: node.end!, start: node.start!, text: "" });
  }
  if (removedNames.size > 0) {
    for (const statement of body) {
      if (!isLocalReExportDeclaration(statement)) continue;
      if (statement.start === undefined || statement.end === undefined) continue;
      replacements.push(...rewriteLocalReExport(statement, removedNames));
    }
  }

  return {
    replacements,
    starts: new Set([...removedNodes].map((node) => node.start!)),
  };
}

function rewriteLocalReExport(
  statement: WorkflowAstNode,
  removedNames: ReadonlySet<string>,
): SourceReplacement[] {
  const specifiers = statement.specifiers ?? [];
  const kept = specifiers.filter(
    (specifier) =>
      specifier.exportKind === "type" || !removedNames.has(specifier.local?.name ?? ""),
  );
  if (kept.length === specifiers.length) return [];
  if (kept.length === 0) {
    return [{ end: statement.end!, start: statement.start!, text: "" }];
  }
  const rendered = kept.map((specifier) => {
    const typePrefix = specifier.exportKind === "type" ? "type " : "";
    const local = specifier.local?.name ?? "";
    const exported =
      typeof specifier.exported?.value === "string"
        ? JSON.stringify(specifier.exported.value)
        : (specifier.exported?.name ?? local);
    return `${typePrefix}${local === exported ? local : `${local} as ${exported}`}`;
  });
  return [
    {
      end: statement.end!,
      start: statement.start!,
      text: `export { ${rendered.join(", ")} };`,
    },
  ];
}

function collectEveDefinerBindings(body: readonly WorkflowAstNode[]): Set<string> {
  const bindings = new Set<string>();
  for (const statement of body) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = statement.source?.value;
    if (
      typeof source !== "string" ||
      !/^eve(?:\/|$)/.test(source) ||
      NON_DEFINER_EVE_SPECIFIERS.has(source)
    ) {
      continue;
    }
    for (const name of readValueImportBindings(statement)) bindings.add(name);
  }
  return bindings;
}

function findUnusedImportRemovals(
  input: { readonly program: WorkflowAstProgram; readonly source: string },
  excludedStarts: ReadonlySet<number>,
): SourceReplacement[] {
  const body = input.program.body ?? [];
  const referenced = new Set<string>();
  for (const statement of body) {
    if (statement.start !== undefined && excludedStarts.has(statement.start)) continue;
    collectAstReferencedIdentifiers(statement, referenced);
  }

  const removals: SourceReplacement[] = [];
  for (const statement of body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.start === undefined ||
      statement.end === undefined
    ) {
      continue;
    }
    const bindings = readValueImportBindings(statement);
    if (bindings.length > 0 && bindings.every((binding) => !referenced.has(binding))) {
      removals.push({
        end: extendRemovalEnd(input.source, statement.end),
        start: statement.start,
        text: "",
      });
    }
  }
  return removals;
}

function applySourceReplacements(
  source: string,
  replacements: readonly SourceReplacement[],
): string {
  let result = "";
  let cursor = 0;
  for (const replacement of [...replacements].sort((left, right) => left.start - right.start)) {
    result += source.slice(cursor, replacement.start);
    result += replacement.text;
    cursor = replacement.end;
  }
  return result + source.slice(cursor);
}

function findExportedLiteralValueDeclarations(
  source: string,
  program: WorkflowAstProgram,
): string[] {
  const reExportAliases = collectLocalReExportAliases(program);
  const declarations: string[] = [];

  for (const statement of program.body ?? []) {
    if (statement.start === undefined || statement.end === undefined) continue;

    if (statement.type === "ExportNamedDeclaration") {
      const declaration = statement.declaration;
      if (
        declaration?.type === "VariableDeclaration" &&
        declaration.kind === "const" &&
        (declaration.declarations ?? []).every(isLiteralValueDeclarator)
      ) {
        declarations.push(source.slice(statement.start, statement.end).trim());
      }
      continue;
    }

    if (statement.type !== "VariableDeclaration") continue;
    if (!LITERAL_DECLARATION_KINDS.has(statement.kind ?? "")) continue;

    for (const declarator of statement.declarations ?? []) {
      if (!isLiteralValueDeclarator(declarator)) continue;
      if (declarator.start === undefined || declarator.end === undefined) continue;
      const name = declarator.id?.name;
      const aliases = name === undefined ? undefined : reExportAliases.get(name);
      if (name === undefined || aliases === undefined || aliases.length === 0) continue;

      const clauses = aliases.map((exportedName) =>
        exportedName === name ? name : `${name} as ${exportedName}`,
      );
      declarations.push(
        `${statement.kind} ${source.slice(declarator.start, declarator.end).trim()};\nexport { ${clauses.join(", ")} };`,
      );
    }
  }

  return declarations;
}

function collectLocalReExportAliases(program: WorkflowAstProgram): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const statement of program.body ?? []) {
    if (!isLocalReExportDeclaration(statement)) continue;
    for (const specifier of statement.specifiers ?? []) {
      const localName = specifier.local?.name;
      if (localName === undefined) continue;
      const exportedName = specifier.exported?.name ?? localName;
      if (exportedName === undefined) continue;
      aliases.set(localName, [...(aliases.get(localName) ?? []), exportedName]);
    }
  }
  return aliases;
}

function isLiteralValueDeclarator(declarator: WorkflowAstNode): boolean {
  return isLiteralValueExpression(declarator.init);
}

function isLiteralValueExpression(expression: unknown): boolean {
  const node = unwrapWorkflowAstExpression(expression);
  if (node === undefined) return false;

  if (node.type === "Literal") {
    return (
      node.value === null ||
      typeof node.value === "boolean" ||
      typeof node.value === "number" ||
      typeof node.value === "string"
    );
  }
  if (node.type === "TemplateLiteral" && (node.expressions ?? []).length === 0) return true;
  return (
    node.type === "UnaryExpression" &&
    isWorkflowAstNode(node.argument) &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number"
  );
}

function extendRemovalEnd(source: string, end: number): number {
  let cursor = end;
  while (cursor < source.length && (source[cursor] === " " || source[cursor] === "\t")) {
    cursor += 1;
  }
  if (source[cursor] === "\r" && source[cursor + 1] === "\n") return cursor + 2;
  if (source[cursor] === "\n") return cursor + 1;
  return cursor;
}

export function stripJavaScriptExtension(path: string): string {
  return path.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

export function createWorkflowId(idBase: string, functionName: string): string {
  return `workflow//${idBase}//${functionName}`;
}

function createStepId(idBase: string, functionName: string): string {
  if (BUILTIN_STEP_NAMES.has(functionName)) return functionName;
  return `step//${idBase}//${functionName}`;
}

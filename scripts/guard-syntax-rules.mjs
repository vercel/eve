import { createRequire } from "node:module";
import { join, posix as posixPath, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { isTypeOnlyImportClause, lineOf, unwrapParens } from "./guard-ast.mjs";

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const EVE_SRC = "packages/eve/src/";
const EVE_TESTING_DIR = "packages/eve/src/testing/";
const EVE_SYNCED_EXTENSION_RE =
  /^packages\/eve\/src\/(?:extensions\/[^/]+|computer-use)\/extension\//;

const isTestFile = (posix) => /\.test\.[cm]?[jt]sx?$/.test(posix);

function aliasOfSpecifier(file, specifier) {
  if (!specifier.startsWith(".")) return specifier;
  const resolved = posixPath.normalize(posixPath.join(posixPath.dirname(file), specifier));
  return resolved.startsWith(EVE_SRC) ? `#${resolved.slice(EVE_SRC.length)}` : resolved;
}

function walkAst(root, fn) {
  const visit = (node) => {
    fn(node);
    node.forEachChild(visit);
  };
  visit(root);
}

function push(violations, rule, file, ast, node, message) {
  violations.push({ rule, file: file.posix, line: lineOf(ast, node), message });
}

function checkImports(file, violations, rule, messageFor) {
  const ast = file.getAst();
  for (const imp of file.getImports().imports) {
    const message = messageFor(imp, aliasOfSpecifier(file.posix, imp.specifier));
    if (message !== undefined) push(violations, rule, file, ast, imp.node, message);
  }
}

function staticPropertyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text;
  if (
    ts.isComputedPropertyName(name) &&
    (ts.isStringLiteral(name.expression) || ts.isNoSubstitutionTemplateLiteral(name.expression))
  )
    return name.expression.text;
  return undefined;
}

function calleeName(expr) {
  const target = unwrapParens(expr);
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  return undefined;
}

function stringTextOfNode(node) {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  )
    return node.text;
  return undefined;
}

function isIdentifierRef(node, names, { skipPropertyAccess = false } = {}) {
  if (!ts.isIdentifier(node) || !names.has(node.text)) return false;
  const p = node.parent;
  if (skipPropertyAccess && ts.isPropertyAccessExpression(p) && p.name === node) return false;
  return !(
    (ts.isPropertyAssignment(p) && p.name === node) ||
    (ts.isPropertySignatureDeclaration(p) && p.name === node)
  );
}

function isAsTypeName(node, name) {
  return (
    ts.isAsExpression(node) &&
    ts.isTypeReferenceNode(node.type) &&
    ts.isIdentifier(node.type.typeName) &&
    node.type.typeName.text === name
  );
}

function checkStringLiteralRule(file, needle, rule, message, violations) {
  if (!file.content.includes(needle)) return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    const str = stringTextOfNode(node);
    if (str !== undefined && str.includes(needle)) push(violations, rule, file, ast, node, message);
  });
}

const ASSIGNMENT_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

// ---------- Rule 13: spread-ternary object composition ----------

export function checkRule13(file, state) {
  const spreadIdx = file.content.indexOf("...");
  if (spreadIdx === -1 || file.content.indexOf("?", spreadIdx) === -1) return;
  let count = 0;
  walkAst(file.getAst(), (node) => {
    if (!ts.isSpreadAssignment(node)) return;
    const inner = unwrapParens(node.expression);
    if (
      ts.isConditionalExpression(inner) &&
      ts.isObjectLiteralExpression(unwrapParens(inner.whenTrue)) &&
      ts.isObjectLiteralExpression(unwrapParens(inner.whenFalse))
    )
      count++;
  });
  if (count > 0) state.current.set(file.posix, count);
}

// ---------- Rule 19: AsyncLocalStorage / node:async_hooks usage ----------

export function checkRule19(file, state) {
  if (!file.content.includes("AsyncLocalStorage") && !file.content.includes("async_hooks")) return;
  const ast = file.getAst();
  const record = (node) => {
    state.current.add(file.posix);
    if (!state.lines.has(file.posix)) state.lines.set(file.posix, lineOf(ast, node));
  };
  for (const imp of file.getImports().imports) {
    if (
      !imp.isTypeOnly &&
      (imp.specifier === "node:async_hooks" || imp.specifier === "async_hooks")
    ) {
      record(imp.node);
    }
  }
  walkAst(ast, (node) => {
    if (ts.isNewExpression(node) && calleeName(node.expression) === "AsyncLocalStorage") {
      record(node);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      calleeName(node.expression) === "nodeBuiltin" &&
      node.arguments.length > 0
    ) {
      const mod = stringTextOfNode(node.arguments[0]);
      if (mod === "node:async_hooks" || mod === "async_hooks") {
        record(node);
      }
    }
  });
}

// ---------- Rule 21: authored `name:` (or `id:`) on define* calls ----------

const DEFINE_FNS = [
  "defineAgent",
  "defineEval",
  "defineMcpClientConnection",
  "defineSandbox",
  "defineSchedule",
  "defineSkill",
  "defineTool",
];
const DEFINE_FN_SET = new Set(DEFINE_FNS);
const FORBIDDEN_KEYS_BY_FN = { defineEval: new Set(["name", "id"]) };
const DEFAULT_FORBIDDEN_KEYS = new Set(["name"]);
const AUTHORED_PATH_RE = /(^|\/)(apps\/(?:[^/]+\/)?[^/]+\/(agent|evals)|agent|evals)\//;

export function checkRule21(file, allowlist, violations) {
  if (!AUTHORED_PATH_RE.test(file.posix) || allowlist.has(file.posix)) return;
  if (!DEFINE_FNS.some((fn) => file.content.includes(fn))) return;
  const ast = file.getAst();
  const derivedName =
    file.posix
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? "<filename>";
  walkAst(ast, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    const fn = node.expression.text;
    if (!DEFINE_FN_SET.has(fn) || node.arguments.length === 0) return;
    const firstArg = unwrapParens(node.arguments[0]);
    if (!ts.isObjectLiteralExpression(firstArg)) return;
    const forbidden = FORBIDDEN_KEYS_BY_FN[fn] ?? DEFAULT_FORBIDDEN_KEYS;
    for (const prop of firstArg.properties) {
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
      const key = staticPropertyName(prop.name);
      if (key !== undefined && forbidden.has(key)) {
        push(
          violations,
          21,
          file,
          ast,
          prop,
          `authored ${fn}({ ${key}: ... }) — derive the identifier from the file path instead. Adding an authored \`${key}\` creates a redundant source of truth that can drift from the path. Remove the field; the framework derives "${derivedName}" automatically.`,
        );
        break;
      }
    }
  });
}

// ---------- Rule 23: `as unknown as T` double casts ----------

export function checkRule23(file, state) {
  if (!file.content.includes("unknown") || !/\bas\b/.test(file.content)) return;
  let count = 0;
  walkAst(file.getAst(), (node) => {
    if (!ts.isAsExpression(node)) return;
    const inner = unwrapParens(node.expression);
    if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) count++;
  });
  if (count > 0) state.current.set(file.posix, count);
}

// ---------- Rule 25: install/reset/clear runtime session in test bodies ----------

const RUNTIME_SESSION_FNS = new Set([
  "installBundledCompiledArtifacts",
  "resetBundledCompiledArtifacts",
  "clearProcessDefaultRuntimeSession",
]);

export function checkRule25(file, state) {
  if (
    !file.content.includes("BundledCompiledArtifacts") &&
    !file.content.includes("clearProcessDefaultRuntimeSession")
  )
    return;
  let count = 0;
  walkAst(file.getAst(), (node) => {
    if (ts.isCallExpression(node) && RUNTIME_SESSION_FNS.has(calleeName(node.expression) ?? ""))
      count++;
  });
  if (count > 0 && !state.allowlist.has(file.posix)) state.new.set(file.posix, count);
}

// ---------- Rule 26: `loadContext() as ContextContainer` ----------

export function checkRule26(file, violations) {
  if (!file.content.includes("loadContext") || !file.content.includes("ContextContainer")) return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (!isAsTypeName(node, "ContextContainer")) return;
    const inner = unwrapParens(node.expression);
    if (
      ts.isCallExpression(inner) &&
      inner.arguments.length === 0 &&
      calleeName(inner.expression) === "loadContext"
    ) {
      push(
        violations,
        26,
        file,
        ast,
        node,
        `\`loadContext() as ContextContainer\` cast detected. Pass \`ctx: ContextContainer\` as an explicit parameter instead — the cast hides the runtime invariant behind a TypeScript assertion and creates an implicit AsyncLocalStorage dependency.`,
      );
    }
  });
}

// ---------- Rule 27: hook return shapes have no `state` field ----------

const HOOK_DEFINITIONS_PATH = "packages/eve/src/definitions/authoring/hook.ts";

function checkRule27(file, violations) {
  if (file.posix !== HOOK_DEFINITIONS_PATH) return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (ts.isPropertySignatureDeclaration(node) && staticPropertyName(node.name) === "state") {
      push(
        violations,
        27,
        file,
        ast,
        node,
        `\`state:\` field detected on a hook type definition. Hook return shapes must not carry a parallel state-patch channel — durable state goes through \`ctx.eve\`. Remove the \`state\` field; if the hook truly needs to persist something across turns, write it to a context key via \`ctx.eve.set(...)\` instead.`,
      );
    }
  });
}

// ---------- Rule 28: scaffold layer dependency whitelist ----------

const SCAFFOLD_PREFIX = "packages/eve/src/setup/scaffold/";
const SCAFFOLD_ALLOWED_IMPORTS = new Set(["@eve/catalog"]);

export function checkRule28(file, violations) {
  if (!file.posix.startsWith(SCAFFOLD_PREFIX) || isTestFile(file.posix)) return;
  checkImports(file, violations, 28, (imp) => {
    const spec = imp.specifier;
    if (!spec.startsWith("node:") && !spec.startsWith(".") && !SCAFFOLD_ALLOWED_IMPORTS.has(spec)) {
      return `import from "${spec}" not allowed in the packages/eve/src/setup/scaffold source layer. Scaffold modules allow only node:* builtins, relative files, and @eve/catalog. Keep runtime, compiler, terminal UI, and provider SDK dependencies in their owning package.`;
    }
  });
}

// ---------- Rule 33: namespaced Workflow runtime boundary ----------

const RAW_WORKFLOW_RUNTIME_SPECIFIER_RE =
  /^(?:@workflow\/core\/runtime(?:\/.+)?|workflow\/(?:api|runtime))$/;
const WORKFLOW_RUNTIME_FACADES = new Set([
  "packages/eve/src/hosts/workflow/runtime/quickjs-assets.ts",
  "packages/eve/src/hosts/workflow/runtime/runtime.ts",
]);
const WORKFLOW_QUEUE_NAMESPACE_MODULE =
  "packages/eve/src/hosts/workflow/runtime/queue-namespace.ts";

function isProcessEnv(expr) {
  const target = unwrapParens(expr);
  return (
    ts.isPropertyAccessExpression(target) &&
    ts.isIdentifier(target.expression) &&
    target.expression.text === "process" &&
    target.name.text === "env"
  );
}

function isWorkflowQueueNamespaceEnvTarget(lhs) {
  const target = unwrapParens(lhs);
  if (
    ts.isPropertyAccessExpression(target) &&
    target.name.text === "WORKFLOW_QUEUE_NAMESPACE" &&
    isProcessEnv(target.expression)
  )
    return true;
  if (ts.isElementAccessExpression(target) && isProcessEnv(target.expression)) {
    const arg = unwrapParens(target.argumentExpression);
    return (
      (ts.isStringLiteralLikeNode(arg) && arg.text === "WORKFLOW_QUEUE_NAMESPACE") ||
      (ts.isIdentifier(arg) && arg.text === "WORKFLOW_QUEUE_NAMESPACE_ENV")
    );
  }
  return false;
}

function checkRule33(file, violations) {
  if (!file.posix.startsWith(EVE_SRC)) return;
  if (!WORKFLOW_RUNTIME_FACADES.has(file.posix) && file.content.includes("workflow")) {
    checkImports(file, violations, 33, (imp) =>
      !imp.isTypeOnly && RAW_WORKFLOW_RUNTIME_SPECIFIER_RE.test(imp.specifier)
        ? `imports the raw Workflow runtime. Import from "#hosts/workflow/runtime/runtime.js" to preserve eve's single Workflow runtime package identity.`
        : undefined,
    );
  }
  if (
    file.posix !== WORKFLOW_QUEUE_NAMESPACE_MODULE &&
    file.content.includes("WORKFLOW_QUEUE_NAMESPACE")
  ) {
    const ast = file.getAst();
    walkAst(ast, (node) => {
      if (
        ts.isBinaryExpression(node) &&
        ASSIGNMENT_OPERATORS.has(node.operatorToken.kind) &&
        isWorkflowQueueNamespaceEnvTarget(node.left)
      ) {
        push(
          violations,
          33,
          file,
          ast,
          node,
          `writes WORKFLOW_QUEUE_NAMESPACE outside the canonical namespace module. Use installEveWorkflowQueueNamespace() so every queue surface derives the same agent-scoped value.`,
        );
      }
    });
  }
}

// ---------- Rule 37: instrumentation lifecycle provider boundary ----------

const INSTRUMENTATION_LIFECYCLE_CONTRACT = "packages/eve/src/instrumentation/lifecycle.ts";
const HARNESS_RUNTIME_IMPORTS = new Map([
  ["InstrumentationAttempt", "type"],
  ["InstrumentationStepScope", "type"],
  ["SessionInstrumentation", "type"],
]);
const EXECUTION_INSTRUMENTATION_IMPORTS = new Map([
  [
    "#instrumentation/runtime.js",
    new Map([
      ["bindSessionInstrumentation", "value"],
      ["ExecutionInstrumentation", "type"],
      ["initializeSessionInstrumentation", "value"],
    ]),
  ],
  ["#instrumentation/state.js", new Map([["preserveSerializedInstrumentationState", "value"]])],
]);

function hasOnlyAllowedNamedImports(node, allowed) {
  if (!ts.isImportDeclaration(node)) return false;
  const clause = node.importClause;
  if (
    clause === undefined ||
    clause.name !== undefined ||
    clause.namedBindings === undefined ||
    !ts.isNamedImports(clause.namedBindings) ||
    clause.namedBindings.elements.length === 0
  )
    return false;
  return clause.namedBindings.elements.every((el) => {
    const imported = el.propertyName?.text ?? el.name.text;
    const actualKind = isTypeOnlyImportClause(clause) || el.isTypeOnly ? "type" : "value";
    return allowed.get(imported) === actualKind;
  });
}

function checkRule37(file, violations) {
  const productionHarness =
    file.posix.startsWith("packages/eve/src/harness/") && !isTestFile(file.posix);
  const productionExecution =
    ["execution/", "hosts/"].some((dir) => file.posix.startsWith(`${EVE_SRC}${dir}`)) &&
    !isTestFile(file.posix);
  if (
    file.posix !== INSTRUMENTATION_LIFECYCLE_CONTRACT &&
    !productionHarness &&
    !productionExecution
  )
    return;
  checkImports(file, violations, 37, (imp) => {
    const spec = imp.specifier;
    if (
      file.posix === INSTRUMENTATION_LIFECYCLE_CONTRACT &&
      (spec === "ai" || spec.startsWith("ai/"))
    ) {
      return `imports from "ai". Lifecycle event payloads are eve's own shape, so an AI SDK type reaching them makes an SDK upgrade a breaking change for every provider. Add an eve type here and map to it in ai-sdk-hook-bridge.ts.`;
    }
    if (productionHarness) {
      if (spec.startsWith("#instrumentation/tracing/"))
        return `imports "${spec}" directly. Tracing implementation belongs behind the bound instrumentation facade.`;
      if (spec.startsWith("#instrumentation/") && spec !== "#instrumentation/runtime.js")
        return `imports "${spec}" directly. Harness code may consume instrumentation only through the bound SessionInstrumentation facade from "#instrumentation/runtime.js".`;
      if (
        spec === "#instrumentation/runtime.js" &&
        !hasOnlyAllowedNamedImports(imp.statement, HARNESS_RUNTIME_IMPORTS)
      )
        return `imports unsupported instrumentation runtime bindings. Harness code may use only the SessionInstrumentation, InstrumentationStepScope, and InstrumentationAttempt types.`;
      if (spec.startsWith("@opentelemetry/"))
        return `imports OpenTelemetry directly. OTel implementation belongs behind the bound instrumentation facade.`;
    }
    if (
      productionExecution &&
      spec.startsWith("#instrumentation/") &&
      !spec.startsWith("#instrumentation/tracing/") &&
      !hasOnlyAllowedNamedImports(
        imp.statement,
        EXECUTION_INSTRUMENTATION_IMPORTS.get(spec) ?? new Map(),
      )
    ) {
      return `imports unsupported instrumentation bindings from "${spec}". Execution may use only session binding/initialization, the ExecutionInstrumentation type, and cancellation-state preservation.`;
    }
  });
}

// ---------- Rule 43: executor-neutral session plumbing ----------

const RULE43_GENERIC_SESSION_FILES = new Set([
  "packages/eve/src/execution/session-inbox/inbox.ts",
  "packages/eve/src/execution/session/input-queue.ts",
  "packages/eve/src/execution/session/state-cursor.ts",
]);

export function checkRule43(file, violations) {
  if (!RULE43_GENERIC_SESSION_FILES.has(file.posix)) return;
  checkImports(file, violations, 43, (_imp, resolved) =>
    resolved.startsWith("#subagents/")
      ? "generic session plumbing imports the subagent executor. Move executor-specific behavior to composition roots or subagent-owned modules."
      : undefined,
  );
}

// ---------- Rule 44: sandbox providers use the public provider contract ----------

const SANDBOX_PROVIDER_DIRS = [
  "packages/eve/src/sandbox/runtime/bindings/",
  "packages/eve/src/sandbox/providers/",
];
const SANDBOX_CORE_IMPORT_RE =
  /^#(?:sandbox\/(?:provider|state|development-lazy-prewarm|ensure|prepared-artifacts|prewarm|registry)|sandbox\/runtime\/(?:active-connections|session|logging-session)|execution\/tool-session\/.+|shared\/sandbox-(?:provider|session|write-files))\.js$/;
const SANDBOX_CORE_IMPORT_EXEMPTIONS = new Map([
  ["packages/eve/src/sandbox/providers/default.ts", new Set(["#sandbox/state.js"])],
]);

export function checkRule44(file, violations) {
  if (
    !SANDBOX_PROVIDER_DIRS.some((dir) => file.posix.startsWith(dir)) ||
    file.posix.endsWith(".test.ts")
  )
    return;
  const exemptions = SANDBOX_CORE_IMPORT_EXEMPTIONS.get(file.posix);
  checkImports(file, violations, 44, (_imp, resolved) =>
    SANDBOX_CORE_IMPORT_RE.test(resolved) && !exemptions?.has(resolved)
      ? "Sandbox providers reach the provider contract only through #public/sandbox/* and may not import core sandbox modules. Use the public contract, or an engine helper such as another binding module."
      : undefined,
  );
  if (!file.posix.startsWith("packages/eve/src/sandbox/providers/")) return;
  let hasDefine = false;
  let hasCreate = false;
  walkAst(file.getAst(), (node) => {
    if (ts.isCallExpression(node) && calleeName(node.expression) === "defineSandboxProvider")
      hasDefine = true;
    if (ts.isIdentifier(node) && node.text === "createSandboxEnvironment") hasCreate = true;
  });
  if (!hasDefine)
    violations.push({
      rule: 44,
      file: file.posix,
      message: "Built-in sandbox providers must use defineSandboxProvider().",
    });
  if (hasCreate)
    violations.push({
      rule: 44,
      file: file.posix,
      message:
        "Built-in sandbox providers must not bypass defineSandboxProvider() through createSandboxEnvironment().",
    });
}

// ---------- Rule 45: provided tools use only public entry points ----------

const PROVIDED_TOOLS_DIR = "packages/eve/src/tools/provided/";
const PROVIDED_WORKFLOW_TOOLS_DIR = "packages/eve/src/hosts/workflow/tools/provided/";
const PROVIDED_WORKFLOW_TOOL_IMPORTS = new Set(["#services/provided-workflow-tools.js"]);
const AGENT_TOOL_BODY_PATH = "packages/eve/src/hosts/workflow/subagents/workflow.ts";
const EVE_PUBLIC_ENTRY_SPECIFIERS = new Set(
  Object.values(require(join(REPO_ROOT, "packages/eve/package.json")).exports)
    .map((target) => {
      const types =
        typeof target === "object" && target !== null ? Reflect.get(target, "types") : undefined;
      const match = typeof types === "string" ? /^\.\/dist\/src\/(.+)\.d\.ts$/.exec(types) : null;
      return match === null ? undefined : `#${match[1]}.js`;
    })
    .filter((spec) => spec !== undefined),
);
const PROVIDED_TOOL_EXTRA_IMPORTS = new Set(["@workflow/core", "#tools/schema.js"]);
const PROVIDED_TASK_TOOL_FILES = new Set([
  "packages/eve/src/tools/provided/task-cancel.ts",
  "packages/eve/src/tools/provided/task-wait.ts",
]);

function checkRule45(file, allowlist, violations) {
  const provided =
    [PROVIDED_TOOLS_DIR, PROVIDED_WORKFLOW_TOOLS_DIR].some((prefix) =>
      file.posix.startsWith(prefix),
    ) && !isTestFile(file.posix);
  if (!provided && file.posix !== AGENT_TOOL_BODY_PATH) return;
  if (allowlist.has(file.posix) || PROVIDED_TASK_TOOL_FILES.has(file.posix)) return;
  checkImports(file, violations, 45, (imp) => {
    const spec = imp.specifier;
    if (
      !EVE_PUBLIC_ENTRY_SPECIFIERS.has(spec) &&
      !PROVIDED_TOOL_EXTRA_IMPORTS.has(spec) &&
      !PROVIDED_WORKFLOW_TOOL_IMPORTS.has(spec) &&
      !spec.startsWith("#tools/provided/") &&
      !spec.startsWith("./")
    ) {
      return `imports "${spec}", which is not a public eve entry point. Provided tools use only the API authors have: import from the matching entry in packages/eve/package.json "exports" (for example "#public/tools/index.js" for eve/tools), or make the capability public first.`;
    }
  });
}

// ---------- Rule 46: tasks own their records and model text ----------

const TASK_RENDER_FILE = "packages/eve/src/execution/tasks/render.ts";
const CHECKPOINT_MIGRATIONS_FILE =
  "packages/eve/src/backcompat/checkpoints/checkpoint-migrations.ts";
const TASK_MODEL_MARKERS = ["<task_result", "[Tasks]", "Started task ", "Sent to task "];

function checkRule46(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || file.posix.endsWith(".test.ts")) return;
  const checkKey = file.posix !== CHECKPOINT_MIGRATIONS_FILE && file.content.includes("eve.work");
  const checkMarkers =
    file.posix !== TASK_RENDER_FILE && TASK_MODEL_MARKERS.some((m) => file.content.includes(m));
  if (!checkKey && !checkMarkers) return;

  const ast = file.getAst();
  walkAst(ast, (node) => {
    const str = stringTextOfNode(node);
    if (str !== undefined) {
      if (checkKey && str === "eve.work") {
        push(
          violations,
          46,
          file,
          ast,
          node,
          "names legacy eve.work running-work state outside backcompat/checkpoints/checkpoint-migrations.ts. Store workflow tool state in unified TurnState continuations.",
        );
      }
      if (checkMarkers) {
        const marker = TASK_MODEL_MARKERS.find((candidate) => str.includes(candidate));
        if (marker !== undefined) {
          push(
            violations,
            46,
            file,
            ast,
            node,
            `writes the model-facing task text "${marker}" outside execution/tasks/render.ts. Keep every string the model reads about tasks in the renderer and import it from there.`,
          );
        }
      }
    }
  });
}

// ---------- Rule 47: one caller-reply site ----------

const CALLER_REPLY_EXEMPT = new Set([
  "packages/eve/src/hosts/workflow/subagents/parent-notification.ts",
  "packages/eve/src/execution/session/program.ts",
  "packages/eve/src/execution/session/finalization.ts",
]);
const CALLER_REPLY_FNS = new Set(["notifyTurnCallerStep", "notifyCancelledTaskCallerStep"]);

function checkRule47(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    file.posix.endsWith(".test.ts") ||
    CALLER_REPLY_EXEMPT.has(file.posix) ||
    !file.content.includes("CallerStep")
  )
    return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (ts.isCallExpression(node) && CALLER_REPLY_FNS.has(calleeName(node.expression) ?? "")) {
      push(
        violations,
        47,
        file,
        ast,
        node,
        "sends a caller's reply outside execution/session/program.ts and execution/session/finalization.ts. A turn replies to its caller only at its real end, which the session program owns; finalization replies when the session ends.",
      );
    }
  });
}

// ---------- Rule 49: provided tools carry framework tool identity ----------

const FRAMEWORK_TOOL_DIRS = [
  "packages/eve/src/tools/provided/",
  "packages/eve/src/tools/framework/",
];
const TOOL_DEFINITION_FNS = new Set(["defineTool", "defineWorkflowTool", "stampToolDefinition"]);

function checkRule49(file, violations) {
  if (
    !FRAMEWORK_TOOL_DIRS.some((dir) => file.posix.startsWith(dir)) ||
    !file.posix.endsWith(".ts") ||
    file.posix.endsWith(".test.ts")
  )
    return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      TOOL_DEFINITION_FNS.has(node.expression.text)
    ) {
      const parent = node.parent;
      if (
        !ts.isCallExpression(parent) ||
        !ts.isIdentifier(parent.expression) ||
        parent.expression.text !== "frameworkTool"
      ) {
        push(
          violations,
          49,
          file,
          ast,
          node,
          "Wrap provided tool definitions in frameworkTool(definition), so renamed tools remain marked in traces.",
        );
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const props = new Map();
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = staticPropertyName(prop.name);
        if (key !== undefined) props.set(key, prop.initializer);
      }
      if (
        props.has("frameworkAction") &&
        props.get("frameworkTool")?.kind !== ts.SyntaxKind.TrueKeyword
      ) {
        push(
          violations,
          49,
          file,
          ast,
          node,
          "Framework harness tools must declare frameworkTool: true.",
        );
      }
    }
  });
}

// ---------- Rule 50: the human-in-the-loop lifecycle has one seam ----------

const HUMAN_INPUT_DIR = "packages/eve/src/harness/hitl/";
const HITL_PUBLIC_MODULES = new Set([
  "#harness/hitl/index.js",
  "#harness/hitl/view.js",
  "#harness/hitl/approval-prompt.js",
  "#harness/hitl/budget-request.js",
  "#harness/hitl/relays.js",
  "#harness/hitl/sign-ins.js",
]);
const HITL_REQUESTS_READERS = new Set([
  "packages/eve/src/harness/session-machine/commit.ts",
  "packages/eve/src/backcompat/checkpoints/checkpoint-migrations.ts",
]);

export function checkRule50(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    file.posix.startsWith(HUMAN_INPUT_DIR) ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    isTestFile(file.posix) ||
    !file.content.includes("hitl/")
  )
    return;
  checkImports(file, violations, 50, (_imp, resolved) => {
    if (!resolved.startsWith("#harness/hitl/") || HITL_PUBLIC_MODULES.has(resolved)) return;
    if (resolved === "#harness/hitl/requests.js" && HITL_REQUESTS_READERS.has(file.posix)) return;
    return "imports the human-in-the-loop lifecycle's internals. Reach it through `#harness/hitl/index.js`, or use the read-only `#harness/hitl/view.js` from workflow bodies.";
  });
}

// ---------- Rule 51: the kernel builds session facts ----------

const SESSION_MACHINE_DIR = "packages/eve/src/harness/session-machine/";
const FACT_BUILDER_MODULES = new Set([
  "#harness/facts.js",
  "#harness/call-facts.js",
  "#harness/interaction-facts.js",
]);
const KERNEL_COMMIT_MODULE = "#harness/session-machine/commit.js";
const MACHINE_PRIVATE_MODULES = new Set(["#harness/session-machine/state.js"]);
const FACT_BUILDER_FILES = new Set([
  "packages/eve/src/harness/facts.ts",
  "packages/eve/src/harness/call-facts.ts",
  "packages/eve/src/harness/interaction-facts.ts",
]);
const FACT_VALUE_HELPERS = new Set([
  "announcedKind",
  "callProgress",
  "capabilityOf",
  "defined",
  "errorInfoOf",
  "signInInteractionId",
  "signInRequest",
  "toJsonValue",
  "usageOf",
]);
const FACT_READER_PREFIXES = [
  "packages/eve/src/backcompat/v26/history.ts",
  "packages/eve/src/backcompat/v26/legacy-session/snapshot.ts",
  "packages/eve/src/instrumentation/",
  "packages/eve/src/client/",
  "packages/eve/src/evals/",
  "packages/eve/src/cli/",
];
const COMMIT_OF_IDENT = new Set(["commitOf"]);

export function checkRule51(file, inlineFactTypes, state) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    file.posix.startsWith(SESSION_MACHINE_DIR) ||
    file.posix.startsWith(HUMAN_INPUT_DIR) ||
    file.posix.startsWith("packages/eve/src/protocol/") ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    file.posix.endsWith(".test.ts") ||
    file.posix.includes("/test/")
  )
    return;

  const checkPrivateImport = file.content.includes("session-machine/");
  const isReader =
    FACT_BUILDER_FILES.has(file.posix) ||
    FACT_READER_PREFIXES.some((prefix) => file.posix.startsWith(prefix));
  const checkFacts =
    !isReader &&
    (file.content.includes("facts") ||
      file.content.includes("commit") ||
      file.content.includes("Commit") ||
      file.content.includes("fact") ||
      file.content.includes("type"));
  if (!checkPrivateImport && !checkFacts) return;

  const ast = file.getAst();
  let count = 0;
  for (const imp of file.getImports().imports) {
    const resolved = aliasOfSpecifier(file.posix, imp.specifier);
    if (MACHINE_PRIVATE_MODULES.has(resolved)) {
      push(
        state.violations,
        51,
        file,
        ast,
        imp.node,
        "imports the session machine's private state or event builders. Read execution state through `#harness/session-machine/view.js`; change it with a transition.",
      );
    }
    if (isReader || imp.isTypeOnly || !ts.isImportDeclaration(imp.statement)) continue;
    const bindings = imp.statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const valueNames = bindings.elements
      .filter((el) => !el.isTypeOnly)
      .map((el) => el.propertyName?.text ?? el.name.text);
    if (resolved === KERNEL_COMMIT_MODULE)
      count += valueNames.filter((name) => name === "transition").length;
    else if (FACT_BUILDER_MODULES.has(resolved))
      count += valueNames.filter((name) => !FACT_VALUE_HELPERS.has(name)).length;
  }
  if (isReader) return;

  walkAst(ast, (node) => {
    if (
      (ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "fact" &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteralLikeNode(node.arguments[0])) ||
      isIdentifierRef(node, COMMIT_OF_IDENT) ||
      isAsTypeName(node, "Commit") ||
      (ts.isPropertyAssignment(node) &&
        staticPropertyName(node.name) === "type" &&
        ts.isStringLiteralLikeNode(node.initializer) &&
        inlineFactTypes.has(node.initializer.text))
    )
      count++;
  });
  if (count > 0) state.current.set(file.posix, count);
}

// ---------- Rule 52: tracing library boundary ----------

const ALLOWED_AGENT_RUNS_IMPORTS = new Set([
  "@vercel/agent-runs",
  "@vercel/agent-runs/delegation",
  "@vercel/agent-runs/otel",
  "@vercel/agent-runs/ai-sdk",
]);

function checkRule52(file, violations) {
  if (file.posix.startsWith("packages/tracing/src/")) {
    checkImports(file, violations, 52, (imp, resolved) =>
      imp.specifier.startsWith("#") ||
      (imp.specifier.startsWith(".") && !resolved.startsWith("packages/tracing/src/"))
        ? "Tracing library imports must stay inside the library or use an external package. Host integration belongs in the host."
        : undefined,
    );
    return;
  }
  if (
    file.posix.startsWith("packages/eve/") &&
    (file.content.includes("agent-runs") || file.content.includes("tracing"))
  ) {
    checkImports(file, violations, 52, (imp, resolved) => {
      const spec = imp.specifier;
      const privateImport =
        (spec.startsWith("@vercel/agent-runs/") && !ALLOWED_AGENT_RUNS_IMPORTS.has(spec)) ||
        (spec.startsWith(".") && resolved.startsWith("packages/tracing/"));
      return privateImport
        ? "Import the tracing library from @vercel/agent-runs (or /delegation, /otel, /ai-sdk), not its private modules."
        : undefined;
    });
  }
}

// ---------- Rules 53 & 54: legacy-session ingress & standalone session event contract ----------

const LEGACY_INGRESS_FILES = new Set([
  "packages/eve/src/hosts/workflow/session-inbox/resume.ts",
  "packages/eve/src/execution/connections/callback-route.ts",
  "packages/eve/src/eve-channel/index.ts",
]);
const CONTRACT_DIR = "packages/eve/src/protocol/session-events/";
const FOLD_DIR = "packages/eve/src/protocol/session-projection/";
const CONTRACT_SPECIFIER_RE = /^(?:#protocol\/session-(?:events|projection)\/|\.\.?\/)/;
const SCHEMA_FILE_RE =
  /^packages\/eve\/src\/protocol\/session-events\/(?:common|schemas|families\/[^/]+-schemas)\.ts$/;
const SCHEMA_SPECIFIER_RE =
  /session-events\/(?:common|schemas|families\/[^/]+-schemas)\.js$|^\.\.?\/(?:common|schemas)\.js$|^\.\/families\/[^/]+-schemas\.js$/;
const READER_FILE_RE =
  /^packages\/eve\/src\/(?:protocol\/session-events\/(?:catalog|envelope|facts|guards|index)\.ts$|protocol\/session-projection\/|public\/events\/|client\/)/;

export function checkRule53(file, violations) {
  if (isTestFile(file.posix)) return;
  if (
    !file.posix.includes("/backcompat/v26/legacy-session/") &&
    !file.posix.includes("/testing/") &&
    !LEGACY_INGRESS_FILES.has(file.posix) &&
    file.content.includes("legacy-session/")
  ) {
    checkImports(file, violations, 53, (imp) =>
      imp.specifier.includes("legacy-session/")
        ? "Legacy session import belongs at ingress; current execution must consume only normalized session state."
        : undefined,
    );
  }
  const inContract = file.posix.startsWith(CONTRACT_DIR) || file.posix.startsWith(FOLD_DIR);
  const isReader = READER_FILE_RE.test(file.posix);
  if (!inContract && !isReader) return;

  const ast = file.getAst();
  for (const imp of file.getImports().imports) {
    const spec = imp.specifier;
    if (
      inContract &&
      !CONTRACT_SPECIFIER_RE.test(spec) &&
      !(spec === "zod" && SCHEMA_FILE_RE.test(file.posix))
    ) {
      push(
        violations,
        53,
        file,
        ast,
        imp.node,
        `imports "${spec}". The session event contract and its fold stand alone, so runtime refactors can't change the wire.`,
      );
      continue;
    }
    if (isReader && !imp.isTypeOnly && SCHEMA_SPECIFIER_RE.test(spec)) {
      push(
        violations,
        54,
        file,
        ast,
        imp.node,
        `imports the schema module "${spec}" by value, which loads Zod. Readers import its types with \`import type\`, and validate nothing.`,
      );
    }
  }
}

// ---------- Rules 57, 58, 59, 64: Nitro host invariants ----------

const RULE58_NITRO_OPTIONS_WRITERS = new Set([
  "packages/eve/src/internal/nitro/host/instrumentation-entry.ts",
  "packages/eve/src/framework/vite-eve-plugin.ts",
]);

function isNitroOptionsMember(expr) {
  let current = unwrapParens(expr);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const parent = unwrapParens(current.expression);
    if (
      ts.isPropertyAccessExpression(parent) &&
      ts.isIdentifier(parent.expression) &&
      parent.expression.text === "nitro" &&
      parent.name.text === "options"
    )
      return true;
    current = parent;
  }
  return false;
}

function checkRule57(file, violations) {
  if (!file.posix.startsWith(EVE_SRC)) return;
  checkStringLiteralRule(
    file,
    "rollup:before",
    57,
    "`rollup:before` hook detected. Add eve build plugins to the ordered list in internal/nitro/host/host-plugins.ts, which the host passes as `buildPlugins`, instead of splicing them into Nitro's bundler config.",
    violations,
  );
}

export function checkRule58(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    RULE58_NITRO_OPTIONS_WRITERS.has(file.posix) ||
    !file.content.includes("nitro.options")
  )
    return;
  const ast = file.getAst();
  const msg =
    "`nitro.options` write detected. eve's host is configured entirely by the config passed to `createNitro`: derive the value in internal/nitro/host/host-spec.ts and render it in create-host-nitro.ts's `toNitroConfig`.";
  walkAst(ast, (node) => {
    const isWrite =
      (ts.isBinaryExpression(node) &&
        ASSIGNMENT_OPERATORS.has(node.operatorToken.kind) &&
        isNitroOptionsMember(node.left)) ||
      (ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "push" || node.expression.name.text === "unshift") &&
        isNitroOptionsMember(node.expression.expression));
    if (isWrite) push(violations, 58, file, ast, node, msg);
  });
}

function checkRule59(file, allowlist, violations) {
  if (!file.posix.startsWith(EVE_SRC) || allowlist.has(file.posix)) return;
  checkStringLiteralRule(
    file,
    "#nitro/",
    59,
    "`#nitro/` id literal detected. Name eve-owned Nitro virtual modules under `#eve/`, and assert on routes and handler behavior rather than Nitro's private virtual ids.",
    violations,
  );
}

function checkRule64(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    isTestFile(file.posix)
  )
    return;
  checkStringLiteralRule(
    file,
    "nitro/package.json",
    64,
    "Package resolved through Nitro's directory. Nitro installs its builder and storage packages on demand, so a consumer install may not have them: declare the package in eve's own dependencies, resolve it from eve, and hand it to Nitro through `deps.paths`.",
    violations,
  );
}

// ---------- Rule 60: one writer for session history ----------

const HISTORY_EXEMPT = new Set([
  "packages/eve/src/harness/session-machine/history.ts",
  "packages/eve/src/backcompat/v26/legacy-session/completion-step.ts",
]);

function isSessionTarget(expr) {
  const target = unwrapParens(expr);
  return (
    (ts.isIdentifier(target) && target.text === "session") ||
    (ts.isPropertyAccessExpression(target) && target.name.text === "session")
  );
}

export function checkRule60(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    HISTORY_EXEMPT.has(file.posix) ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    file.posix.endsWith(".test.ts") ||
    !file.content.includes("session") ||
    !file.content.includes("history")
  )
    return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    let hasSessionSpread = false;
    let historyProp;
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop) && isSessionTarget(prop.expression)) hasSessionSpread = true;
      else if (
        (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
        staticPropertyName(prop.name) === "history"
      )
        historyProp = prop;
    }
    if (hasSessionSpread && historyProp !== undefined) {
      push(
        violations,
        60,
        file,
        ast,
        historyProp,
        "writes session history directly. Change it with `changeHistory(session, { append | extend | repaired | rewrite })` from `#harness/session-machine/history.js`, or return `history` from a transition.",
      );
    }
  });
}

// ---------- Rule 61: the kernel doesn't reach the Workflow runtime ----------

const WORKFLOW_RUNTIME_SPECIFIER_RE =
  /^(?:#internal\/workflow(?:-bundle)?\/|#hosts\/workflow\/(?:runtime\.js|runtime\/runtime\.js|host\/)|@workflow\/|workflow(?:\/|$)|#hosts\/workflow\/runtime\/emit-attributes\.js$)/;

function checkRule61(file, violations) {
  if (!file.posix.startsWith("packages/eve/src/harness/") || file.posix.endsWith(".test.ts"))
    return;
  checkImports(file, violations, 61, (_imp, resolved) =>
    WORKFLOW_RUNTIME_SPECIFIER_RE.test(resolved) || resolved.startsWith("#hosts/workflow/")
      ? "imports the Workflow runtime into the kernel. Read it in the workflow wrapper under `hosts/workflow/` and pass what the kernel needs through `KernelConfig` or the step's context."
      : undefined,
  );
}

// ---------- Rule 62: only the gate mints a clearance ----------

const CLEARANCE_MINTERS = new Set([
  "packages/eve/src/harness/clearance.ts",
  "packages/eve/src/harness/tools.ts",
]);
const MINT_CLEARANCE_IDENT = new Set(["mintClearance"]);

export function checkRule62(file, violations) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    CLEARANCE_MINTERS.has(file.posix) ||
    file.posix.endsWith(".test.ts") ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    (!file.content.includes("mintClearance") && !file.content.includes("Clearance"))
  )
    return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (isIdentifierRef(node, MINT_CLEARANCE_IDENT) || isAsTypeName(node, "Clearance")) {
      push(
        violations,
        62,
        file,
        ast,
        node,
        "mints a clearance outside the gate. A call's clearance comes from `decideApproval` or `approvedClearance`.",
      );
    }
  });
}

// ---------- Rule 63: definitions reach the kernel through what it offers them ----------

const DEFINITION_KERNEL_MODULES = new Set([
  "#harness/announcements.js",
  "#harness/execute-tool.js",
  "#harness/hitl/approval-prompt.js",
  "#harness/messages.js",
  "#harness/session-machine/current.js",
  "#harness/session-machine/view.js",
  "#harness/types.js",
  "#harness/usage-sink.js",
]);

function checkRule63(file, violations) {
  if (!file.posix.startsWith("packages/eve/src/definitions/") || file.posix.endsWith(".test.ts"))
    return;
  checkImports(file, violations, 63, (imp, resolved) =>
    resolved.startsWith("#harness/") && !DEFINITION_KERNEL_MODULES.has(resolved)
      ? `imports ${imp.specifier}, which the kernel doesn't offer definitions. Use a module rule 63 lists, or add one there deliberately.`
      : undefined,
  );
}

// ---------- Rule 66: the host-neutral core doesn't import Workflow ----------

const HOST_NEUTRAL_FILES = new Set([
  "packages/eve/src/execution/hosts.ts",
  "packages/eve/src/execution/tool-stub-host.ts",
  "packages/eve/src/execution/session/program.ts",
  "packages/eve/src/execution/session/turn.ts",
  "packages/eve/src/execution/session/active-turn.ts",
  "packages/eve/src/execution/session/state-cursor.ts",
  "packages/eve/src/execution/session/input-queue.ts",
  "packages/eve/src/execution/session/next-input.ts",
  "packages/eve/src/execution/session/turn-step.ts",
  "packages/eve/src/execution/session/owner-boot.ts",
  "packages/eve/src/execution/session/checkpoint.ts",
  "packages/eve/src/execution/session/step-state-delta.ts",
  "packages/eve/src/execution/session-inbox/inbox.ts",
]);
const WORKFLOW_PORT_MODULES = new Set([
  "#hosts/workflow/session/workflow-host.js",
  "#hosts/workflow/session-inbox/workflow-transport.js",
]);

export function checkRule66(file, violations, rule66State) {
  if (
    file.posix.endsWith(".test.ts") ||
    (!HOST_NEUTRAL_FILES.has(file.posix) && !file.posix.startsWith("packages/eve/src/hosts/local/"))
  )
    return;
  let workflowStepImports = 0;
  checkImports(file, violations, 66, (_imp, resolved) => {
    if (resolved.startsWith("#hosts/workflow/")) workflowStepImports++;
    return WORKFLOW_RUNTIME_SPECIFIER_RE.test(resolved) ||
      resolved === "#hosts/workflow/runtime/workflow-runtime.js" ||
      WORKFLOW_PORT_MODULES.has(resolved)
      ? "imports Workflow into the host-neutral core. Reach Workflow through a host port or the host registry (`execution/hosts.ts`), and implement Workflow's side under `hosts/workflow/host/`."
      : undefined;
  });
  if (rule66State !== undefined && workflowStepImports > 0) {
    rule66State.current.set(file.posix, workflowStepImports);
  }
}

// ---------- Rule 70 & 71: packages/eve/src/kernel/ isolation & synchronicity ----------

const KERNEL_ALLOWED_PREFIX_RE = /^(?:#kernel\/|#protocol\/)/;
const KERNEL_ALLOWED_SHARED = new Set(["#shared/dev-checks.js", "#shared/json.js"]);
const KERNEL_ASYNC_TYPES = new Set(["Promise", "PromiseLike"]);

export function checkRule70(file, violations) {
  if (!file.posix.startsWith("packages/eve/src/kernel/") || file.posix.endsWith(".test.ts")) return;
  const ast = file.getAst();
  checkImports(file, violations, 70, (imp, resolved) =>
    KERNEL_ALLOWED_PREFIX_RE.test(resolved) || KERNEL_ALLOWED_SHARED.has(resolved)
      ? undefined
      : `imports ${imp.specifier} (resolved: ${resolved}) inside \`packages/eve/src/kernel/\`. The kernel is allowlist-sealed to \`#kernel/*\`, \`#protocol/*\`, and pure \`#shared/\` helpers (${[...KERNEL_ALLOWED_SHARED].join(", ")}); implement I/O and product features as effect handlers in \`execution/\`.`,
  );
  for (const node of file.getImports().nonLiteralDynamicImports) {
    push(
      violations,
      70,
      file,
      ast,
      node,
      "uses a dynamic `import()` with a non-literal specifier inside `packages/eve/src/kernel/`.",
    );
  }
}

export function checkRule71(file, violations) {
  if (!file.posix.startsWith("packages/eve/src/kernel/") || file.posix.endsWith(".test.ts")) return;
  const ast = file.getAst();
  const msg =
    "`packages/eve/src/kernel/` must remain pure and synchronous (no `async`, `await`, `Promise`, or `PromiseLike`). Return a decision and execute I/O in `execution/core/kernel-host.ts`.";
  walkAst(ast, (node) => {
    if (ts.isAwaitExpression(node)) push(violations, 71, file, ast, node, msg);
    else if (ts.isForOfStatement(node) && node.awaitModifier !== undefined)
      push(violations, 71, file, ast, node.awaitModifier, msg);
    else if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing
    )
      push(violations, 71, file, ast, node, msg);
    else if (ts.canHaveModifiers(node)) {
      const asyncMod = node.getModifiers()?.find((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword);
      if (asyncMod) push(violations, 71, file, ast, asyncMod, msg);
    }
    if (isIdentifierRef(node, KERNEL_ASYNC_TYPES, { skipPropertyAccess: true }))
      push(violations, 71, file, ast, node, msg);
  });
}

// ---------- Rule 72 & 73: host dispatch and backcompat boundaries ----------

const PUBLIC_SERVER_FORBIDDEN_IMPORTS = new Set([
  "#hosts/workflow/runtime/workflow-runtime.js",
  "#hosts/workflow/runtime/session-prewarm.js",
  "#execution/session-event-stream.js",
  "#hosts/workflow/runtime/runtime.js",
]);

export function checkRule72(file, violations) {
  if (!file.posix.startsWith("packages/eve/src/server/") || file.posix.endsWith(".test.ts")) return;
  checkImports(file, violations, 72, (imp, resolved) =>
    PUBLIC_SERVER_FORBIDDEN_IMPORTS.has(resolved) || WORKFLOW_RUNTIME_SPECIFIER_RE.test(resolved)
      ? `imports ${imp.specifier} (resolved: ${resolved}) inside \`packages/eve/src/server/\`. Route session operations through \`activeSessionRuntime()\` from \`#execution/hosts.js\` so \`eve/server\` works uniformly across local and Workflow hosts.`
      : undefined,
  );
}

const BACKCOMPAT_FORBIDDEN_DIRS = [
  "packages/eve/src/kernel/",
  "packages/eve/src/harness/",
  "packages/eve/src/definitions/",
  "packages/eve/src/embed/",
];

export function checkRule73(file, violations) {
  if (
    !BACKCOMPAT_FORBIDDEN_DIRS.some((dir) => file.posix.startsWith(dir)) ||
    file.posix.endsWith(".test.ts")
  )
    return;
  checkImports(file, violations, 73, (imp, resolved) =>
    resolved.startsWith("#backcompat/") || resolved === "eve/internal/legacy-events"
      ? `imports ${imp.specifier} (resolved: ${resolved}) from quarantined \`packages/eve/src/backcompat/\`. Keep \`kernel/\`, \`harness/\`, \`definitions/\`, and \`embed/\` free of legacy/backcompat code so it can be sunset cleanly.`
      : undefined,
  );
}

// ---------- Rules 74–79, 83–84, 86–89, 92: directional domain imports ----------

const LEAF_IMPORTS = [
  ["computer-use", []],
  ["extensions", []],
  ["evals", ["cli/"]],
  ["self-modification", ["setup/"]],
];
const EXTENDED_LEAF_IMPORTS = [
  ["acp", ["cli/"]],
  ["source-change", ["cli/", "setup/"]],
  ["setup", ["cli/", "testing/"]],
  ["memory", ["public/memory/"]],
  ["framework", ["public/", "compiler/", "agent-config/"]],
];
const EXTENDED_LEAF_EXEMPTIONS = [
  (from, target) => from === "public/internal/scaffold.ts" && target.startsWith("#setup/scaffold/"),
  (from, target) =>
    from === "internal/application/optional-package-install.ts" &&
    target === "#setup/primitives/pm/pnpm-build-policy.js",
  (from, target) =>
    from === "self-modification/setup.ts" && target === "#setup/primitives/run-vercel.js",
  (from, target) =>
    from === "services/dev-client/credential-gate.ts" && target === "#setup/vercel-deployment.js",
  (from, target) =>
    (from === "runtime-stack/compiled-stack.ts" || from === "execution/session/turn-step.ts") &&
    target === "#memory/definition.js",
  (from, target) =>
    (from === "internal/authored-definition/memory.ts" ||
      from === "compiler/types.ts" ||
      from === "agent-config/types.ts") &&
    target === "#memory/index.js",
  (from, target) =>
    (from === "internal/nitro/host/build-application.ts" ||
      from === "internal/vercel/build-agent-workspace.ts") &&
    target.startsWith("#framework/adapters/vercel/"),
];
const CONTEXT_CORE_VALUE_PREFIXES = /^#(?:context|shared|protocol)\//;
const EXECUTION_CORE_FORBIDDEN_VALUE_RE =
  /^#(?:hosts\/workflow|internal|cli|setup|channels|sandbox|execution\/session)\//;
const CLIENT_ALLOWED_HASH_RE = /^#(?:client|protocol|shared|backcompat)\//;

export function checkDomainImports(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  const from = file.posix.slice(EVE_SRC.length);
  const testSupport = EVE_TESTING_DIR.slice(EVE_SRC.length);
  const ast = file.getAst();
  for (const imp of file.getImports().imports) {
    const target = aliasOfSpecifier(file.posix, imp.specifier);
    let rule;
    if (from.startsWith("protocol/") && /^#(?:channel|internal|execution)\//.test(target)) {
      rule = 74;
    } else if (
      from.startsWith("client/") &&
      /^#(?:channel|internal|execution|cli)\//.test(target)
    ) {
      rule = 75;
    } else if (
      from.startsWith("shared/") &&
      (target.startsWith("#public/") ||
        (!imp.isTypeOnly && target.startsWith("#") && !/^#(?:shared|protocol)\//.test(target)))
    ) {
      rule = 76;
    } else if (
      target.startsWith("#cli/") &&
      !["cli/", testSupport].some((prefix) => from.startsWith(prefix))
    ) {
      rule = 77;
    } else if (
      LEAF_IMPORTS.some(
        ([leaf, callers]) =>
          target.startsWith(`#${leaf}/`) &&
          ![`${leaf}/`, ...callers].some((prefix) => from.startsWith(prefix)),
      )
    ) {
      rule = 78;
    } else if (
      EXTENDED_LEAF_IMPORTS.some(
        ([leaf, callers]) =>
          target.startsWith(`#${leaf}/`) &&
          ![`${leaf}/`, ...callers].some((prefix) => from.startsWith(prefix)),
      ) &&
      !EXTENDED_LEAF_EXEMPTIONS.some((allow) => allow(from, target))
    ) {
      rule = 87;
    } else if (
      from.startsWith("client/") &&
      target.startsWith("#") &&
      !target.startsWith("#testing/") &&
      !CLIENT_ALLOWED_HASH_RE.test(target)
    ) {
      rule = 92;
    }
    if (target.startsWith("#testing/") && !from.startsWith(testSupport)) {
      rule = 79;
    }
    if (
      from.startsWith("harness/") &&
      !imp.isTypeOnly &&
      /^#(?:execution|internal|hosts)\//.test(target)
    ) {
      rule = 83;
    }
    if (
      (from.startsWith("hosts/workflow/") && /^#hosts\/(?:local|fenced)\//.test(target)) ||
      (from.startsWith("hosts/fenced/") && /^#(?:hosts\/(?:workflow|local)|embed)\//.test(target))
    ) {
      rule = 84;
    }
    if (
      from.startsWith("context/") &&
      !imp.isTypeOnly &&
      target.startsWith("#") &&
      !CONTEXT_CORE_VALUE_PREFIXES.test(target)
    ) {
      rule = 86;
    }
    if (from.startsWith("discover/") && target.startsWith("#compiler/")) {
      rule = 88;
    }
    if (
      from.startsWith("execution/core/") &&
      !imp.isTypeOnly &&
      EXECUTION_CORE_FORBIDDEN_VALUE_RE.test(target)
    ) {
      rule = 89;
    }
    if (
      from.startsWith("execution/compaction/strategies/") &&
      target.startsWith("#execution/core/")
    ) {
      rule = 99;
    }
    if (
      from.startsWith("definitions/harness/") &&
      from !== "definitions/harness/stack.ts" &&
      target === "#definitions/harness/stack.js"
    ) {
      rule = 100;
    }
    if (rule !== undefined) {
      push(
        violations,
        rule,
        file,
        ast,
        imp.node,
        `imports ${imp.specifier} (resolved: ${target}) across a domain boundary.`,
      );
    }
  }
}

// ---------- Rule 80: Workflow is a host, not a runtime dependency ----------

const WORKFLOW_HOST = "hosts/workflow/";
const RAW_WORKFLOW_IMPORT = /^(?:@workflow\/|workflow(?:\/|$))/;
// The current in-process adapter and session program share select step bodies. List their exact
// callers rather than opening Workflow internals to the surrounding runtime directories.
export const WORKFLOW_ENTRY_CALLERS = new Map(
  Object.entries({
    "cli/commands/logs-events.ts": ["sdk-runtime.js", "world-dir.js", "world-local.js"],
    "cli/dev/diagnostic-dump.ts": ["world-dir.js"],
    "execution/session/active-turn.ts": [
      "runtime/proxied-deliver-step.js",
      "session/settle-control-delivery-step.js",
      "tools/apply-run-messages.js",
    ],
    "execution/session/admission.ts": [
      "runtime/report-dropped-wire-payload-step.js",
      "session/settle-duplicate-delivery-step.js",
    ],
    "execution/session/finalization.ts": [
      "runtime/close-session-stream-step.js",
      "runtime/terminal-session-completion-step.js",
      "runtime/terminal-session-failure-step.js",
      "runtime/terminate-child-sessions-step.js",
      "session/end-sandbox-step.js",
      "subagents/parent-notification.js",
      "subscriptions/steps.js",
    ],
    "execution/session/ingest-delivery.ts": ["session/ingest-delivery-step.js"],
    "execution/session/owner-boot.ts": [
      "runtime/close-session-stream-step.js",
      "runtime/hook-ownership.js",
      "subagents/parent-notification.js",
    ],
    "execution/session/program.ts": [
      "runtime/settle-cancelled-turn-step.js",
      "session/emit-data-step.js",
      "session/handoff.js",
      "session/idle-sandbox-step.js",
      "session/prewarm-step.js",
      "session/settle-control-delivery-step.js",
      "subagents/parent-notification.js",
    ],
    "execution/session/turn-step.ts": [
      "session/interrupted-step.js",
      "subagents/parent-notification.js",
    ],
    "execution/session/turn.ts": ["tools/apply-run-messages.js"],
    "execution/session/workflow-tool-run.ts": [
      "subagents/event-proxy-step.js",
      "tools/apply-run-messages.js",
      "tools/owner-inbox.js",
      "tools/owner.js",
      "tools/withdraw-step.js",
    ],
    "hosts/local/runs.ts": ["runtime/framework-workflow-bodies.js", "tools/run.js"],
    "hosts/local/runtime.ts": ["runtime/child-binding.js", "tools/apply-run-messages.js"],
    "hosts/runtime/subagent-adapter.ts": ["subagents/adapter.js"],
    "hosts/runtime/workflow-callbacks.ts": [
      "session-inbox/owner.js",
      "subagent-callback.js",
      "webhook-route.js",
    ],
    "hosts/runtime/workflow-host.ts": [
      "invocation/owned-run.js",
      "invocation/workflow-execution.js",
      "runtime.js",
      "runtime/child-binding.js",
      "subscriptions/owner.js",
      "tools/in-process-runs.js",
      "tools/in-process-shim.js",
    ],
    "hosts/runtime/workflow-run-reader.ts": ["invocation/owned-run.js"],
    "hosts/runtime/workflow-storage.ts": ["run-storage.js"],
    "hosts/runtime/workflow-tool-stubs.ts": ["tool-stub-submission.js", "world.js"],
    "hosts/runtime/world-strategy.ts": ["default-world.js"],
    "services/provided-workflow-tools.ts": ["dynamic-workflow/tool.js"],
    "internal/nitro/host/build-deployment-id.ts": ["deployment-id.js"],
    "internal/nitro/host/compiled-artifacts.ts": ["world-target.js"],
    "internal/nitro/host/host-routes.ts": ["flow-route.js", "queue.js"],
    "internal/nitro/host/vercel-build-output-config.ts": ["flow-route.js", "queue.js"],
    "internal/nitro/routes/runtime-stack.ts": ["runtime.js"],
    "internal/workflow-build/builder-support.ts": [
      "runtime/quickjs-assets.js",
      "runtime/workflow-registry.js",
    ],
    "internal/workflow-build/builder.ts": ["runtime/queue-namespace.js"],
    "internal/workflow-build/workflow-builders.ts": ["runtime/stable-workflow-names.js"],
    "internal/workflow-build/workflow-transformer.ts": ["runtime/workflow-registry.js"],
    "public/experimental/workflow/index.ts": [
      "lock.js",
      "rate-limit.js",
      "subscription-key-index.js",
    ],
    "public/internal/workflow-step-execution.ts": ["tools/step-execution.js"],
    "public/workflow/api.ts": ["public-api.js"],
    "public/workflow/index.ts": ["public-sdk.js"],
  }),
);

export function checkWorkflowBoundary(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  const from = file.posix.slice(EVE_SRC.length);
  if (
    from.startsWith(WORKFLOW_HOST) ||
    from.startsWith("backcompat/v26/") ||
    file.posix.startsWith(EVE_TESTING_DIR)
  )
    return;
  const allowed = WORKFLOW_ENTRY_CALLERS.get(from);
  const unused = allowed && new Set(allowed);
  const allowBuildTimeRawImport = from.startsWith("internal/workflow-build/");
  checkImports(file, violations, 80, (_imp, resolved) => {
    if (resolved.startsWith(`#${WORKFLOW_HOST}`)) {
      const target = resolved.slice(WORKFLOW_HOST.length + 1);
      if (allowed?.includes(target)) {
        if (!unused.delete(target) && target.includes("/")) {
          return `imports ${resolved} more than once. Consolidate deep Workflow imports.`;
        }
        return;
      }
    } else if (allowBuildTimeRawImport || !RAW_WORKFLOW_IMPORT.test(resolved)) return;
    return `imports ${resolved} outside the Workflow host's explicit entry points.`;
  });
  for (const target of unused ?? []) {
    violations.push({
      rule: 80,
      file: file.posix,
      message: `Remove unused ${target} from WORKFLOW_ENTRY_CALLERS.`,
    });
  }
  if (!file.content.includes("use step") && !file.content.includes("use workflow")) return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (
      ts.isExpressionStatement(node) &&
      ts.isStringLiteral(node.expression) &&
      (node.expression.text === "use step" || node.expression.text === "use workflow")
    ) {
      push(
        violations,
        80,
        file,
        ast,
        node,
        `declares ${node.expression.text} outside ${WORKFLOW_HOST}.`,
      );
    }
  });
}

// ---------- Rules 81–82: channel implementations and package entry barrels ----------

const CHANNEL_ADAPTER_IMPORTERS =
  /^(?:channels|public\/channels|public\/experimental\/channels|testing)\//;
const BUILTIN_CHANNEL_IMPORT = /^(?:#(?:public\/)?channels\/|eve\/channels(?:\/|$))/;
const CLIENT_FRAMEWORK_ENTRY = /^public\/(react|vue|solid|svelte)\/index\.ts$/;
const PUBLIC_CONTRACT_IMPORTERS =
  /^(?:public\/|testing\/|index\.ts$|tools\/provided\/|hosts\/workflow\/tools\/provided\/|hosts\/workflow\/subagents\/workflow\.ts$|sandbox\/providers\/|sandbox\/runtime\/bindings\/)/;

export function checkAdapterBoundary(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  const from = file.posix.slice(EVE_SRC.length);
  if (!CHANNEL_ADAPTER_IMPORTERS.test(from)) {
    checkImports(file, violations, 81, (_imp, resolved) =>
      BUILTIN_CHANNEL_IMPORT.test(resolved)
        ? `imports built-in channel adapter ${resolved}. Use a host port or the shared channel contract.`
        : undefined,
    );
  }
  if (!PUBLIC_CONTRACT_IMPORTERS.test(from)) {
    checkImports(file, violations, 82, (_imp, resolved) =>
      resolved.startsWith("#public/")
        ? `imports public entry barrel ${resolved} from internal code. Import from the owning domain instead.`
        : undefined,
    );
  }
  const framework = CLIENT_FRAMEWORK_ENTRY.exec(from)?.[1];
  const channelEntry = from.startsWith("public/channels/");
  const publicEntry = from.startsWith("public/");
  if (!publicEntry && framework === undefined) return;
  const ast = file.getAst();
  for (const statement of ast.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const resolved = aliasOfSpecifier(file.posix, statement.moduleSpecifier.text);
      if (
        channelEntry
          ? /^#channels?\//.test(resolved)
          : framework !== undefined
            ? resolved === `#client/frameworks/${framework}/index.js`
            : true
      )
        continue;
    }
    push(
      violations,
      82,
      file,
      ast,
      statement,
      "public entries must only re-export from their owning domain.",
    );
  }
}

// ---------- Rule 90: shrink-only ratchets for internal/ and tui/ ----------

export function checkRule90(file, state) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  const from = file.posix.slice(EVE_SRC.length);
  const imports = file.getImports().imports;
  if (!from.startsWith("internal/") && !from.startsWith("testing/")) {
    let hasInternal = false;
    for (const imp of imports) {
      if (aliasOfSpecifier(file.posix, imp.specifier).startsWith("#internal/")) {
        hasInternal = true;
        break;
      }
    }
    if (hasInternal) {
      const domain = from.includes("/") ? `${EVE_SRC}${from.split("/")[0]}` : file.posix;
      state.internalInboundByDomain.set(
        domain,
        (state.internalInboundByDomain.get(domain) ?? 0) + 1,
      );
    }
  }
  if (from.startsWith("cli/dev/tui/")) {
    let tuiOutbound = 0;
    let tuiSetupCliOutbound = 0;
    for (const imp of imports) {
      const target = aliasOfSpecifier(file.posix, imp.specifier);
      if (target.startsWith("#setup/flows/") || target.startsWith("#internal/")) {
        tuiOutbound++;
      } else if (
        target.startsWith("#setup/") ||
        target.startsWith("#cli/commands/") ||
        (target.startsWith("#cli/dev/") && !target.startsWith("#cli/dev/tui/"))
      ) {
        tuiSetupCliOutbound++;
      }
    }
    if (tuiOutbound > 0) {
      state.tuiOutboundByFile.set(file.posix, tuiOutbound);
    }
    if (tuiSetupCliOutbound > 0) {
      state.tuiSetupCliOutboundByFile.set(file.posix, tuiSetupCliOutbound);
    }
  }
}

// ---------- Rule 94: shrink-only ratchet for ambient ALS context reads/scopes ----------

const RULE94_ALLOWLIST = new Set([
  "packages/eve/src/context/container.ts",
  "packages/eve/src/definitions/authoring/state.ts",
  "packages/eve/src/context/workflow-step.ts",
]);

const RULE94_AMBIENT_CALLEES = new Set([
  "loadContext",
  "withContextScopeValue",
  "contextScopeValue",
  "activeAlsContext",
  "readActiveContextKey",
  "updateActiveVirtualContext",
]);

export function checkRule94(file, state) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    isTestFile(file.posix) ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    RULE94_ALLOWLIST.has(file.posix)
  )
    return;
  const content = file.content;
  if (
    !content.includes("loadContext") &&
    !content.includes("contextStorage") &&
    !content.includes("withContextScopeValue") &&
    !content.includes("contextScopeValue") &&
    !content.includes("activeAlsContext") &&
    !content.includes("readActiveContextKey") &&
    !content.includes("updateActiveVirtualContext")
  )
    return;
  let count = 0;
  walkAst(file.getAst(), (node) => {
    if (!ts.isCallExpression(node)) return;
    const target = unwrapParens(node.expression);
    if (ts.isIdentifier(target) && RULE94_AMBIENT_CALLEES.has(target.text)) {
      count++;
      return;
    }
    if (
      ts.isPropertyAccessExpression(target) &&
      target.name.text === "getStore" &&
      ts.isIdentifier(unwrapParens(target.expression)) &&
      unwrapParens(target.expression).text === "contextStorage"
    ) {
      count++;
    }
  });
  if (count > 0) {
    state.ambientContextByFile.set(file.posix, count);
  }
}

// ---------- Rule 95: wall-clock upper bounds in tests ----------

const CLOCK_OWNERS = new Set(["performance", "Date"]);
const ELAPSED_NAME_RE = /^(?:ms|\w*[eE]lapsed\w*|\w*[dD]uration\w*|took\w*|[lL]atency\w*)$/u;
const UPPER_BOUND_MATCHERS = new Set(["toBeLessThan", "toBeLessThanOrEqual"]);
const TIMING_OK_RE = /@timing-ok:/u;
const RULE95_MESSAGE =
  "wall-clock upper bound on elapsed time in a test. The assertion measures the CI machine, not the product: it passes on an idle laptop and fails when the runner is oversubscribed. Assert the observable state change, await the event that proves completion, or compare two runs of the same code. If elapsed time genuinely is the subject (an algorithmic-complexity guard), state the reason: `// @timing-ok: <reason>`.";

function isNumericBound(node) {
  const target = unwrapParens(node);
  return ts.isNumericLiteral(target) || ts.isPrefixUnaryExpression(target);
}

function isWallClockCall(node) {
  const target = unwrapParens(node);
  if (!ts.isCallExpression(target) || target.arguments.length !== 0) return false;
  const callee = unwrapParens(target.expression);
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "now" &&
    ts.isIdentifier(unwrapParens(callee.expression)) &&
    CLOCK_OWNERS.has(unwrapParens(callee.expression).text)
  );
}

function isElapsedExpression(node) {
  const target = unwrapParens(node);
  if (
    ts.isBinaryExpression(target) &&
    target.operatorToken.kind === ts.SyntaxKind.MinusToken &&
    (isWallClockCall(target.left) || isWallClockCall(target.right))
  )
    return true;
  if (ts.isIdentifier(target)) return ELAPSED_NAME_RE.test(target.text);
  if (ts.isPropertyAccessExpression(target)) return ELAPSED_NAME_RE.test(target.name.text);
  return false;
}

function enclosingStatement(node) {
  let current = node;
  while (current.parent !== undefined && !ts.isStatement(current)) current = current.parent;
  return current;
}

function hasTimingJustification(file, node) {
  const statement = enclosingStatement(node);
  for (const candidate of [node, statement]) {
    if (candidate === undefined) continue;
    const ranges = ts.getLeadingCommentRanges(file.content, candidate.getFullStart());
    if (ranges?.some((range) => TIMING_OK_RE.test(file.content.slice(range.pos, range.end))))
      return true;
  }
  const lineStart = file.content.lastIndexOf("\n", node.getStart()) + 1;
  const lineEnd = file.content.indexOf("\n", node.getEnd());
  const line = file.content.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  return TIMING_OK_RE.test(line);
}

export function checkRule95(file, violations) {
  if (!isTestFile(file.posix)) return;
  if (!/performance\.now|Date\.now|[dD]uration|[eE]lapsed|\.took/u.test(file.content)) return;
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (ts.isBinaryExpression(node)) {
      const kind = node.operatorToken.kind;
      if (kind !== ts.SyntaxKind.LessThanToken && kind !== ts.SyntaxKind.LessThanEqualsToken)
        return;
      if (!isNumericBound(node.right) || !isElapsedExpression(node.left)) return;
      if (hasTimingJustification(file, node)) return;
      push(violations, 95, file, ast, node, RULE95_MESSAGE);
      return;
    }
    if (!ts.isCallExpression(node)) return;
    const callee = unwrapParens(node.expression);
    if (!ts.isPropertyAccessExpression(callee)) return;
    if (!UPPER_BOUND_MATCHERS.has(callee.name.text)) return;
    const receiver = unwrapParens(callee.expression);
    if (!ts.isCallExpression(receiver) || receiver.arguments.length === 0) return;
    const [bound] = node.arguments;
    if (bound === undefined || !isNumericBound(bound)) return;
    if (!isElapsedExpression(receiver.arguments[0])) return;
    if (hasTimingJustification(file, node)) return;
    push(violations, 95, file, ast, node, RULE95_MESSAGE);
  });
}

// ---------- Rule 96: strict Workflow World quarantine (zero baseline) ----------

const WORKFLOW_WORLD_IMPORT_RE = /^#hosts\/(?:workflow|world)\//;
const WORKFLOW_DYNAMIC_BRIDGE_FILES = new Set([
  "hosts/runtime/subagent-adapter.ts",
  "hosts/runtime/workflow-callbacks.ts",
  "hosts/runtime/workflow-host.ts",
  "hosts/runtime/workflow-run-reader.ts",
  "hosts/runtime/workflow-storage.ts",
  "hosts/runtime/workflow-tool-stubs.ts",
]);

export const WORKFLOW_QUARANTINE_PREFIXES = [
  "hosts/workflow/",
  "hosts/world/",
  "hosts/local/",
  "execution/session/",
  "internal/workflow-build/",
  "internal/nitro/host/",
  "backcompat/",
  "public/workflow/",
  "public/experimental/workflow/",
];

export const WORKFLOW_QUARANTINE_FILES = new Set([
  ...WORKFLOW_DYNAMIC_BRIDGE_FILES,
  "services/provided-workflow-tools.ts",
  "hosts/runtime/world-strategy.ts",
  "internal/nitro/routes/runtime-stack.ts",
  "internal/package-imports.ts",
  "cli/commands/logs-events.ts",
  "cli/dev/diagnostic-dump.ts",
  "public/internal/workflow-step-execution.ts",
]);

export function checkRule96WorkflowQuarantine(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  if (file.posix.startsWith(EVE_TESTING_DIR)) return;
  const from = file.posix.slice(EVE_SRC.length);
  if (WORKFLOW_DYNAMIC_BRIDGE_FILES.has(from)) {
    checkImports(file, violations, 96, (imp, resolved) => {
      if (!WORKFLOW_WORLD_IMPORT_RE.test(resolved)) return undefined;
      if (resolved.startsWith("#hosts/world/")) {
        return `imports ${resolved} from the Workflow host bridge. ${from} may only dynamically import allowlisted \`#hosts/workflow/*\` modules.`;
      }
      if (imp.kind !== "dynamic-import") {
        return `statically imports ${resolved} from ${from}. Use dynamic \`import()\` only so non-Workflow builds never statically bundle Workflow.`;
      }
      return undefined;
    });
    return;
  }
  if (
    WORKFLOW_QUARANTINE_FILES.has(from) ||
    WORKFLOW_QUARANTINE_PREFIXES.some((prefix) => from.startsWith(prefix))
  ) {
    return;
  }
  checkImports(file, violations, 96, (_imp, resolved) =>
    WORKFLOW_WORLD_IMPORT_RE.test(resolved)
      ? `imports ${resolved} outside the Workflow World quarantine allowlist. Route Workflow host access through \`#hosts/runtime/workflow-host.js\` instead of importing \`#hosts/workflow/*\` or \`#hosts/world/*\` directly.`
      : undefined,
  );
}

// ---------- Combined per-file dispatcher ----------

export function runSyntaxRules(file, state, inlineFactTypes) {
  const v = state.violations;
  checkRule13(file, state.rule13);
  checkRule19(file, state.rule19);
  checkRule21(file, state.rule21Allowlist, v);
  checkRule23(file, state.rule23);
  checkRule25(file, state.rule25);
  checkRule26(file, v);
  checkRule27(file, v);
  checkRule28(file, v);
  checkRule33(file, v);
  checkRule37(file, v);
  checkRule43(file, v);
  checkRule44(file, v);
  checkRule45(file, state.rule45Allowlist, v);
  checkRule46(file, v);
  checkRule47(file, v);
  checkRule49(file, v);
  checkRule50(file, v);
  checkRule51(file, inlineFactTypes, state.rule51);
  checkRule52(file, v);
  checkRule53(file, v);
  checkRule57(file, v);
  checkRule58(file, v);
  checkRule59(file, state.rule59Allowlist, v);
  checkRule60(file, v);
  checkRule61(file, v);
  checkRule62(file, v);
  checkRule63(file, v);
  checkRule64(file, v);
  checkRule66(file, v, state.rule66);
  checkRule70(file, v);
  checkRule71(file, v);
  checkRule72(file, v);
  checkRule73(file, v);
  checkDomainImports(file, v);
  checkWorkflowBoundary(file, v);
  checkAdapterBoundary(file, v);
  checkRule90(file, state.rule90);
  checkRule94(file, state.rule94);
  checkRule95(file, v);
  checkRule96WorkflowQuarantine(file, v);
  checkRule97NoFunctionToStringCacheKey(file, v);
  checkRule98NoHarnessLayerPrepareHooks(file, v);
  if (state.rule101 !== undefined) collectRule101ValueImports(file, state.rule101);
  checkRule102PhaseDag(file, v);
}

export function checkRule97NoFunctionToStringCacheKey(file, violations) {
  if (isTestFile(file.posix)) return;
  if (
    !file.posix.startsWith("packages/eve/src/sandbox/") &&
    !file.posix.startsWith("packages/eve/src/hosts/")
  ) {
    return;
  }
  const ast = file.getAst();
  walkAst(ast, (node) => {
    if (!ts.isCallExpression(node)) return;
    const expr = unwrapParens(node.expression);
    if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== "toString") return;
    const target = unwrapParens(expr.expression);
    const name = ts.isPropertyAccessExpression(target)
      ? target.name.text
      : ts.isIdentifier(target)
        ? target.text
        : undefined;
    if (name === "prepare") {
      push(
        violations,
        97,
        file,
        ast,
        node,
        "Never call prepare.toString() for template or cache keys — closure-captured state is invisible to source text (use an explicit revision or randomUUID()).",
      );
    }
  });
}

export function checkRule98NoHarnessLayerPrepareHooks(file, violations) {
  if (isTestFile(file.posix)) return;
  if (!file.posix.startsWith("packages/eve/src/definitions/harness/")) return;
  const ast = file.getAst();
  const checkMembers = (members) => {
    for (const member of members) {
      if (
        (member.kind !== ts.SyntaxKind.PropertySignature &&
          member.kind !== ts.SyntaxKind.MethodSignature) ||
        member.name === undefined
      ) {
        continue;
      }
      const name =
        ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
          ? member.name.text
          : undefined;
      if (name !== undefined && /^prepare[A-Z]/.test(name)) {
        push(
          violations,
          98,
          file,
          ast,
          member,
          `HarnessLayer must not declare private pre-start hook "${name}". Use composable defineHarness() stages and async context getters instead.`,
        );
      }
    }
  };
  walkAst(ast, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "HarnessLayer") {
      if (ts.isTypeLiteralNode(node.type)) checkMembers(node.type.members);
    } else if (ts.isInterfaceDeclaration(node) && node.name.text === "HarnessLayer") {
      checkMembers(node.members);
    }
  });
}

// ---------- Rule 101: shrink-only Tarjan runtime value-import SCC guard ----------

function isRuntimeValueImport(imp) {
  return !imp.isTypeOnly && imp.kind !== "import-type";
}

export function collectRule101ValueImports(file, rule101State) {
  if (
    !file.posix.startsWith(EVE_SRC) ||
    !file.posix.endsWith(".ts") ||
    file.posix.endsWith(".d.ts")
  ) {
    return;
  }
  if (
    isTestFile(file.posix) ||
    file.posix.startsWith(EVE_TESTING_DIR) ||
    EVE_SYNCED_EXTENSION_RE.test(file.posix)
  ) {
    return;
  }
  const from = file.posix.slice(EVE_SRC.length);
  let targets = rule101State.edgesByFile.get(from);
  if (targets === undefined) {
    targets = new Set();
    rule101State.edgesByFile.set(from, targets);
  }
  for (const imp of file.getImports().imports) {
    if (!isRuntimeValueImport(imp)) continue;
    const resolved = aliasOfSpecifier(file.posix, imp.specifier);
    if (!resolved.startsWith("#")) continue;
    const target = resolved.slice(1).replace(/\.js$/, ".ts");
    if (target !== from) targets.add(target);
  }
}

export function findRuntimeValueSccs(edgesByFile) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = edgesByFile.get(v);
    if (neighbors !== undefined) {
      for (const w of [...neighbors].sort()) {
        if (!edgesByFile.has(w)) continue;
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) {
        sccs.push(comp.sort());
      }
    }
  }

  for (const v of [...edgesByFile.keys()].sort()) {
    if (!indices.has(v)) strongConnect(v);
  }
  sccs.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return sccs;
}

export function checkRule101RuntimeValueSccs(edgesByFile, baselineSccs, violations) {
  const baselineSets = (baselineSccs ?? []).map((members) => new Set(members));
  const currentSccs = findRuntimeValueSccs(edgesByFile);
  for (const scc of currentSccs) {
    const allowed = baselineSets.some((baseSet) => scc.every((member) => baseSet.has(member)));
    if (!allowed) {
      violations.push({
        rule: 101,
        file: `${EVE_SRC}${scc[0]}`,
        message: `runtime value-import SCC of ${scc.length} files [${scc.join(", ")}] is not covered by \`rule101_runtimeValueSccs\` baseline. Break the cycle instead of adding new runtime value-import cycles.`,
      });
    }
  }
}

// ---------- Rule 102: Compilation/Lowering Phase DAG (zero baseline) ----------

const AGENT_CONFIG_FORBIDDEN_ALL_RE =
  /^#(?:internal|hosts|compiler|execution|embed|runtime-stack|lowering|sandbox|services|cli)\//;
const AGENT_CONFIG_FORBIDDEN_VALUE_RE = /^(?:#models\/|node:fs(?:\/|$)|node:child_process$)/;
const COMPILER_FORBIDDEN_VALUE_RE =
  /^#(?:lowering|runtime-stack|hosts|execution|embed|sandbox|internal\/nitro)\//;
const COMPILER_FORBIDDEN_TYPE_RE =
  /^#(?:lowering|runtime-stack|hosts|embed|sandbox|internal\/nitro)\//;
const LOWERING_FORBIDDEN_ALL_RE = /^#(?:compiler|internal|cli)\//;
const LOWERING_ALLOWED_HOSTS_SPECIFIERS = new Set(["#hosts/register-eve-host.js"]);

export function checkRule102PhaseDag(file, violations) {
  if (!file.posix.startsWith(EVE_SRC) || isTestFile(file.posix)) return;
  if (file.posix.startsWith(EVE_TESTING_DIR)) return;
  const from = file.posix.slice(EVE_SRC.length);

  if (from.startsWith("agent-config/")) {
    checkImports(file, violations, 102, (imp, resolved) => {
      if (AGENT_CONFIG_FORBIDDEN_ALL_RE.test(resolved)) {
        return `imports ${resolved} from pure \`agent-config/\` leaf. \`agent-config/\` cannot depend on internal, host, compiler, runtime, execution, sandbox, or service modules.`;
      }
      if (isRuntimeValueImport(imp) && AGENT_CONFIG_FORBIDDEN_VALUE_RE.test(resolved)) {
        return `value-imports ${resolved} from pure \`agent-config/\` leaf. Keep \`agent-config/\` free of model runtime and filesystem/process I/O.`;
      }
      return undefined;
    });
    return;
  }

  if (from.startsWith("compiler/")) {
    checkImports(file, violations, 102, (imp, resolved) => {
      const valueImport = isRuntimeValueImport(imp);
      if (valueImport && COMPILER_FORBIDDEN_VALUE_RE.test(resolved)) {
        return `value-imports ${resolved} from compile-time \`compiler/\` phase. Keep \`compiler/\` strictly above lowering, runtime-stack, hosts, execution, embed, sandbox, and Nitro.`;
      }
      if (!valueImport && COMPILER_FORBIDDEN_TYPE_RE.test(resolved)) {
        return `imports ${resolved} from compile-time \`compiler/\` phase. Move shared config types to \`#agent-config/*\` instead.`;
      }
      return undefined;
    });
    return;
  }

  if (from.startsWith("lowering/")) {
    checkImports(file, violations, 102, (_imp, resolved) => {
      if (LOWERING_FORBIDDEN_ALL_RE.test(resolved)) {
        return `imports ${resolved} from \`lowering/\`. \`lowering/\` sits strictly below \`compiler/\` and cannot import \`#compiler/*\`, \`#internal/*\`, or \`#cli/*\`.`;
      }
      if (resolved.startsWith("#hosts/") && !LOWERING_ALLOWED_HOSTS_SPECIFIERS.has(resolved)) {
        return `imports ${resolved} from \`lowering/\`. \`lowering/\` cannot depend on \`#hosts/*\` (except \`#hosts/register-eve-host.js\`).`;
      }
      return undefined;
    });
  }
}

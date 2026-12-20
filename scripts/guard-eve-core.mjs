#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { createParser, isTypeOnlyImportClause } from "./guard-ast.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "packages/eve/src");
const ENTRY = path.join(SRC, "embed/core-entry.ts");

const ALLOWED_COMPILED = new Set();

const NODE_RUNTIME = "shared/node-runtime.ts";
const NODE_GLOBALS = new Set([
  "Buffer",
  "__dirname",
  "__filename",
  "global",
  "process",
  "require",
  "setImmediate",
]);

function isAllowedPackage(spec) {
  return spec === "ai" || spec.startsWith("ai/");
}

const ALLOWED_CORE_PREFIXES = [
  "approval/",
  "context/",
  "embed/",
  "harness/",
  "hosts/fenced/",
  "kernel/",
  "protocol/",
  "shared/",
  "definitions/authoring/state.ts",
  "definitions/frame.ts",
  "definitions/harness/",
  "definitions/memo-version.ts",
  "definitions/messages.ts",
  "definitions/turn.ts",
  "execution/compaction/",
  "execution/core/",
  "execution/hitl/approved-calls.ts",
  "execution/hitl/intake.ts",
  "execution/invocation/metadata.ts",
  "execution/model-port/",
  "execution/step/",
  "execution/tool-port/",
  "internal/runtime-model.ts",
  "models/definition.ts",
  "tools/json-schema-refs.ts",
  "tools/json-schema-validator.ts",
  "tools/model-output.ts",
  "tools/schema.ts",
];

const ALLOWED_CORE_TYPE_FILES = new Set([
  "dynamic/session-frame.ts",
  "tools/auth.ts",
  "tools/behavior.ts",
  "tools/definition.ts",
]);

const require = createRequire(path.join(ROOT, "packages/eve/package.json"));
const { rolldown } = require("rolldown");

const externalsBySpec = new Map();

function isExternalSpecifier(id) {
  return (
    id === "ai" ||
    id.startsWith("ai/") ||
    id === "zod" ||
    id.startsWith("node:") ||
    id.startsWith("#compiled/") ||
    (!id.startsWith("#") && !id.startsWith(".") && !path.isAbsolute(id))
  );
}

function recordExternal(spec, importer) {
  const from = importer ? path.relative(SRC, importer).replaceAll("\\", "/") : "<entry>";
  let set = externalsBySpec.get(spec);
  if (set === undefined) {
    set = new Set();
    externalsBySpec.set(spec, set);
  }
  set.add(from);
}

async function buildBundle() {
  const bundle = await rolldown({
    external: (id, importer) => {
      if (!isExternalSpecifier(id)) return false;
      recordExternal(id, importer);
      return true;
    },
    input: ENTRY,
    platform: "browser",
    plugins: [
      {
        name: "eve-hash-alias",
        resolveId(source) {
          if (source.startsWith("#") && !source.startsWith("#compiled/")) {
            const candidate = path.join(SRC, source.slice(1).replace(/\.js$/, ".ts"));
            if (fs.existsSync(candidate)) return candidate;
          }
          return null;
        },
      },
    ],
  });
  const unminResult = await bundle.generate({ format: "esm", minify: false });
  const minResult = await bundle.generate({ format: "esm", minify: true });
  await bundle.close();
  return { minResult, unminResult };
}

function measureChunks(output) {
  const chunks = output.filter((o) => o.type === "chunk");
  const code = chunks.map((o) => o.code).join("\n");
  return {
    bytes: Buffer.byteLength(code, "utf8"),
    chunks,
    gzipBytes: zlib.gzipSync(code).byteLength,
    lines: code.split("\n").length,
  };
}

const { minResult, unminResult } = await buildBundle();
const unmin = measureChunks(unminResult.output);
const min = measureChunks(minResult.output);

const bundledFiles = new Set();
const compiledFound = new Set();
const pkgsFound = new Set();
const builtinsFound = new Set();
const violations = [];
let totalLoc = 0;

function checkSpecifier(spec, sourceLabel) {
  if (spec.startsWith("node:")) {
    builtinsFound.add(spec);
    violations.push(
      `Core module "${sourceLabel}" loads Node builtin "${spec}"; @eve/core must run without Node polyfills. Use Web APIs, or feature-detect with nodeBuiltin() from ${NODE_RUNTIME}`,
    );
    return;
  }
  if (spec.startsWith("#compiled/")) {
    compiledFound.add(spec);
    if (!ALLOWED_COMPILED.has(spec)) {
      violations.push(`Core module "${sourceLabel}" imports banned compiled dep "${spec}"`);
    }
    return;
  }
  if (!spec.startsWith("#") && !spec.startsWith(".") && !path.isAbsolute(spec)) {
    pkgsFound.add(spec);
    if (!isAllowedPackage(spec)) {
      violations.push(
        `Core module "${sourceLabel}" imports external package "${spec}"; core may only import "ai" and "ai/*"`,
      );
    }
  }
}

const RUNTIME_LOAD_PATTERN = /\b(?:require|getBuiltinModule)\(\s*["']([^"']+)["']\s*\)/g;
const OPTIONAL_LOAD_PATTERN = /\bnodeBuiltin\(\s*["']([^"']+)["']\s*\)/g;
const optionalBuiltinsFound = new Set();
const SRC_PREFIX = `${SRC}${path.sep}`;

const EXCLUDED_CORE_FILES = new Set([
  "execution/compaction/anthropic.ts",
  "execution/compaction/native-record.ts",
  "execution/compaction/openai.ts",
  "execution/compaction/strategies/default.ts",
  "execution/compaction/strategies/native.ts",
  "execution/compaction/strategies/reference.ts",
  "execution/core/background-tasks.ts",
  "execution/core/running-work.ts",
  "execution/core/workflow-tool-runs.ts",
  "execution/model-port/builtin-provider-tools.ts",
  "execution/model-port/call/credential.ts",
  "execution/model-port/call/gateway-errors.ts",
  "execution/model-port/model-profile.ts",
  "execution/model-port/provider-tool-schemas.ts",
  "execution/model-port/provider-tools.ts",
  "execution/model-port/semantic-errors/rules/gateway.ts",
  "execution/model-port/semantic-errors/rules/model-provider.ts",
  "execution/model-port/semantic-errors/rules/sandbox.ts",
  "execution/model-port/semantic-errors/rules/system.ts",
  "execution/model-port/semantic-errors/rules/workflow.ts",
  "harness/session-machine/host-transitions.ts",
  "harness/workflow-stream-error.ts",
  "kernel/interrupted-batch.ts",
  "kernel/relay.ts",
  "protocol/answer-schema.ts",
  "protocol/cancel-turn-schema.ts",
  "protocol/session-events/checker.ts",
  "protocol/session-events/common.ts",
  "protocol/session-events/families/call.ts",
  "protocol/session-events/families/call-schemas.ts",
  "protocol/session-events/families/child-schemas.ts",
  "protocol/session-events/families/content-schemas.ts",
  "protocol/session-events/families/context-schemas.ts",
  "protocol/session-events/families/data-schemas.ts",
  "protocol/session-events/families/delivery-schemas.ts",
  "protocol/session-events/families/interaction-schemas.ts",
  "protocol/session-events/families/model-schemas.ts",
  "protocol/session-events/families/response-schemas.ts",
  "protocol/session-events/families/session-schemas.ts",
  "protocol/session-events/families/task-schemas.ts",
  "protocol/session-events/families/turn-schemas.ts",
  "protocol/session-events/families/usage-schemas.ts",
  "protocol/session-events/schemas.ts",
  "protocol/session-projection/fold-events.ts",
  "protocol/session-projection/ui-selectors.ts",
  "shared/action-types.ts",
  "shared/agent-turn-outcome-schemas.ts",
  "shared/attachments/sandbox-refs.ts",
  "shared/authorization-callback-url.ts",
  "shared/bundle-format.ts",
  "shared/json-bounds.ts",
  "shared/json-schemas.ts",
  "shared/portable-app-root.ts",
  "shared/postgres-chart.ts",
  "shared/sandbox-prepared-artifacts-schemas.ts",
  "shared/token-usage-schemas.ts",
  "shared/ulid.ts",
  "shared/workflow-lock.ts",
  "shared/workflow-vm.ts",
  "shared/workflow-function-id.ts",
]);

function isAllowedCoreRuntimePath(rel) {
  if (EXCLUDED_CORE_FILES.has(rel)) return false;
  return ALLOWED_CORE_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(prefix));
}

function isAllowedCoreTypePath(rel) {
  if (EXCLUDED_CORE_FILES.has(rel)) return false;
  return isAllowedCoreRuntimePath(rel) || ALLOWED_CORE_TYPE_FILES.has(rel);
}

for (const entry of [
  ...ALLOWED_CORE_PREFIXES,
  ...ALLOWED_CORE_TYPE_FILES,
  ...EXCLUDED_CORE_FILES,
]) {
  if (!fs.existsSync(path.join(SRC, entry))) {
    violations.push(
      `Allowlist entry "${entry}" in scripts/guard-eve-core.mjs does not exist on disk`,
    );
  }
}

function resolveInternalSpecifier(fromRel, spec) {
  let rel;
  if (spec.startsWith("#") && !spec.startsWith("#compiled/")) {
    rel = spec.slice(1).replace(/\.js$/, ".ts");
  } else if (spec.startsWith(".")) {
    rel = path.posix
      .normalize(path.posix.join(path.posix.dirname(fromRel), spec))
      .replace(/\.js$/, ".ts");
  } else {
    return null;
  }
  const candidate = path.join(SRC, rel);
  return fs.existsSync(candidate) ? rel : null;
}

function isNodeGlobalReference(node) {
  const parent = node.parent;
  if (!ts.isIdentifier(node) && !ts.isStringLiteralLikeNode(node)) return false;
  if (!NODE_GLOBALS.has(node.text) || parent === undefined) return false;
  if (
    ts.isStringLiteralLikeNode(node) ||
    (ts.isPropertyAccessExpression(parent) && parent.name === node)
  ) {
    if (!ts.isElementAccessExpression(parent) && !ts.isPropertyAccessExpression(parent)) {
      return false;
    }
    let target = parent.expression;
    while (
      ts.isParenthesizedExpression(target) ||
      ts.isAsExpression(target) ||
      ts.isSatisfiesExpression(target) ||
      ts.isNonNullExpression(target) ||
      ts.isTypeAssertion(target)
    ) {
      target = target.expression;
    }
    return ts.isIdentifier(target) && target.text === "globalThis";
  }
  if (ts.isQualifiedName(parent)) return parent.right !== node;
  return !(
    (ts.isMethodDeclaration(parent) ||
      ts.isMethodSignatureDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignatureDeclaration(parent)) &&
    parent.name === node
  );
}

function isValueImportDeclaration(node) {
  return !isTypeOnlyImportClause(node.importClause);
}

function isValueExportDeclaration(node) {
  return !node.isTypeOnly;
}

function collectBannedTypeEdges(parse, fromRel, text, checkNodeGlobals) {
  const sourceFile = parse(fromRel, text);
  const bannedTargets = new Set();
  const coreTargets = new Set();
  const recordSpecifier = (spec, isValue) => {
    const resolved = resolveInternalSpecifier(fromRel, spec);
    if (
      spec === "eve/internal/legacy-events" ||
      spec.startsWith("#backcompat/") ||
      resolved?.startsWith("backcompat/")
    ) {
      violations.push(
        `Core module "${fromRel}" imports quarantined backcompat module "${spec}"; @eve/core must stay free of legacy/backcompat code`,
      );
    }
    if (resolved !== null) {
      if (isValue && ALLOWED_CORE_TYPE_FILES.has(resolved)) {
        violations.push(
          `Core module "${fromRel}" has a value import from type-only allowlist file "${resolved}"; use \`import type\` or move shared runtime code into core`,
        );
      }
      if (!isAllowedCoreTypePath(resolved)) bannedTargets.add(resolved);
      else if (isAllowedCoreRuntimePath(resolved)) coreTargets.add(resolved);
    }
  };
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text, isValueImportDeclaration(node));
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text, isValueExportDeclaration(node));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      recordSpecifier(node.arguments[0].text, true);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal.text, false);
    } else if (checkNodeGlobals && fromRel !== NODE_RUNTIME && isNodeGlobalReference(node)) {
      violations.push(
        `Core module "${fromRel}" references the Node global "${node.text}"; use Web APIs or ${NODE_RUNTIME}`,
      );
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return {
    bannedTargets: [...bannedTargets].sort(),
    coreTargets: [...coreTargets].sort(),
  };
}

const bundledTexts = new Map();
const bannedTypeEdges = [];

for (const chunk of unmin.chunks) {
  for (const modId of chunk.moduleIds) {
    if (modId.startsWith("\0")) continue;
    if (!modId.startsWith(SRC_PREFIX)) {
      violations.push(`Core closure bundled module outside packages/eve/src: "${modId}"`);
      continue;
    }
    const rel = path.relative(SRC, modId).replaceAll("\\", "/");
    if (bundledFiles.has(rel)) continue;
    bundledFiles.add(rel);

    if (!isAllowedCoreRuntimePath(rel)) {
      violations.push(`Core closure reaches non-core module "${rel}"`);
    }

    const text = fs.readFileSync(modId, "utf8");
    bundledTexts.set(rel, text);
    totalLoc += text.split("\n").length;

    for (const match of text.matchAll(RUNTIME_LOAD_PATTERN)) {
      checkSpecifier(match[1], rel);
    }
    for (const match of text.matchAll(OPTIONAL_LOAD_PATTERN)) {
      optionalBuiltinsFound.add(match[1]);
    }
  }

  for (const spec of [...chunk.imports, ...chunk.dynamicImports]) {
    const importers = externalsBySpec.get(spec);
    const sourceLabel = importers ? [...importers].sort().join(", ") : chunk.fileName;
    checkSpecifier(spec, sourceLabel);
  }
}

const typeParent = new Map([...bundledFiles].sort().map((rel) => [rel, null]));
const formatProvenance = (node, target) => {
  const chain = [target];
  for (let cur = node; cur !== null; cur = typeParent.get(cur) ?? null) chain.push(cur);
  return chain.reverse().join(" -> ");
};
{
  using api = new API();
  const parse = createParser(api);
  for (const rel of typeParent.keys()) {
    const isBundled = bundledFiles.has(rel);
    const text = isBundled ? bundledTexts.get(rel) : fs.readFileSync(path.join(SRC, rel), "utf8");
    const { bannedTargets, coreTargets } = collectBannedTypeEdges(parse, rel, text, isBundled);
    for (const target of bannedTargets) bannedTypeEdges.push(formatProvenance(rel, target));
    for (const next of coreTargets) {
      if (!typeParent.has(next)) typeParent.set(next, rel);
    }
  }
}

bannedTypeEdges.sort();

const MAX_BANNED_TYPE_EDGES = 0;
if (bannedTypeEdges.length > MAX_BANNED_TYPE_EDGES) {
  violations.push(
    `Core type-only edges outside ALLOWED_CORE_TYPE_FILES (${bannedTypeEdges.length}) exceed ratcheted ceiling (${MAX_BANNED_TYPE_EDGES}). Move shared types into core instead of raising the ceiling:\n    ${bannedTypeEdges.join("\n    ")}`,
  );
}

function walkProductionTs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkProductionTs(full, out);
    else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

const unbundledPrefixFiles = [];
for (const prefix of ALLOWED_CORE_PREFIXES) {
  if (!prefix.endsWith("/")) continue;
  for (const full of walkProductionTs(path.join(SRC, prefix))) {
    const rel = path.relative(SRC, full).replaceAll("\\", "/");
    if (!EXCLUDED_CORE_FILES.has(rel) && !bundledFiles.has(rel)) {
      unbundledPrefixFiles.push(rel);
    }
  }
}
unbundledPrefixFiles.sort();

const MAX_UNBUNDLED_PREFIX_FILES = 165;
if (unbundledPrefixFiles.length > MAX_UNBUNDLED_PREFIX_FILES) {
  violations.push(
    `Unbundled production files inside ALLOWED_CORE_PREFIXES directories (${unbundledPrefixFiles.length}) exceed ratcheted ceiling (${MAX_UNBUNDLED_PREFIX_FILES}). Move host-only files out of core prefixes or add them to EXCLUDED_CORE_FILES instead of raising the ceiling`,
  );
}

// Coarse dependency-leak alarm (not a tight byte ratchet; bare-core 35 KB is the tight kernel ratchet).
const MAX_MIN_BYTES = 500 * 1024;
if (min.bytes > MAX_MIN_BYTES) {
  violations.push(
    `Core minified bundle (${(min.bytes / 1024).toFixed(1)} KB) exceeds budget (${(MAX_MIN_BYTES / 1024).toFixed(1)} KB)`,
  );
}

const BARE_CORE_ENTRY = "\0bare-core-entry";
const BARE_CORE_TARGET = path.join(SRC, "embed/bare-core-agent.ts");
const BARE_CORE_MAX_MIN_BYTES = 35 * 1024;
const BARE_CORE_BANNED = [
  "default-harness",
  "compaction-harness",
  "continuation-harness",
  "default-policies",
  "default-tools",
  "durable-tools",
  "cache-aware-waits",
  "validate-harness-request",
];

async function buildBareCoreBundle() {
  const bundle = await rolldown({
    external: (id) =>
      id === "ai" ||
      id.startsWith("ai/") ||
      id === "zod" ||
      id.startsWith("node:") ||
      id.startsWith("#compiled/") ||
      (!id.startsWith("#") && !id.startsWith(".") && !path.isAbsolute(id)),
    input: BARE_CORE_ENTRY,
    platform: "browser",
    plugins: [
      {
        name: "eve-bare-core-entry",
        resolveId(source) {
          if (source === BARE_CORE_ENTRY) return BARE_CORE_ENTRY;
          if (source.startsWith("#") && !source.startsWith("#compiled/")) {
            const candidate = path.join(SRC, source.slice(1).replace(/\.js$/, ".ts"));
            if (fs.existsSync(candidate)) return candidate;
          }
          return null;
        },
        load(id) {
          if (id === BARE_CORE_ENTRY) {
            return `export { createBareCoreAgent } from ${JSON.stringify(BARE_CORE_TARGET)};`;
          }
          return null;
        },
      },
    ],
  });
  const unminResult = await bundle.generate({ format: "esm", minify: false });
  const minResult = await bundle.generate({ format: "esm", minify: true });
  await bundle.close();
  return { minResult, unminResult };
}

const bareBundle = await buildBareCoreBundle();
const bareUnmin = measureChunks(bareBundle.unminResult.output);
const bareMin = measureChunks(bareBundle.minResult.output);
const bareFiles = new Set();
for (const chunk of bareUnmin.chunks) {
  for (const modId of chunk.moduleIds) {
    if (modId.startsWith("\0")) continue;
    const rel = modId.startsWith(SRC_PREFIX)
      ? path.relative(SRC, modId).replaceAll("\\", "/")
      : modId;
    bareFiles.add(rel);
    for (const banned of BARE_CORE_BANNED) {
      if (rel.includes(banned)) {
        violations.push(
          `Bare core bundle (createBareCoreAgent) pulled in banned module "${rel}" (matched "${banned}")`,
        );
      }
    }
  }
}
if (bareMin.bytes > BARE_CORE_MAX_MIN_BYTES) {
  violations.push(
    `Bare core minified bundle (${(bareMin.bytes / 1024).toFixed(1)} KB) exceeds budget (${(BARE_CORE_MAX_MIN_BYTES / 1024).toFixed(1)} KB)`,
  );
}

console.log(
  `[eve:guard:eve-core] files=${bundledFiles.size} loc=${totalLoc} bundleLines=${unmin.lines} chunks=${min.chunks.length} unmin=${(unmin.bytes / 1024).toFixed(1)}KB min=${(min.bytes / 1024).toFixed(1)}KB gzip=${(min.gzipBytes / 1024).toFixed(1)}KB bannedTypeEdges=${bannedTypeEdges.length}/${MAX_BANNED_TYPE_EDGES} unbundledPrefixFiles=${unbundledPrefixFiles.length}/${MAX_UNBUNDLED_PREFIX_FILES}`,
);
console.log(
  `[eve:guard:eve-core] bare-core files=${bareFiles.size} unmin=${(bareUnmin.bytes / 1024).toFixed(1)}KB min=${(bareMin.bytes / 1024).toFixed(1)}KB gzip=${(bareMin.gzipBytes / 1024).toFixed(1)}KB`,
);
console.log(
  `[eve:guard:eve-core] compiled=[${[...compiledFound].sort().join(", ")}] node=[${[...builtinsFound].sort().join(", ")}] optionalNode=[${[...optionalBuiltinsFound].sort().join(", ")}] pkgs=[${[...pkgsFound].sort().join(", ")}]`,
);

if (violations.length > 0) {
  console.error(`[eve:guard:eve-core] FAIL (${violations.length} violations):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log("[eve:guard:eve-core] ok — core boundary and bundle budget passed.");

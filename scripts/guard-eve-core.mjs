#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "packages/eve/src");
const ENTRY = path.join(SRC, "embed/core-entry.ts");

const BUNDLED_VALIDATOR = "#compiled/@cfworker/json-schema/index.js";
const VALIDATOR_PATH = path.join(
  ROOT,
  "packages/eve/.generated/compiled",
  BUNDLED_VALIDATOR.slice("#compiled/".length),
);
const ALLOWED_COMPILED = new Set([
  "#compiled/@ai-sdk/provider/index.js",
  BUNDLED_VALIDATOR,
  "#compiled/zod/index.js",
]);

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

const BANNED_PREFIXES = [
  "backcompat/",
  "compiler/",
  "cli/",
  "testing/",
  "internal/nitro/",
  "hosts/local/",
  "hosts/workflow/",
  "channels/",
  "public/channels/",
  "execution/session/",
  "execution/tool-stub-host.ts",
  "hosts/workflow/tools/serve.ts",
  "hosts/workflow/tools/step.ts",
  "hosts/workflow/tools/body.ts",
  "execution/tools/workflow/start.ts",
  "hosts/workflow/tools/owner.ts",
  "hosts/workflow/tools/ask.ts",
  "execution/tools/workflow/messages.ts",
  "hosts/workflow/tools/withdraw-step.ts",
  "sandbox/runtime/session.ts",
  "sandbox/runtime/manager.ts",
  "sandbox/runtime/providers/",
  "sandbox/runtime/internal-shell.ts",
  "sandbox/runtime/abort-bound-session.ts",
  "execution/catalog/",
  "execution/tasks/table.ts",
  "execution/tasks/render.ts",
  "execution/tasks/model-step.ts",
  "execution/hitl/sign-in-callbacks.ts",
  "execution/tool-auth.ts",
  "connections/runtime/",
  "runtime/graph.ts",
  "tool-stubs/",
  "channel/types.ts",
  "shared/session.ts",
  "instrumentation/tracing/",
  "protocol/session-events/checker.ts",
  "protocol/session-projection/ui-selectors.ts",
  "tools/approval/policies.ts",
  "ai/decide.ts",
  "definitions/tools.ts",
  "definitions/skills.ts",
  "definitions/instructions.ts",
  "definitions/definition.ts",
  "definitions/kernel.ts",
  "definitions/step.ts",
  "definitions/state.ts",
  "definitions/memos.ts",
  "definitions/model.ts",
  "definitions/agent-definitions.ts",
  "definitions/cached-slot.ts",
  "definitions/compiled-stack.ts",
  "definitions/intents.ts",
  "definitions/continuation.ts",
  "dynamic/definition.ts",
  "internal/authored-definition/source-identity.ts",
  "runtime/register-eve-host.ts",
  "runtime/sessions/compiled-session-agent.ts",
  "runtime/agent/resolve-model.ts",
  "harness/session-machine/host-transitions.ts",
  "kernel/relay.ts",
  "kernel/interrupted-batch.ts",
  "execution/hitl/authorization-attempts.ts",
  "shared/authorization-callback-url.ts",
  "shared/ulid.ts",
  "connections/",
  "execution/tasks/dispatch.ts",
  "execution/code-mode/program-calls.ts",
  "execution/code-mode/agent-call-reference.ts",
  "runtime/subagents/",
  "shared/workflow-function-id.ts",
  "harness/workflow-admission.ts",
  "shared/action-types.ts",
  "shared/json-schemas.ts",
  "protocol/session-events/families/call.ts",
  "approval/agent.ts",
  "context/turn-authority-host.ts",
  "protocol/session-projection/fold-events.ts",
  "shared/json-bounds.ts",
  "tools/model-output-builders.ts",
  "tools/provided/prepare-json-schema.ts",
  "tools/schema-combinators.ts",
];

const rootRequire = createRequire(import.meta.url);
const ts = createRequire(rootRequire.resolve("@microsoft/api-extractor/package.json"))(
  "typescript",
);
const require = createRequire(path.join(ROOT, "packages/eve/package.json"));
const { rolldown } = require("rolldown");

const externalsBySpec = new Map();

function isExternalSpecifier(id) {
  if (id === BUNDLED_VALIDATOR) return false;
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
  if (!fs.existsSync(VALIDATOR_PATH)) {
    throw new Error("Run `pnpm build:compiled` before checking the core bundle.");
  }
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
          if (source === BUNDLED_VALIDATOR) return VALIDATOR_PATH;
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

function isBannedPath(rel) {
  return BANNED_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(prefix));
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
  if (!NODE_GLOBALS.has(node.text) || parent === undefined) return false;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) {
    return parent.name !== node && parent.right !== node;
  }
  return !(
    (ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent)) &&
    parent.name === node
  );
}

function collectBannedTypeEdges(fromRel, text) {
  const sourceFile = ts.createSourceFile(fromRel, text, ts.ScriptTarget.Latest, true);
  const targets = new Set();
  const recordSpecifier = (spec) => {
    const resolved = resolveInternalSpecifier(fromRel, spec);
    if (resolved !== null && isBannedPath(resolved)) targets.add(resolved);
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal.text);
    } else if (ts.isIdentifier(node) && fromRel !== NODE_RUNTIME && isNodeGlobalReference(node)) {
      violations.push(
        `Core module "${fromRel}" references the Node global "${node.text}"; use Web APIs or ${NODE_RUNTIME}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...targets].sort().map((target) => `${fromRel} -> ${target}`);
}

const bannedTypeEdges = [];

for (const chunk of unmin.chunks) {
  for (const modId of chunk.moduleIds) {
    if (modId.startsWith("\0")) continue;
    if (modId === VALIDATOR_PATH) {
      checkSpecifier(BUNDLED_VALIDATOR, chunk.fileName);
      for (const match of fs.readFileSync(modId, "utf8").matchAll(RUNTIME_LOAD_PATTERN)) {
        checkSpecifier(match[1], BUNDLED_VALIDATOR);
      }
      continue;
    }
    if (!modId.startsWith(SRC_PREFIX)) {
      violations.push(`Core closure bundled module outside packages/eve/src: "${modId}"`);
      continue;
    }
    const rel = path.relative(SRC, modId).replaceAll("\\", "/");
    if (bundledFiles.has(rel)) continue;
    bundledFiles.add(rel);

    if (isBannedPath(rel)) {
      violations.push(`Core closure reaches banned internal module "${rel}"`);
    }

    const text = fs.readFileSync(modId, "utf8");
    totalLoc += text.split("\n").length;

    for (const match of text.matchAll(RUNTIME_LOAD_PATTERN)) {
      checkSpecifier(match[1], rel);
    }
    for (const match of text.matchAll(OPTIONAL_LOAD_PATTERN)) {
      optionalBuiltinsFound.add(match[1]);
    }

    bannedTypeEdges.push(...collectBannedTypeEdges(rel, text));
  }

  for (const spec of [...chunk.imports, ...chunk.dynamicImports]) {
    const importers = externalsBySpec.get(spec);
    const sourceLabel = importers ? [...importers].sort().join(", ") : chunk.fileName;
    checkSpecifier(spec, sourceLabel);
  }
}

bannedTypeEdges.sort();

const MAX_BANNED_TYPE_EDGES = 0;
if (bannedTypeEdges.length > MAX_BANNED_TYPE_EDGES) {
  violations.push(
    `Core type-only edges into BANNED_PREFIXES (${bannedTypeEdges.length}) exceed ratcheted ceiling (${MAX_BANNED_TYPE_EDGES}). Move shared types into core instead of raising the ceiling:\n    ${bannedTypeEdges.join("\n    ")}`,
  );
}

const MAX_MIN_BYTES = 382 * 1024;
if (min.bytes > MAX_MIN_BYTES) {
  violations.push(
    `Core minified bundle (${(min.bytes / 1024).toFixed(1)} KB) exceeds budget (${(MAX_MIN_BYTES / 1024).toFixed(1)} KB)`,
  );
}

console.log(
  `[eve:guard:eve-core] files=${bundledFiles.size} loc=${totalLoc} bundleLines=${unmin.lines} chunks=${min.chunks.length} unmin=${(unmin.bytes / 1024).toFixed(1)}KB min=${(min.bytes / 1024).toFixed(1)}KB gzip=${(min.gzipBytes / 1024).toFixed(1)}KB bannedTypeEdges=${bannedTypeEdges.length}/${MAX_BANNED_TYPE_EDGES}`,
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

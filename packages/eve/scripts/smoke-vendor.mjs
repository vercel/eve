import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const vendorDir = join(packageRoot, "dist", "vendor");
const require = createRequire(import.meta.url);

if (!existsSync(vendorDir)) {
  throw new Error(`Missing ${vendorDir}. Run "pnpm --filter eve build" first.`);
}

const topLevelFacades = (await readdir(vendorDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));

assert.ok(topLevelFacades.length > 0, "Expected at least one top-level dist/vendor/*.js facade.");

const loadedModules = new Map();
for (const fileName of topLevelFacades) {
  const mod = await import(pathToFileURL(join(vendorDir, fileName)).href);
  assert.ok(
    Object.keys(mod).length > 0,
    `Vendor facade "dist/vendor/${fileName}" evaluated with zero exports.`,
  );
  loadedModules.set(fileName, mod);
}

const workflowRuntime = loadedModules.get("workflow-core-runtime.js");
assert.ok(workflowRuntime, "Expected dist/vendor/workflow-core-runtime.js facade.");
assert.equal(typeof workflowRuntime.getWorld, "function");
await assert.rejects(
  async () => await workflowRuntime.getWorld(),
  /Unsupported in eve: @workflow\/core createWorld\(\)/u,
  "Expected @workflow/core throw-on-call createWorld() stub to reject when no world is installed.",
);

const worldLocalManifest = JSON.parse(
  readFileSync(
    join(dirname(require.resolve("@workflow/world-local")), "..", "package.json"),
    "utf8",
  ),
);
const worldLocalSource = readFileSync(join(vendorDir, "workflow-world-local.js"), "utf8");
assert.ok(
  !worldLocalSource.includes("'bundled'") &&
    !worldLocalSource.includes('"bundled"') &&
    !worldLocalSource.includes("`bundled`"),
  "Expected stamp-package-version to replace the 'bundled' fallback in workflow-world-local.js.",
);
const worldLocalMod = loadedModules.get("workflow-world-local.js");
assert.equal(typeof worldLocalMod.createWorld, "function");
const localWorld = worldLocalMod.createWorld({ dataDir: join(tmpdir(), "eve-vendor-smoke") });
const deploymentId = await localWorld.getDeploymentId();
assert.equal(
  deploymentId,
  `dpl_local@${worldLocalManifest.version}`,
  `Expected workflow-world-local deployment id to embed version ${worldLocalManifest.version}.`,
);

const oidcMod = loadedModules.get("vercel-oidc.js");
assert.equal(typeof oidcMod.getVercelOidcToken, "function");
assert.equal(
  Object.hasOwn(oidcMod, "getVercelToken"),
  false,
  "Expected package-file redirect for @vercel/oidc to omit eager getVercelToken re-export.",
);
const oidcSource = readFileSync(join(vendorDir, "vercel-oidc.js"), "utf8");
for (const match of oidcSource.matchAll(/from\s*["'](\.[^"']+)["']/gu)) {
  const chunkSource = readFileSync(join(vendorDir, match[1].replace(/^\.\//u, "")), "utf8");
  assert.equal(
    chunkSource.includes("cli-exec"),
    false,
    `Expected dist/vendor/vercel-oidc.js static chunk "${match[1]}" not to inline @vercel/cli-exec.`,
  );
  assert.ok(
    chunkSource.includes("import("),
    `Expected dist/vendor/vercel-oidc.js static chunk "${match[1]}" to keep token-util lazily imported.`,
  );
}

const workflowPrivate = loadedModules.get("workflow-core-private.js");
assert.equal(typeof workflowPrivate.registerStepFunction, "function");
assert.equal(typeof workflowPrivate.getStepFunction, "function");
const probeStepId = "__eve_vendor_smoke_probe_step__";
const probeStepFn = () => "ok";
workflowPrivate.registerStepFunction(probeStepId, probeStepFn);
assert.equal(workflowPrivate.getStepFunction(probeStepId), probeStepFn);

const vercelBlob = loadedModules.get("vercel-blob.js");
assert.equal(typeof vercelBlob.put, "function");
assert.equal(typeof vercelBlob.get, "function");
const vercelBlobSource = readFileSync(join(vendorDir, "vercel-blob.js"), "utf8");
assert.ok(
  !vercelBlobSource.includes('"undici"') && !vercelBlobSource.includes("`undici`"),
  "Expected @vercel/blob module replacement to drop undici.",
);

assert.ok(
  existsSync(join(vendorDir, "windows.ps1")),
  "Expected co-located windows.ps1 asset next to dist/vendor/just-secrets.js.",
);

const mcpServer = loadedModules.get("modelcontextprotocol-server.js");
const mcpCfValidator = loadedModules.get("modelcontextprotocol-server--validators-cf-worker.js");
assert.equal(typeof mcpServer.fromJsonSchema, "function");
assert.equal(typeof mcpCfValidator.CfWorkerJsonSchemaValidator, "function");
const mcpSchema = mcpServer.fromJsonSchema(
  {
    type: "object",
    properties: { values: { type: "array", items: { type: "string", format: "email" } } },
  },
  new mcpCfValidator.CfWorkerJsonSchemaValidator(),
);
const mcpInvalid = await mcpSchema["~standard"].validate({ values: ["bad", "bad"] });
assert.ok(Array.isArray(mcpInvalid.issues) && mcpInvalid.issues.length > 0);
assert.ok(JSON.stringify(mcpInvalid.issues).includes("/values/0"));
assert.ok(!JSON.stringify(mcpInvalid.issues).includes("/values/1"));

const { z } = await import("zod");
const vercelQueue = loadedModules.get("vercel-queue.js");
assert.equal(typeof vercelQueue.PollingQueueClient, "function");
assert.equal(typeof vercelQueue.handleCallback, "function");
const zodSchema = z.object({ ok: z.boolean() });
assert.deepEqual(zodSchema.parse({ ok: true }), { ok: true });

process.stdout.write(
  `[eve:smoke-vendor] ok — imported ${topLevelFacades.length} facades and verified policy.replace + interop.\n`,
);

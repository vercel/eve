import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const vendorDir = join(packageRoot, "dist", "vendor");

if (!existsSync(vendorDir)) {
  throw new Error(`Missing ${vendorDir}. Run "pnpm --filter eve build" first.`);
}

const topLevelFacades = (await readdir(vendorDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
  .map((entry) => entry.name)
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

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
const previousTargetWorld = process.env.WORKFLOW_TARGET_WORLD;
try {
  process.env.WORKFLOW_TARGET_WORLD = "local";
  await assert.rejects(
    async () => await workflowRuntime.getWorld(),
    /Unsupported in eve: @workflow\/core createWorld\(\) from "@workflow\/world-local"\./u,
    "Expected @workflow/core throw-on-call stub for @workflow/world-local.",
  );
  process.env.WORKFLOW_TARGET_WORLD = "vercel";
  await assert.rejects(
    async () => await workflowRuntime.getWorld(),
    /Unsupported in eve: @workflow\/core createWorld\(\) from "@workflow\/world-vercel"\./u,
    "Expected @workflow/core throw-on-call stub for @workflow/world-vercel.",
  );
} finally {
  if (previousTargetWorld === undefined) {
    delete process.env.WORKFLOW_TARGET_WORLD;
  } else {
    process.env.WORKFLOW_TARGET_WORLD = previousTargetWorld;
  }
}

const worldLocalVersion = JSON.parse(
  readFileSync(
    join(packageRoot, "node_modules", "@workflow", "world-local", "package.json"),
    "utf8",
  ),
).version;
const worldLocalMod = loadedModules.get("workflow-world-local.js");
assert.equal(typeof worldLocalMod.createWorld, "function");
const smokeTempDir = await mkdtemp(join(tmpdir(), "eve-vendor-smoke-"));
let localWorld;
try {
  localWorld = worldLocalMod.createWorld({ dataDir: smokeTempDir });
  const deploymentId = await localWorld.getDeploymentId();
  assert.equal(
    deploymentId,
    `dpl_local@${worldLocalVersion}`,
    `Expected workflow-world-local deployment id to embed version ${worldLocalVersion}.`,
  );
} finally {
  if (typeof localWorld?.close === "function") {
    await localWorld.close().catch(() => undefined);
  }
  await rm(smokeTempDir, { recursive: true, force: true });
}

const oidcMod = loadedModules.get("vercel-oidc.js");
assert.equal(typeof oidcMod.getVercelOidcToken, "function");
assert.equal(
  Object.hasOwn(oidcMod, "getVercelToken"),
  false,
  "Expected package-file redirect for @vercel/oidc to omit eager getVercelToken re-export.",
);

const workflowPrivate = loadedModules.get("workflow-core-private.js");
assert.equal(typeof workflowPrivate.registerStepFunction, "function");
assert.equal(typeof workflowPrivate.getStepFunction, "function");
const probeStepId = "__eve_vendor_smoke_probe_step__";
const probeStepFn = () => "ok";
workflowPrivate.registerStepFunction(probeStepId, probeStepFn);
assert.equal(workflowPrivate.getStepFunction(probeStepId), probeStepFn);

const { z } = await import("zod");
const mcpServer = loadedModules.get("modelcontextprotocol-server.js");
const mcpCfValidator = loadedModules.get("modelcontextprotocol-server--validators-cf-worker.js");
assert.equal(typeof mcpServer.fromJsonSchema, "function");
assert.equal(typeof mcpServer.McpServer, "function");
assert.equal(typeof mcpCfValidator.CfWorkerJsonSchemaValidator, "function");
new mcpServer.McpServer({ name: "eve-vendor-smoke", version: "1.0.0" }).registerTool(
  "ping",
  { inputSchema: { query: z.string().min(1) } },
  async () => ({ content: [] }),
);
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

const aiSdkOtel = loadedModules.get("ai-sdk-otel.js");
assert.equal(typeof aiSdkOtel.OpenTelemetry, "function");
new aiSdkOtel.OpenTelemetry();

process.stdout.write(
  `[eve:smoke-vendor] ok — imported ${topLevelFacades.length} facades and verified policy.replace + interop.\n`,
);

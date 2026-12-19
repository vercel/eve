import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createContext, runInContext } from "node:vm";

import { describe, expect, it } from "vitest";
import { useScenarioApp } from "#testing/scenario-app.js";
import { FatalError, RetryableError } from "#compiled/@workflow/errors/index.js";
import { dehydrateStepError, hydrateStepError } from "#compiled/@workflow/core/serialization.js";
import {
  resolvePackageRoot,
  resolvePackageSourceDirectoryPath,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
} from "#internal/application/package.js";

import { WorkflowBundleBuilder } from "#internal/workflow-build/builder.js";
import { bundleFinalWorkflowOutput } from "#internal/workflow-build/builder-support.js";
import type { WorkflowManifest } from "#internal/workflow-build/workflow-builders.js";

const runFile = promisify(execFile);
const scenarioApp = useScenarioApp();

const INSTALLED_BUILD_SCRIPT = `
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [eveRoot, appRoot, outDir, inlineSourcemap] = process.argv.slice(1);
const builderPath = join(eveRoot, "dist", "src", "internal", "workflow-build", "builder.js");
const { WorkflowBundleBuilder } = await import(pathToFileURL(builderPath).href);
const compiledArtifactsBootstrapPath = join(outDir, "bootstrap.mjs");
await mkdir(outDir, { recursive: true });
await writeFile(compiledArtifactsBootstrapPath, "export {};\\n");
await new WorkflowBundleBuilder({
  agentName: "installed",
  appRoot,
  compiledArtifactsBootstrapPath,
  inlineSourcemap: inlineSourcemap === "true",
  outDir,
  rootDir: eveRoot,
}).build();
`;

const REQUIRE_EXPORT_MARKER = "eve-workflow-conditional-require-export";
const IMPORT_EXPORT_MARKER = "eve-workflow-conditional-import-export";

async function writeConditionalRequirePackages(root: string): Promise<void> {
  const parentRoot = join(root, "node_modules", "cjs-parent");
  const baseRoot = join(root, "node_modules", "conditional-base");
  await Promise.all([mkdir(parentRoot, { recursive: true }), mkdir(baseRoot, { recursive: true })]);
  await Promise.all([
    writeFile(
      join(parentRoot, "index.cjs"),
      'const Base = require("conditional-base");\nmodule.exports = class Child extends Base {};\n',
    ),
    writeFile(
      join(parentRoot, "package.json"),
      `${JSON.stringify({ main: "./index.cjs", name: "cjs-parent", version: "1.0.0" })}\n`,
    ),
    writeFile(
      join(baseRoot, "import.mjs"),
      `export default { source: ${JSON.stringify(IMPORT_EXPORT_MARKER)} };\n`,
    ),
    writeFile(
      join(baseRoot, "package.json"),
      `${JSON.stringify({
        exports: { ".": { import: "./import.mjs", require: "./require.cjs" } },
        name: "conditional-base",
        type: "module",
        version: "1.0.0",
      })}\n`,
    ),
    writeFile(
      join(baseRoot, "require.cjs"),
      `module.exports = class Base { constructor() { this.source = ${JSON.stringify(REQUIRE_EXPORT_MARKER)}; } };\n`,
    ),
  ]);
}

class InspectableWorkflowBundleBuilder extends WorkflowBundleBuilder {
  readonly outDir: string;

  constructor(options: ConstructorParameters<typeof WorkflowBundleBuilder>[0]) {
    super(options);
    this.outDir = options.outDir;
  }

  get snapshot() {
    return this.config;
  }
}

class StepEntryOnlyWorkflowBundleBuilder extends WorkflowBundleBuilder {
  readonly inputFiles: readonly string[];

  capturedManifest: unknown;
  workflowBundleCalls = 0;

  constructor(
    options: ConstructorParameters<typeof WorkflowBundleBuilder>[0],
    inputFiles: readonly string[],
  ) {
    super(options);
    this.inputFiles = inputFiles;
  }

  protected override async getInputFiles(): Promise<string[]> {
    return [...this.inputFiles];
  }

  protected override async createManifest({
    manifest,
  }: {
    manifest: WorkflowManifest;
    manifestDir: string;
    workflowBundlePath: string;
  }): Promise<string | undefined> {
    this.capturedManifest = manifest;
    return undefined;
  }

  protected override async createWorkflowsBundle(): Promise<{
    manifest: Record<string, never>;
  }> {
    this.workflowBundleCalls += 1;
    return { manifest: {} };
  }
}

class FixtureWorkflowBundleBuilder extends WorkflowBundleBuilder {
  readonly inputFiles: readonly string[];

  constructor(
    options: ConstructorParameters<typeof WorkflowBundleBuilder>[0],
    inputFiles: readonly string[],
  ) {
    super(options);
    this.inputFiles = inputFiles;
  }

  protected override async getInputFiles(): Promise<string[]> {
    return [...this.inputFiles];
  }

  protected override async createManifest(): Promise<string | undefined> {
    return undefined;
  }
}

describe("WorkflowBundleBuilder", () => {
  it("uses the authored app root as the workflow builder project root", () => {
    const appRoot = "/tmp/eve-app";
    const rootDir = resolvePackageRoot();
    const builder = new InspectableWorkflowBundleBuilder({
      agentName: "test-agent",
      appRoot,
      compiledArtifactsBootstrapPath: "/tmp/compiled-artifacts-bootstrap.js",
      outDir: "/tmp/eve-workflows",
      rootDir,
    });

    expect(builder.snapshot.projectRoot).toBe(appRoot);
    expect(builder.snapshot.workingDir).toBe(rootDir);
    expect(builder.snapshot.dirs).toEqual([
      resolvePackageSourceDirectoryPath("src/backcompat"),
      resolvePackageSourceDirectoryPath("src/hosts/workflow"),
    ]);
  });

  it("writes a Nitro-owned step registration entry", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-step-entry-"));
    const outDir = join(tempRoot, "workflow-build");
    const stepFilePath = join(tempRoot, "steps", "ping.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await mkdir(join(tempRoot, "steps"), { recursive: true });
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          "globalThis.__eveCompiledArtifactsInstalled = true;\n",
        ),
        writeFile(
          stepFilePath,
          ["export async function ping() {", '  "use step";', '  return "pong";', "}", ""].join(
            "\n",
          ),
        ),
      ]);

      const builder = new StepEntryOnlyWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [stepFilePath],
      );

      const artifacts = await builder.build();

      expect(artifacts).toEqual({
        stepTargets: [
          resolveWorkflowModulePath("workflow/internal/builtins"),
          compiledArtifactsBootstrapPath,
          stepFilePath,
        ],
        stepsPath: join(outDir, "steps.mjs"),
        workflowsPath: join(outDir, "workflows.mjs"),
      });
      await expect(readFile(join(outDir, "steps.mjs"), "utf8")).resolves.toContain(
        resolveWorkflowModulePath("workflow/internal/builtins"),
      );
      await expect(readFile(join(outDir, "steps.mjs"), "utf8")).resolves.toContain(
        "compiled-artifacts-bootstrap.mjs",
      );
      await expect(readFile(join(outDir, "steps.mjs"), "utf8")).resolves.toContain("steps/ping.ts");
      await expect(readFile(join(outDir, "steps.mjs"), "utf8")).resolves.toContain(
        "export const __steps_registered = true;",
      );
      expect(builder.workflowBundleCalls).toBe(1);
      expect(JSON.stringify(builder.capturedManifest)).toContain("ping");
      expect(JSON.stringify(builder.capturedManifest)).toContain("step//");
      expect(JSON.stringify(builder.capturedManifest)).not.toContain(
        "__eveInstallCompiledArtifactsStep",
      );
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("writes the workflow bundle beside the step entry it imports", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-nitro-outputs-"));
    const outDir = join(tempRoot, "workflow");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await Promise.all([
        writeFile(compiledArtifactsBootstrapPath, "export {};\n"),
        writeFile(
          flowFilePath,
          [
            "export async function ping() {",
            '  "use step";',
            '  return "pong";',
            "}",
            "export async function flow() {",
            '  "use workflow";',
            "  return ping();",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const build = (inlineSourcemap?: boolean) =>
        new FixtureWorkflowBundleBuilder(
          {
            agentName: "test-agent",
            appRoot: tempRoot,
            compiledArtifactsBootstrapPath,
            inlineSourcemap,
            outDir,
            rootDir: tempRoot,
          },
          [flowFilePath],
        ).build();
      const readWorkflowCode = () => readFile(join(outDir, "workflows.code.txt"), "utf8");

      await build();
      const workflowSource = await readFile(join(outDir, "workflows.mjs"), "utf8");
      expect(workflowSource).toContain('from "./steps.mjs";');
      expect(workflowSource).toContain("workflows.code.txt");
      expect(await readWorkflowCode()).toContain("sourceMappingURL=data:application/json");

      await build(false);
      expect(await readWorkflowCode()).not.toContain("sourceMappingURL");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("preserves require exports in workflow CommonJS dependencies", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-conditions-"));
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await writeConditionalRequirePackages(tempRoot);
      await Promise.all([
        writeFile(compiledArtifactsBootstrapPath, "export {};\n"),
        writeFile(
          flowFilePath,
          [
            'import Child from "cjs-parent";',
            "export async function conditionalWorkflow() {",
            '  "use workflow";',
            "  return new Child().source;",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [flowFilePath],
      );

      await builder.build();

      const workflowSource = await readFile(join(outDir, "workflows.code.txt"), "utf8");
      expect(workflowSource).toContain(REQUIRE_EXPORT_MARKER);
      expect(workflowSource).not.toContain(IMPORT_EXPORT_MARKER);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("keeps generated workflow code out of the entrypoint source", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-code-literal-"));
    const outDir = join(tempRoot, "workflow-build");
    const stepFilePath = join(tempRoot, "steps", "ping.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    class TemplateLiteralWorkflowBundleBuilder extends FixtureWorkflowBundleBuilder {
      protected override async createWorkflowsBundle({ outfile }: { outfile: string }): Promise<{
        manifest: Record<string, never>;
      }> {
        const workflowBundleCode = [
          "globalThis.__private_workflows = new Map();",
          'const value = `template ${"literal"}`;',
          'const runtimeSpecifier = "workflow/runtime";',
          "//# sourceMappingURL=data:application/json;base64,ZmFrZQ==",
        ].join("\n");

        await bundleFinalWorkflowOutput({
          code: workflowBundleCode,
          outfile,
          queueNamespace: "eve746573742d6167656e74",
          stepRegistrationsPath: join(outDir, "steps.mjs"),
        });

        return { manifest: {} };
      }
    }

    try {
      await mkdir(join(tempRoot, "steps"), { recursive: true });
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          [
            "export async function __eveInstallCompiledArtifactsStep() {",
            '  "use step";',
            "  return null;",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          stepFilePath,
          ["export async function ping() {", '  "use step";', '  return "pong";', "}", ""].join(
            "\n",
          ),
        ),
      ]);

      const builder = new TemplateLiteralWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [stepFilePath],
      );

      await builder.build();

      const workflowsSource = await readFile(join(outDir, "workflows.mjs"), "utf8");
      const workflowCode = await readFile(join(outDir, "workflows.code.txt"), "utf8");

      expect(workflowsSource).toContain(
        `import workflowCode from ${JSON.stringify(`text:${join(outDir, "workflows.code.txt").replaceAll("\\", "/")}`)};`,
      );
      expect(workflowsSource).not.toContain('template ${"literal"}');
      expect(workflowsSource).not.toContain('"workflow/runtime";');
      expect(workflowCode).toContain('template ${"literal"}');
      expect(workflowCode).toContain("sourceMappingURL=data:application/json;base64,ZmFrZQ==");
      expect(workflowsSource).toContain(resolveWorkflowModulePath("workflow/runtime"));
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("fails the driver build when a node builtin reaches the workflow body", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-node-leak-"));
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const helperFilePath = join(tempRoot, "plain-helper.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          [
            "export async function __eveInstallCompiledArtifactsStep() {",
            '  "use step";',
            "  return null;",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          helperFilePath,
          [
            'import { inspect } from "node:util";',
            "export function describeValue(value) {",
            "  return inspect(value);",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          flowFilePath,
          [
            'import { describeValue } from "./plain-helper.ts";',
            "export async function leakyFlow(input) {",
            '  "use workflow";',
            "  return describeValue(input);",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [flowFilePath],
      );

      await expect(builder.build()).rejects.toThrow(
        /Workflow bundle cannot import Node\.js builtin "node:util".*use step/s,
      );
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("fails the driver build when a workflow body calls eve/workflow/api", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-api-in-body-"));
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          [
            "export async function __eveInstallCompiledArtifactsStep() {",
            '  "use step";',
            "  return null;",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          flowFilePath,
          [
            'import { start } from "eve/workflow/api";',
            "export async function child() {",
            '  "use workflow";',
            "  return 1;",
            "}",
            "export async function parent() {",
            '  "use workflow";',
            "  return await start(child, []);",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [flowFilePath],
      );

      await expect(builder.build()).rejects.toThrow(
        /cannot import "eve\/workflow\/api".*not available inside a workflow body.*"use step"/s,
      );
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("bundles hook ownership checks through the workflow core shim", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-hook-conflict-"));
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          [
            "export async function __eveInstallCompiledArtifactsStep() {",
            '  "use step";',
            "  return null;",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          flowFilePath,
          [
            'import { createHook } from "eve/workflow";',
            'import { lock, LockLostError, rateLimit, RateLimitMaxWaitError } from "eve/experimental/workflow";',
            "export async function claimHook() {",
            '  "use workflow";',
            '  try { await rateLimit({ key: "shared", limit: 1, period: "1s" }); } catch (error) { if (!RateLimitMaxWaitError.is(error)) throw error; }',
            '  try { await using slot = await lock("shared"); void slot.fencingToken; } catch (error) { if (!LockLostError.is(error)) throw error; }',
            '  const hook = createHook({ token: "shared-token" });',
            "  const conflict = await hook.getConflict();",
            "  return conflict?.runId ?? null;",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: resolvePackageRoot(),
        },
        [flowFilePath],
      );

      await builder.build();

      const decodedWorkflowCode = await readFile(join(outDir, "workflows.code.txt"), "utf8");

      expect(decodedWorkflowCode).toContain("getConflict");
      expect(decodedWorkflowCode).toContain("WORKFLOW_CREATE_HOOK");
      expect(decodedWorkflowCode).toContain("WORKFLOW_LOCK");
      expect(decodedWorkflowCode).toContain("LockLostError");
      expect(decodedWorkflowCode).toContain("WORKFLOW_RATE_LIMIT");
      expect(decodedWorkflowCode).toContain("RateLimitMaxWaitError");
      expect(decodedWorkflowCode).not.toContain("runtime/run.js");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("bundles isScheduleAuth from eve/schedules inside a workflow body", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "eve-workflow-schedule-auth-"));
    const flowPath = join(appRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(appRoot, "bootstrap.mjs");
    const eveRoot = resolvePackageRoot();
    try {
      await mkdir(join(appRoot, "node_modules"));
      await symlink(eveRoot, join(appRoot, "node_modules", "eve"), "junction");
      await Promise.all([
        writeFile(compiledArtifactsBootstrapPath, "export {};\n"),
        writeFile(
          flowPath,
          'import { isScheduleAuth } from "eve/schedules";\n' +
            'export async function check(auth) { "use workflow"; return isScheduleAuth(auth); }\n',
        ),
      ]);
      await new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot,
          compiledArtifactsBootstrapPath,
          outDir: join(appRoot, "output"),
          rootDir: eveRoot,
        },
        [flowPath],
      ).build();
    } finally {
      await rm(appRoot, { force: true, recursive: true });
    }
  });

  it("preserves step error identity in authored workflows across driver layers", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-error-identity-"));
    const appRoot = join(tempRoot, "app");
    const outDir = join(tempRoot, "workflow-build");
    const frameworkPath = join(tempRoot, "framework.ts");
    const appPath = join(appRoot, "errors.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await mkdir(appRoot, { recursive: true });
      await Promise.all([
        writeFile(compiledArtifactsBootstrapPath, "export {};\n"),
        writeFile(
          join(appRoot, "package.json"),
          JSON.stringify({ name: "authored-errors", version: "0.0.0", dependencies: { eve: "*" } }),
        ),
        writeFile(
          frameworkPath,
          [
            'import { FatalError } from "eve/workflow";',
            'export async function framework() { "use workflow"; throw new FatalError("stop"); }',
          ].join("\n"),
        ),
        writeFile(
          appPath,
          [
            'import { FatalError, RetryableError } from "eve/workflow";',
            "export async function classifyError(error: unknown) {",
            '  "use workflow";',
            "  return {",
            "    fatal: error instanceof FatalError,",
            "    retryable: error instanceof RetryableError,",
            "    retryAfter: error instanceof RetryableError ? error.retryAfter.toISOString() : null,",
            "  };",
            "}",
          ].join("\n"),
        ),
      ]);
      const builder = new FixtureWorkflowBundleBuilder(
        {
          authoredWorkflowModules: { directiveModules: [appPath], workflowModules: [appPath] },
          agentName: "test-agent",
          appRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: resolvePackageRoot(),
        },
        [frameworkPath],
      );
      await builder.build();

      const workflowCodeText = await readFile(join(outDir, "workflows.code.txt"), "utf8");
      const context = createContext();
      runInContext(workflowCodeText, context);
      const workflowGlobal = runInContext("globalThis", context);
      const classifyError = workflowGlobal.__private_workflows.get(
        "workflow//./errors//classifyError",
      );
      expect(classifyError).toBeTypeOf("function");

      for (const [kind, error] of [
        ["fatal", new FatalError("stop")],
        [
          "retryable",
          new RetryableError("later", { retryAfter: new Date("2026-01-01T00:00:00Z") }),
        ],
      ] as const) {
        const serialized = await dehydrateStepError(error, "wrun_error_identity", undefined);
        const hydrated = await hydrateStepError(
          serialized,
          "wrun_error_identity",
          undefined,
          workflowGlobal,
        );
        await expect(classifyError(hydrated)).resolves.toEqual({
          fatal: kind === "fatal",
          retryable: kind === "retryable",
          retryAfter: kind === "retryable" ? "2026-01-01T00:00:00.000Z" : null,
        });
      }
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it.each([
    ["sleep tool", "src/hosts/workflow/tools/provided/sleep-workflow.ts", "executeSleepTool"],
    ["session owner", "src/hosts/workflow/session/entry.ts", "nextTurnDelivery"],
    ["workflow tool owner", "src/hosts/workflow/tools/workflow.ts", "workflowToolRunWorkflow"],
    ["subscription owner", "src/hosts/workflow/subscriptions/workflow.ts", "subscriptionWorkflow"],
  ])("keeps the %s schemas out of the workflow driver", async (_name, sourcePath, marker) => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-no-schemas-"));
    const outDir = join(tempRoot, "workflow-build");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");
    const workflowPath = resolvePackageSourceFilePath(sourcePath);

    try {
      await writeFile(compiledArtifactsBootstrapPath, "export {};\n");

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: resolvePackageRoot(),
        },
        [workflowPath],
      );

      await builder.build();

      const decodedWorkflowCode = await readFile(join(outDir, "workflows.code.txt"), "utf8");

      expect(decodedWorkflowCode).toContain(marker);
      expect(decodedWorkflowCode).not.toContain("compiled/zod");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("allows a node builtin used only inside a use step body", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-node-step-ok-"));
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");

    try {
      await Promise.all([
        writeFile(
          compiledArtifactsBootstrapPath,
          [
            "export async function __eveInstallCompiledArtifactsStep() {",
            '  "use step";',
            "  return null;",
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          flowFilePath,
          [
            'import { randomUUID } from "node:crypto";',
            "export async function makeId() {",
            '  "use step";',
            "  return randomUUID();",
            "}",
            "export async function safeFlow() {",
            '  "use workflow";',
            "  return makeId();",
            "}",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          agentName: "test-agent",
          appRoot: tempRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: tempRoot,
        },
        [flowFilePath],
      );

      await builder.build();

      const workflowsSource = await readFile(join(outDir, "workflows.mjs"), "utf8");
      expect(workflowsSource).not.toContain("node:crypto");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("bundles authored workflow tools from the application root", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "eve-workflow-bundle-authored-"));
    const appRoot = join(tempRoot, "app");
    const outDir = join(tempRoot, "workflow-build");
    const flowFilePath = join(tempRoot, "flow.ts");
    const compiledArtifactsBootstrapPath = join(tempRoot, "compiled-artifacts-bootstrap.mjs");
    const toolPath = join(appRoot, "agent", "tools", "deploy.ts");
    const stepsPath = join(appRoot, "agent", "lib", "steps.ts");

    try {
      await mkdir(join(appRoot, "agent", "tools"), { recursive: true });
      await mkdir(join(appRoot, "agent", "lib"), { recursive: true });
      await mkdir(join(appRoot, "node_modules", "vendored"), { recursive: true });
      await Promise.all([
        writeFile(compiledArtifactsBootstrapPath, "export {};\n"),
        writeFile(
          flowFilePath,
          ["export async function flow() {", '  "use workflow";', "  return 1;", "}", ""].join(
            "\n",
          ),
        ),
        writeFile(
          join(appRoot, "package.json"),
          `${JSON.stringify({ dependencies: { eve: "*" }, name: "authored-app", version: "0.0.0" })}\n`,
        ),
        writeFile(
          join(appRoot, "node_modules", "vendored", "index.js"),
          'export async function vendored() {\n  "use step";\n}\n',
        ),
        writeFile(
          stepsPath,
          [
            'import { createHash } from "node:crypto";',
            "",
            "export function describePlan(service: string): string {",
            "  return `deploy ${service}`;",
            "}",
            "",
            "export async function hashPlan(plan: string): Promise<string> {",
            '  "use step";',
            '  return createHash("sha256").update(plan).digest("hex");',
            "}",
            "",
          ].join("\n"),
        ),
        writeFile(
          join(appRoot, "agent", "tools", "imported.ts"),
          'import { defineWorkflowTool } from "eve/tools";\nimport { run } from "../lib/run";\nexport default defineWorkflowTool({ description: "Imported", inputSchema: {}, execute: run });',
        ),
        writeFile(
          join(appRoot, "agent", "lib", "run.ts"),
          'import { hashPlan } from "./steps";\nexport async function run() { "use workflow"; return hashPlan("imported"); }',
        ),
        writeFile(
          toolPath,
          [
            'import { defineWorkflowTool } from "eve/tools";',
            'import { sleep } from "eve/workflow";',
            'import { describePlan, hashPlan } from "../lib/steps";',
            "",
            "export default defineWorkflowTool({",
            '  description: "Deploy a service.",',
            '  inputSchema: { type: "object", properties: { service: { type: "string" } } },',
            "  async execute({ service }: { service: string }) {",
            '    "use workflow";',
            "    const digest = await hashPlan(describePlan(service));",
            '    await sleep("1s");',
            "    return { digest };",
            "  },",
            "});",
            "",
          ].join("\n"),
        ),
      ]);

      const builder = new FixtureWorkflowBundleBuilder(
        {
          authoredWorkflowModules: {
            directiveModules: [toolPath, stepsPath, join(appRoot, "agent", "lib", "run.ts")],
            workflowModules: [toolPath, join(appRoot, "agent", "lib", "run.ts")],
          },
          agentName: "test-agent",
          appRoot,
          compiledArtifactsBootstrapPath,
          outDir,
          rootDir: resolvePackageRoot(),
        },
        [flowFilePath],
      );

      await builder.build();

      const stepsSource = await readFile(join(outDir, "steps.mjs"), "utf8");
      expect(stepsSource).toContain("agent/tools/deploy.ts");
      expect(stepsSource).toContain("agent/lib/steps.ts");
      expect(stepsSource).toContain("agent/lib/run.ts");
      expect(stepsSource).not.toContain("vendored");

      const workflowCode = await readFile(join(outDir, "workflows.code.txt"), "utf8");
      expect(workflowCode).toContain('"workflow//./agent/tools/deploy//execute"');
      expect(workflowCode).toContain('"workflow//./agent/lib/run//run"');
      expect(workflowCode).toContain('"step//./agent/lib/steps//hashPlan"');
      expect(workflowCode).toContain("deploy ${service}");
      expect(workflowCode).not.toContain("defineWorkflowTool");
      expect(workflowCode).not.toContain("node:crypto");
      expect(existsSync(join(appRoot, "node_modules", ".cache", "eve", "workflow-driver"))).toBe(
        false,
      );
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("reuses an installed eve's framework driver per app until its code or options change", async () => {
    const app = await scenarioApp({
      files: {},
      installDependencies: true,
      name: "installed-driver",
    });
    const eveRoot = await realpath(join(app.appRoot, "node_modules", "eve"));
    const cacheDirectory = join(app.appRoot, "node_modules", ".cache", "eve", "workflow-driver");
    const outDir = join(app.appRoot, "workflow-build");
    const build = async (inlineSourcemap: boolean, appRoot = app.appRoot) => {
      await runFile(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          INSTALLED_BUILD_SCRIPT,
          eveRoot,
          appRoot,
          outDir,
          String(inlineSourcemap),
        ],
        { cwd: app.appRoot },
      );
      return {
        code: await readFile(join(outDir, "workflows.code.txt"), "utf8"),
        manifest: JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")),
      };
    };
    const editInstalledEve = async (distPath: string, appended: string) => {
      const path = join(eveRoot, "dist", "src", distPath);
      await writeFile(`${path}.edit`, `${await readFile(path, "utf8")}\n${appended}\n`);
      await rename(`${path}.edit`, path);
    };

    const cold = await build(true);
    expect(cold.code).toContain("sourceMappingURL=data:");
    const [mappedEntry] = await readdir(cacheDirectory);
    const mappedEntryPath = join(cacheDirectory, mappedEntry!);
    const { mtimeMs } = await stat(mappedEntryPath);
    await expect(build(true)).resolves.toEqual(cold);
    expect((await stat(mappedEntryPath)).mtimeMs).toBe(mtimeMs);

    await editInstalledEve("internal/workflow-build/workflow-transformer.js", "// edited in place");
    await build(true);
    expect((await stat(mappedEntryPath)).mtimeMs).not.toBe(mtimeMs);

    await editInstalledEve(
      "hosts/workflow/tools/provided/sleep-workflow.js",
      `globalThis.eveDriverProbe = "patched in place";`,
    );
    const patched = await build(true);
    expect(patched.code).toContain("patched in place");

    const unmapped = await build(false);
    expect(unmapped.code).toContain("patched in place");
    expect(unmapped.code).not.toContain("sourceMappingURL");
    expect(await readdir(cacheDirectory)).toHaveLength(2);

    const secondAppRoot = join(app.appRoot, "agents", "second");
    await mkdir(secondAppRoot, { recursive: true });
    await build(true, secondAppRoot);
    expect(await readdir(cacheDirectory)).toHaveLength(3);

    await truncate(mappedEntryPath, Math.floor((await stat(mappedEntryPath)).size / 2));
    await expect(build(true)).resolves.toEqual(patched);
  }, 240_000);

  it.each([
    { importer: "workflow code", specifier: "missing-workflow-package" },
    { importer: "a dependency", specifier: "dep" },
  ])(
    "rejects unresolved imports from $importer before emitting a VM bundle",
    async ({ specifier }) => {
      const root = await mkdtemp(join(tmpdir(), "eve-workflow-missing-import-"));
      const flow = join(root, "flow.ts");
      const dependencyRoot = join(root, "node_modules", "dep");
      try {
        await mkdir(dependencyRoot, { recursive: true });
        await writeFile(
          join(dependencyRoot, "package.json"),
          `${JSON.stringify({ main: "./index.js", name: "dep", version: "1.0.0" })}\n`,
        );
        await writeFile(
          join(dependencyRoot, "index.js"),
          'export { value } from "missing-workflow-package";\n',
        );
        await writeFile(
          flow,
          `import { value } from "${specifier}"; export async function flow() { "use workflow"; return value; }`,
        );
        const builder = new FixtureWorkflowBundleBuilder(
          {
            agentName: "missing-import",
            appRoot: root,
            rootDir: root,
            outDir: join(root, "out"),
            compiledArtifactsBootstrapPath: join(root, "bootstrap.mjs"),
          },
          [flow],
        );
        await expect(builder.build()).rejects.toThrow("missing-workflow-package");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

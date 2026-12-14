import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  resolveInstalledPackageInfo,
  resolvePackageRoot,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";

import { workflowTransformFilename } from "#internal/workflow-build/workflow-file-identity.js";
import { applyWorkflowTransform } from "./workflow-builders.js";
import {
  findWorkflowDirectiveFunctions,
  transformWorkflowDirectives,
} from "./workflow-transformer.js";
import { withWorkflowStepAuthorization } from "#hosts/workflow/tools/step-execution.js";

describe("workflow transform filenames", () => {
  it.each([
    ["D:/app", "c:/NODE_MODULES/EVE/DIST/SRC/jobs/Run.js", "dist/src/jobs/Run.js"],
    ["C:\\Projects\\App\\", "c:/projects/app/jobs/Run.ts", "jobs/Run.ts"],
    ["C:\\Projects\\App", "D:\\shared\\jobs\\Run.ts", "Run.ts"],
    ["/repo/apps/app", "/repo/packages/jobs/Run.ts", "packages/jobs/Run.ts"],
  ])("keeps host paths out of fallback IDs for %s and %s", (root, file, filename) => {
    expect(workflowTransformFilename(root, file, "C:/node_modules/eve")).toBe(filename);
  });

  it("matches the package root case-insensitively on case-insensitive POSIX paths", () => {
    expect(
      workflowTransformFilename(
        "/repo/apps/app",
        "/repo/Node_Modules/Eve/src/channel/compiled-channel.ts",
        "/repo/node_modules/eve",
      ),
    ).toBe("src/channel/compiled-channel.ts");
  });

  it("normalizes packageRoot separators before computing relative paths", () => {
    expect(
      workflowTransformFilename(
        "C:\\Projects\\App",
        "C:\\node_modules\\eve\\src\\agent.ts",
        "C:\\node_modules\\eve",
      ),
    ).toBe("src/agent.ts");
  });
});

describe("applyWorkflowTransform", () => {
  it.each([
    ['"use step"', true],
    [String.raw`"use\x20step"`, false],
    [String.raw`"use \u0073tep"`, false],
    ['"use \\\nstep"', false],
  ])("preserves parser semantics for directive literals: %s", async (directive, recognized) => {
    const source = `export async function work() { ${directive}; return 1; }`;
    expect(await findWorkflowDirectiveFunctions("fixture.ts", source)).toEqual(
      recognized ? [{ directive: "use step", name: "work" }] : [],
    );
    const transformed = await applyWorkflowTransform("fixture.ts", source, "step");
    expect(transformed.workflowManifest.steps !== undefined).toBe(recognized);
  });

  it("leaves directive-free modules unchanged", async () => {
    const source = "export function work() { return 1; }";
    expect(await findWorkflowDirectiveFunctions("fixture.ts", source)).toEqual([]);
    expect(await applyWorkflowTransform("fixture.ts", source, "step")).toEqual({
      code: source,
      workflowManifest: {},
    });
  });

  it("preserves native arguments and receivers for Workflow built-in steps", async () => {
    const filename = "src/hosts/workflow/runtime/builtins.ts";
    const source = readFileSync(resolvePackageSourceFilePath(filename), "utf8");
    const transformed = await applyWorkflowTransform(filename, source, "step");
    const executable = stripTypeScriptTypes(
      transformed.code.replace(/^import[^;]+;\n/gm, "").replace(/^export /gm, ""),
    );
    const registered = new Map<string, Function>();
    let installs = 0;
    new Function(
      "registerStepFunction",
      "withWorkflowStepAuthorization",
      "installWorkflowHost",
      executable,
    )(
      (id: string, execute: Function) => registered.set(id, execute),
      withWorkflowStepAuthorization,
      () => installs++,
    );
    expect(installs).toBe(1);

    await expect(
      registered.get("__builtin_response_json")!.call(Response.json({ ok: true })),
    ).resolves.toEqual({ ok: true });
    await expect(registered.get("__builtin_response_text")!.call(new Response("ok"))).resolves.toBe(
      "ok",
    );
    const bytes = await registered.get("__builtin_response_array_buffer")!.call(new Response("ok"));
    expect(new TextDecoder().decode(bytes)).toBe("ok");
    expect(Reflect.get(registered.get("__builtin_set_attributes")!, "maxRetries")).toBe(2);

    const workflow = await applyWorkflowTransform(filename, source, "workflow");
    expect(workflow.code).not.toContain("workflowToolStep");
    expect(workflow.code).not.toContain("installWorkflowHost");
    for (const name of registered.keys()) {
      expect(workflow.code).toContain(
        `globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(name)})`,
      );
    }
  });

  it.each([
    ["workflowEntry", "src/hosts/workflow/session/entry.ts", "src/execution/session/entry.ts"],
    [
      "subscriptionWorkflow",
      "src/hosts/workflow/subscriptions/workflow.ts",
      "src/runtime/subscriptions/workflow.ts",
    ],
    [
      "subscriptionKeyWorkflow",
      "src/hosts/workflow/subscriptions/workflow.ts",
      "src/runtime/subscriptions/workflow.ts",
    ],
    [
      "turnWorkflow",
      "src/backcompat/v26/legacy-session/turn-workflow.ts",
      "src/backcompat/v26/legacy-session/turn-workflow.ts",
    ],
  ])(
    "keeps %s stable across package versions and source moves",
    async (name, filename, manifestPath) => {
      const transformed = await applyWorkflowTransform(
        filename,
        [`export async function ${name}(): Promise<void> {`, '  "use workflow";', "}", ""].join(
          "\n",
        ),
        "workflow",
        resolvePackageSourceFilePath(filename),
        resolvePackageRoot(),
      );
      expect(transformed.workflowManifest.workflows?.[manifestPath]?.[name]).toEqual({
        workflowId: `workflow//eve//${name}`,
      });
      expect(transformed.code).toContain(
        `globalThis.__private_workflows.set("workflow//eve//${name}", ${name});`,
      );
    },
  );

  it("keeps the shared subagent tool workflow stable", async () => {
    const filename = "src/hosts/workflow/subagents/workflow.ts";
    const transformed = await applyWorkflowTransform(
      filename,
      [
        "export async function agentToolServeWorkflow(): Promise<void> {",
        '  "use workflow";',
        "}",
        "",
      ].join("\n"),
      "workflow",
      resolvePackageSourceFilePath(filename),
      resolvePackageRoot(),
    );

    expect(
      transformed.workflowManifest.workflows?.["src/runtime/subagents/workflow.ts"]
        ?.agentToolServeWorkflow,
    ).toEqual({
      workflowId: "workflow//eve//agentToolServeWorkflow",
    });
    expect(transformed.code).toContain(
      'globalThis.__private_workflows.set("workflow//eve//agentToolServeWorkflow", agentToolServeWorkflow);',
    );
  });

  it("stamps versioned package workflow metadata without consuming the framework body", async () => {
    const filename = "src/hosts/workflow/tools/provided/sleep-workflow.ts";
    const transformed = await applyWorkflowTransform(
      filename,
      [
        "export async function executeSleepTool(): Promise<string> {",
        '  "use workflow";',
        '  return "done";',
        "}",
        "",
      ].join("\n"),
      "metadata",
      resolvePackageSourceFilePath(filename),
      resolvePackageRoot(),
    );

    expect(transformed.code).toContain('"use workflow";');
    expect(transformed.code).toContain('return "done";');
    const packageInfo = resolveInstalledPackageInfo();
    expect(transformed.code).toContain(
      `executeSleepTool.workflowId = "workflow//${packageInfo.name}@${packageInfo.version}//executeSleepTool";`,
    );
    expect(transformed.code).not.toContain("__private_workflows.set");
  });

  it("keeps compiled framework step proxies and registrations on the legacy source ID", async () => {
    const root = resolvePackageRoot();
    const path = resolve(root, "dist/src/hosts/workflow/tasks/steps.js");
    const source = `
      export async function runTask() { "use step"; }
      export async function taskWorkflow() { "use workflow"; return runTask(); }
    `;
    const filename = workflowTransformFilename(root, path, root);
    const id = "step//./src/execution/tasks/steps//runTask";
    const driver = await applyWorkflowTransform(filename, source, "workflow", path, root);
    const steps = await applyWorkflowTransform(filename, source, "step", path, root);
    const manifestPath = "dist/src/execution/tasks/steps.js";
    expect(driver.workflowManifest.workflows?.[manifestPath]?.taskWorkflow).toEqual({
      workflowId: "workflow//./dist/src/execution/tasks/steps//taskWorkflow",
    });
    expect(driver.workflowManifest.steps?.[manifestPath]?.runTask).toEqual({ stepId: id });
    expect(driver.code).toContain(`globalThis[Symbol.for("WORKFLOW_USE_STEP")]("${id}")`);
    expect(steps.code).toContain(`registerStepFunction("${id}", runTask)`);
  });

  it("registers step functions in step mode", async () => {
    const transformed = await applyWorkflowTransform(
      "steps/ping.ts",
      [
        "export async function ping(input: { value: string }): Promise<string> {",
        '  "use step";',
        "  return input.value;",
        "}",
        "",
      ].join("\n"),
      "step",
    );

    expect(transformed.workflowManifest).toEqual({
      steps: {
        "steps/ping.ts": {
          ping: {
            stepId: "step//./steps/ping//ping",
          },
        },
      },
    });
    expect(transformed.code).toContain(
      'import { registerStepFunction } from "workflow/internal/private";',
    );
    expect(transformed.code).toContain('registerStepFunction("step//./steps/ping//ping", ping);');
    expect(transformed.code).not.toContain("eve-authorization");
    expect(transformed.code).not.toContain('"use step"');
  });

  it("registers authorization twins only for package test fixtures", async () => {
    const source = [
      "export async function ping(input: { value: string }): Promise<string> {",
      '  "use step";',
      "  return input.value;",
      "}",
      "",
    ].join("\n");
    const fixturePath = resolvePackageSourceFilePath("src/testing/ping.ts");
    const transformed = await applyWorkflowTransform(
      "src/testing/ping.ts",
      source,
      "step",
      fixturePath,
    );
    expect(transformed.workflowManifest.steps?.["src/testing/ping.ts"]).toEqual({
      ping: { stepId: "step//./src/testing/ping//ping" },
      "ping:eve-authorization": {
        stepId: "step//./src/testing/ping//ping:eve-authorization",
      },
    });
    expect(transformed.code).toContain(
      'import { withWorkflowStepAuthorization, withWorkflowStepScope } from "#hosts/workflow/tools/step-execution.js";',
    );
    expect(transformed.code).toContain(
      'registerStepFunction("step//./src/testing/ping//ping", withWorkflowStepScope(ping));',
    );
    expect(transformed.code).toContain(
      'registerStepFunction("step//./src/testing/ping//ping:eve-authorization", withWorkflowStepAuthorization(ping));',
    );

    const workflow = await applyWorkflowTransform(
      "src/testing/ping.ts",
      source,
      "workflow",
      fixturePath,
    );
    expect(workflow.code).toContain(
      'import { workflowToolStep } from "#hosts/workflow/tools/step.js";',
    );
    expect(workflow.code).toContain(
      'export var ping = workflowToolStep(globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./src/testing/ping//ping"), globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./src/testing/ping//ping:eve-authorization"));',
    );

    const externalTestingPath = resolve(
      fixturePath,
      "../../../../other-package/src/testing/ping.ts",
    );
    const externalWorkflow = await applyWorkflowTransform(
      "src/testing/ping.ts",
      source,
      "workflow",
      externalTestingPath,
    );
    expect(externalWorkflow.code).not.toContain("workflowToolStep");
    expect(externalWorkflow.code).not.toContain("eve-authorization");
  });

  it("replaces step functions with workflow proxies in workflow mode", async () => {
    const transformed = await applyWorkflowTransform(
      "src/execution/task.ts",
      [
        'import { randomUUID } from "node:crypto";',
        'export const TASK_KIND = "task";',
        "export const RETRY_OFFSET = -1;",
        "",
        "export async function localStep(value: string): Promise<{ value: string }> {",
        '  "use step";',
        "  return { value: `${value}:${randomUUID()}` };",
        "}",
        "",
      ].join("\n"),
      "workflow",
      undefined,
      undefined,
    );

    expect(transformed.code).toContain(
      'export var localStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./src/execution/task//localStep");',
    );
    expect(transformed.code).not.toContain("workflowToolStep");
    expect(transformed.code).toContain('export const TASK_KIND = "task";');
    expect(transformed.code).toContain("export const RETRY_OFFSET = -1;");
    expect(transformed.code).not.toContain("node:crypto");
    expect(transformed.code).not.toContain("randomUUID");
  });

  it("registers workflow functions in workflow mode", async () => {
    const transformed = await applyWorkflowTransform(
      "src/execution/workflow-entry.ts",
      [
        "export async function workflowEntry(input: { id: string }): Promise<string> {",
        '  "use workflow";',
        "  return input.id;",
        "}",
        "",
      ].join("\n"),
      "workflow",
      undefined,
      undefined,
    );

    expect(transformed.workflowManifest).toEqual({
      workflows: {
        "src/execution/workflow-entry.ts": {
          workflowEntry: {
            workflowId: "workflow//eve//workflowEntry",
          },
        },
      },
    });
    expect(transformed.code).toContain(
      'workflowEntry.workflowId = "workflow//eve//workflowEntry";',
    );
    expect(transformed.code).toContain(
      'globalThis.__private_workflows.set("workflow//eve//workflowEntry", workflowEntry);',
    );
  });

  it("does not attach a later step directive to an earlier async function", async () => {
    const transformed = await applyWorkflowTransform(
      "src/hosts/workflow/session/entry.ts",
      [
        "export async function workflowEntry(input: { value: string }): Promise<string> {",
        '  "use workflow";',
        "  return await runWorkflowLoop(input);",
        "}",
        "",
        "async function runWorkflowLoop(input: { value: string }): Promise<string> {",
        "  return input.value;",
        "}",
        "",
        "async function notifyDelegatedParentStep(input: { value: string }): Promise<{ value: string }> {",
        '  "use step";',
        "  return input;",
        "}",
        "",
      ].join("\n"),
      "workflow",
      undefined,
      undefined,
    );

    expect(transformed.workflowManifest).toEqual({
      steps: {
        "src/execution/session/entry.ts": {
          notifyDelegatedParentStep: {
            stepId: "step//./src/execution/session/entry//notifyDelegatedParentStep",
          },
        },
      },
      workflows: {
        "src/execution/session/entry.ts": {
          workflowEntry: {
            workflowId: "workflow//eve//workflowEntry",
          },
        },
      },
    });
    expect(transformed.code).toContain("async function runWorkflowLoop");
    expect(transformed.code).toContain(
      'var notifyDelegatedParentStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./src/execution/session/entry//notifyDelegatedParentStep");',
    );
    expect(transformed.code).not.toContain("step//./src/execution/session/entry//runWorkflowLoop");
  });

  it("strips the @<version> stamp for stable workflow names but not for steps", async () => {
    const transformed = await transformWorkflowDirectives({
      filename: "src/execution/workflow-entry.ts",
      mode: "workflow",
      moduleSpecifier: "eve@1.2.3",
      source: [
        "export async function workflowEntry(input: { id: string }): Promise<string> {",
        '  "use workflow";',
        "  return input.id;",
        "}",
        "",
        "export async function notifyDriverStep(input: { id: string }): Promise<void> {",
        '  "use step";',
        "  return;",
        "}",
        "",
      ].join("\n"),
      stableModuleSpecifier: "eve",
      stableWorkflowNames: new Set(["workflowEntry"]),
    });

    expect(transformed.workflowManifest).toEqual({
      steps: {
        "src/execution/workflow-entry.ts": {
          notifyDriverStep: {
            stepId: "step//eve@1.2.3//notifyDriverStep",
          },
        },
      },
      workflows: {
        "src/execution/workflow-entry.ts": {
          workflowEntry: {
            workflowId: "workflow//eve//workflowEntry",
          },
        },
      },
    });
    expect(transformed.code).toContain(
      'workflowEntry.workflowId = "workflow//eve//workflowEntry";',
    );
    expect(transformed.code).toContain(
      'globalThis.__private_workflows.set("workflow//eve//workflowEntry", workflowEntry);',
    );
  });
});

describe("applyWorkflowTransform for authored application modules", () => {
  const appRoot = "/app";
  const toolPath = "/app/agent/tools/deploy.ts";
  const toolSource = [
    'import { readFile } from "node:fs/promises";',
    'import { defineWorkflowTool, type WorkflowToolContext } from "eve/tools";',
    'import { sleep } from "eve/workflow";',
    'import { z } from "zod";',
    "",
    'const APPROVE = [{ id: "approve", label: "Deploy" }];',
    "",
    "export default defineWorkflowTool({",
    '  description: "Deploy",',
    "  inputSchema: z.object({ service: z.string() }),",
    "  async execute({ service }: { service: string }, ctx: WorkflowToolContext) {",
    '    "use workflow";',
    "    const plan = await planDeploy(service);",
    "    const answer = await ctx.ask({ prompt: plan, options: APPROVE });",
    '    await sleep("1s");',
    '    return { deployed: answer.optionId === "approve" };',
    "  },",
    "});",
    "",
    "async function planDeploy(service: string): Promise<string> {",
    '  "use step";',
    '  return await readFile(`/plans/${service}`, "utf8");',
    "}",
    "",
  ].join("\n");

  it("mints application-relative ids and keeps the module body in workflow mode", async () => {
    const transformed = await applyWorkflowTransform(
      "agent/tools/deploy.ts",
      toolSource,
      "workflow",
      toolPath,
      appRoot,
    );

    expect(transformed.workflowManifest).toEqual({
      steps: {
        "agent/tools/deploy.ts": {
          planDeploy: { stepId: "step//./agent/tools/deploy//planDeploy" },
          "planDeploy:eve-authorization": {
            stepId: "step//./agent/tools/deploy//planDeploy:eve-authorization",
          },
        },
      },
      workflows: {
        "agent/tools/deploy.ts": {
          execute: { workflowId: "workflow//./agent/tools/deploy//execute" },
        },
      },
    });
    expect(transformed.code).toContain(
      'import { workflowToolStep } from "#hosts/workflow/tools/step.js";',
    );
    expect(transformed.code).toContain(
      'var planDeploy = workflowToolStep(globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./agent/tools/deploy//planDeploy"), globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./agent/tools/deploy//planDeploy:eve-authorization"));',
    );
    expect(transformed.code).toContain(
      'globalThis.__private_workflows.set("workflow//./agent/tools/deploy//execute", execute);',
    );
    expect(transformed.code).toContain("async function execute({ service }");
    expect(transformed.code).toContain("const APPROVE = ");
    expect(transformed.code).toContain('import { sleep } from "eve/workflow";');
    expect(transformed.code).not.toContain("export default");
    expect(transformed.code).not.toContain("defineWorkflowTool");
    expect(transformed.code).not.toContain("zod");
    expect(transformed.code).not.toContain("node:fs/promises");
    expect(transformed.code).not.toContain('"use workflow"');
  });

  it("removes a namespace-imported workflow definition from the driver", async () => {
    const source = toolSource
      .replace("import { defineWorkflowTool, type WorkflowToolContext }", "import * as tools")
      .replace("defineWorkflowTool({", "tools.defineWorkflowTool({");
    const transformed = await applyWorkflowTransform(
      "agent/tools/deploy.ts",
      source,
      "workflow",
      toolPath,
      appRoot,
    );
    expect(transformed.code).not.toContain("export default");
    expect(transformed.code).not.toContain("eve/tools");
    expect(transformed.workflowManifest.workflows?.["agent/tools/deploy.ts"]?.execute).toEqual({
      workflowId: "workflow//./agent/tools/deploy//execute",
    });
  });

  it("registers steps and stubs the workflow body in step mode", async () => {
    const transformed = await applyWorkflowTransform(
      "agent/tools/deploy.ts",
      toolSource,
      "step",
      toolPath,
      appRoot,
    );

    expect(transformed.code).toContain(
      'import { withWorkflowStepAuthorization, withWorkflowStepScope } from "eve/internal/workflow-step-execution";',
    );
    expect(transformed.code).toContain(
      'registerStepFunction("step//./agent/tools/deploy//planDeploy", withWorkflowStepScope(planDeploy));',
    );
    expect(transformed.code).toContain(
      'registerStepFunction("step//./agent/tools/deploy//planDeploy:eve-authorization", withWorkflowStepAuthorization(planDeploy));',
    );
    expect(transformed.code).toContain(
      'execute.workflowId = "workflow//./agent/tools/deploy//execute";',
    );
    expect(transformed.code).toContain(
      "You attempted to execute workflow execute function directly",
    );
    expect(transformed.code).toContain("export default defineWorkflowTool({");
    expect(transformed.code).toContain("  execute,\n");
    expect(transformed.code).toContain('import { z } from "zod";');
  });

  it("stamps ids without registering in client mode", async () => {
    const transformed = await applyWorkflowTransform(
      "agent/tools/deploy.ts",
      toolSource,
      "client",
      toolPath,
      appRoot,
    );

    expect(transformed.code).toContain(
      'planDeploy.stepId = "step//./agent/tools/deploy//planDeploy";',
    );
    expect(transformed.code).not.toContain("registerStepFunction");
    expect(transformed.code).toContain(
      'execute.workflowId = "workflow//./agent/tools/deploy//execute";',
    );
  });

  it("leaves authored modules without directives untouched", async () => {
    const source = 'export const helper = () => "use step";\n';
    const transformed = await applyWorkflowTransform(
      "agent/lib/helper.ts",
      source,
      "workflow",
      "/app/agent/lib/helper.ts",
      appRoot,
    );

    expect(transformed).toEqual({ code: source, workflowManifest: {} });
  });

  it("keeps non-step exports of an authored step module in workflow mode", async () => {
    const transformed = await applyWorkflowTransform(
      "agent/lib/steps.ts",
      [
        'import { createHash } from "node:crypto";',
        "",
        "export function formatPlan(plan: string): string {",
        "  return `plan: ${plan}`;",
        "}",
        "",
        "export async function hashPlan(plan: string): Promise<string> {",
        '  "use step";',
        '  return createHash("sha256").update(plan).digest("hex");',
        "}",
        "",
      ].join("\n"),
      "workflow",
      "/app/agent/lib/steps.ts",
      appRoot,
    );

    expect(transformed.code).toContain("export function formatPlan(plan: string): string {");
    expect(transformed.code).toContain(
      'export var hashPlan = workflowToolStep(globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./agent/lib/steps//hashPlan"), globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./agent/lib/steps//hashPlan:eve-authorization"));',
    );
    expect(transformed.code).not.toContain("node:crypto");
  });

  it("treats eve package sources as framework modules even under the project root", async () => {
    const eveRoot = resolvePackageRoot();
    const filename = "src/execution/workflow-entry.ts";
    const transformed = await applyWorkflowTransform(
      filename,
      ["export async function workflowEntry(): Promise<void> {", '  "use workflow";', "}", ""].join(
        "\n",
      ),
      "workflow",
      resolvePackageSourceFilePath(filename),
      eveRoot,
    );

    expect(transformed.workflowManifest.workflows?.[filename]?.workflowEntry?.workflowId).toBe(
      "workflow//eve//workflowEntry",
    );
  });

  it("keeps the session command inbox factory visible in workflow driver builds", async () => {
    const eveRoot = resolvePackageRoot();
    const filename = "src/execution/session-inbox/inbox.ts";
    const source = readFileSync(resolvePackageSourceFilePath(filename), "utf8");
    const transformed = await applyWorkflowTransform(
      filename,
      source,
      "workflow",
      resolvePackageSourceFilePath(filename),
      eveRoot,
    );

    expect(transformed.code).toContain("export function createSessionInbox");
    expect(transformed.code).not.toContain("subagent");
    expect(transformed.code).not.toContain("WORKFLOW_USE_STEP");
  });

  it("strips Rolldown-lowered definers, self-named tools, and step-only defineState while keeping pattern/TS value imports and type exports", async () => {
    const source = [
      'import { defineState } from "eve/context";',
      'import { defineDynamic, defineWorkflowTool } from "eve/tools";',
      'import { DEFAULT_TIMEOUT, TIMEOUT_KEY, cfg, helper } from "./defaults";',
      "type Prompt = { text: string };",
      'const counter = defineState("counter", () => 0);',
      "async function stepUsingState() {",
      '  "use step";',
      "  return counter.get();",
      "}",
      "async function task$task(input: Prompt & Record<string, unknown>) {",
      '  "use workflow";',
      "  const { [TIMEOUT_KEY]: timeout = DEFAULT_TIMEOUT } = input;",
      "  const fn = helper as () => string;",
      "  return { task: input.text, timeout, out: fn(), val: cfg!.value, count: await stepUsingState() };",
      "}",
      'const task = defineWorkflowTool({ description: "Run", inputSchema: {}, task: task$task, toModelOutput: () => counter.get() });',
      "var entry_default = defineDynamic(() => ({ task }));",
      "export { type Prompt, task, entry_default as default };",
      "",
    ].join("\n");

    const transformed = await applyWorkflowTransform(
      "tools/run.ts",
      source,
      "workflow",
      "/app/agent/tools/run.ts",
      appRoot,
    );

    expect(transformed.code).not.toContain("defineWorkflowTool");
    expect(transformed.code).not.toContain("defineDynamic");
    expect(transformed.code).not.toContain("defineState");
    expect(transformed.code).not.toContain("eve/tools");
    expect(transformed.code).not.toContain("eve/context");
    expect(transformed.code).toContain(
      'import { DEFAULT_TIMEOUT, TIMEOUT_KEY, cfg, helper } from "./defaults";',
    );
    expect(transformed.code).toContain("export { type Prompt };");
    expect(transformed.code).toContain("async function task$task(");
  });
});

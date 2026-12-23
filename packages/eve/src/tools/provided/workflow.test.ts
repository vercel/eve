import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runJsProgram: vi.fn() }));
vi.mock("#hosts/workflow/dynamic-workflow/workflow.js", async (importOriginal) => ({
  ...(await importOriginal()),
  runJsProgram: mocks.runJsProgram,
}));

import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import {
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { always } from "#public/tools/approval/index.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { workflow } from "#tools/provided/workflow.js";
import { readWorkflowProgramOptions } from "#tools/workflow-program-input.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import { serializeInputSchema } from "#tools/schema.js";

describe("workflow", () => {
  beforeEach(() => vi.resetAllMocks());

  it("defines a branded task tool by default with capability guidance", () => {
    const definition = workflow({ maxSubagents: 7 });

    expect(isWorkflowToolDefinition(definition)).toBe(true);
    expect(definition.description).toContain("ctx.agents");
    expect(definition.description).toContain(
      "ctx.agent(name, { message: string, outputSchema?: object, files?: [{ url: https://..., mediaType, filename? }] })",
    );
    expect(definition.description).toContain("ctx.ask(");
    expect(definition.description).toContain("ctx.sleep(seconds)");
    expect(definition.description).toContain("ctx.progress(update)");
    expect(definition.description).toContain("console.log");
    expect(definition.description).toContain("background as a task");
    expect(definition.description).toContain("at most 7 agents");
    expect(definition.task).toBe(runWorkflowProgramTask);
    expect(definition.toModelOutput).toBeTypeOf("function");

    const inputSchema = serializeInputSchema(definition.inputSchema);
    expect(inputSchema).toMatchObject({
      additionalProperties: false,
      properties: {
        js: {
          description: expect.stringContaining(
            "Supply only the body, without a surrounding function declaration or arrow function",
          ),
          type: "string",
        },
      },
      required: ["js"],
      type: "object",
    });
    expect(readWorkflowProgramOptions(definition)).toEqual({ maxSubagents: 7 });
  });

  it("supports foreground execute mode and preserves only the trusted call budget in compiled definitions", () => {
    const executeDefinition = workflow({ maxSubagents: 4, mode: "execute" });
    expect(executeDefinition.execute).toBe(runWorkflowProgramExecute);
    expect(executeDefinition.description).toContain("Runs in the foreground");
    expect(readWorkflowProgramOptions(executeDefinition)).toEqual({ maxSubagents: 4 });

    const entries = [
      { definition: workflow({ maxSubagents: 4 }), fn: runWorkflowProgramTask, id: "task" },
      { definition: executeDefinition, fn: runWorkflowProgramExecute, id: "execute" },
    ];
    for (const entry of entries) {
      const previousWorkflowId = Reflect.get(entry.fn, "workflowId");
      Reflect.set(entry.fn, "workflowId", `workflow//test//${entry.id}`);
      try {
        const core = createCoreAgent(
          toServerCoreAgentInput(
            { model: "openai/gpt-5.4", tools: { workflow: entry.definition } },
            "wf-test",
            undefined,
            undefined,
            { workflowRuns: true },
          ),
        );
        const lowered = core.harness.layers
          .find((l) => l.staticTools?.has("workflow"))
          ?.staticTools?.get("workflow")?.definition;
        expect(lowered).toMatchObject({
          behavior: { handling: { target: { entryPoint: entry.id } } },
          workflowProgram: { maxSubagents: 4 },
        });
      } finally {
        if (previousWorkflowId === undefined) {
          Reflect.deleteProperty(entry.fn, "workflowId");
        } else {
          Reflect.set(entry.fn, "workflowId", previousWorkflowId);
        }
      }
    }
  });

  it("defaults and validates options", () => {
    expect(readWorkflowProgramOptions(workflow())).toEqual({ maxSubagents: 100 });
    expect(() => workflow({ maxSubagents: 0 })).toThrow("between 1 and 128");
    expect(() => workflow({ maxSubagents: 129 })).toThrow("between 1 and 128");
    expect(() => workflow({ mode: "serve" as never })).toThrow('mode must be "task" or "execute"');
    expect(() => workflow({ tools: true } as never)).toThrow(
      'workflow({ tools: true }) requires mode: "execute".',
    );
    expect(() => workflow({ mode: "task", tools: true } as never)).toThrow(
      'workflow({ tools: true }) requires mode: "execute".',
    );
    expect(() => workflow({ mode: "execute", tools: "yes" as never })).toThrow(
      "workflow tools must be a boolean.",
    );
  });

  it("accepts exclusions only for tool-calling programs and requires exact names", () => {
    expect(() =>
      // @ts-expect-error: agent-only programs cannot exclude tools.
      workflow({ mode: "execute", exclude: ["reviewer"] }),
    ).toThrow("tools: true");
    for (const exclude of ["reviewer", [42], [""], [" reviewer"], ["desk__*"]]) {
      expect(() => workflow({ mode: "execute", tools: true, exclude: exclude as never })).toThrow(
        "exclude",
      );
    }
  });

  it("supports opt-in tool calling with mode: execute and tools: true", () => {
    const exclude = ["reviewer", "desk__record", "reviewer"];
    const definition = workflow({ maxSubagents: 6, mode: "execute", tools: true, exclude });
    exclude.length = 0;

    expect(isWorkflowToolDefinition(definition)).toBe(true);
    expect(typeof definition.execute).toBe("function");
    const reg = registrationOf(definition);
    expect(reg?.kind === "durable" && reg.batch).toBe(true);
    expect(definition.description).toContain("tools.<name>(input)");
    expect(definition.description).toContain("search({ query })");
    expect(definition.description).toContain("ctx.agent(name, { message, outputSchema? })");
    expect(definition.description).toContain("at most 6 agents");
    expect(
      readWorkflowProgramOptions(workflow({ mode: "execute", tools: true, exclude: [] })),
    ).toEqual({ maxSubagents: 100, tools: true });

    const core = createCoreAgent(
      toServerCoreAgentInput(
        { model: "openai/gpt-5.4", tools: { workflow: definition } },
        "wf-test",
        undefined,
        undefined,
        { workflowRuns: true },
      ),
    );
    const lowered = core.harness.layers
      .find((l) => l.staticTools?.has("workflow"))
      ?.staticTools?.get("workflow")?.definition;
    expect(lowered).toBeDefined();
    expect(readWorkflowProgramOptions(definition)).toEqual({
      exclude: ["reviewer", "desk__record"],
      maxSubagents: 6,
      tools: true,
    });

    expect(
      defaultContinuationDrivers().some(
        (driver) => driver.kind === "builtin-durable" && driver.resumeBatch !== undefined,
      ),
    ).toBe(true);
  });

  it("caps model-facing outputs over 10,000 estimated tokens while leaving smaller outputs untouched", async () => {
    const definition = workflow();
    const project = definition.toModelOutput!;

    expect(await project({ ok: true })).toEqual({ type: "json", value: { ok: true } });
    expect(await project("short")).toEqual({ type: "text", value: "short" });

    const large = `HEAD_${"a".repeat(60_000)}_TAIL`;
    const projected = await project(large);
    expect(projected.type).toBe("text");
    if (projected.type === "text") {
      expect(projected.value.startsWith("HEAD_")).toBe(true);
      expect(projected.value.endsWith("_TAIL")).toBe(true);
      expect(projected.value).toContain("over 10000 tokens");
      expect(projected.value.length).toBeLessThan(large.length);
    }

    const multibyte = `START_${"漢".repeat(20_000)}_END`;
    const projectedUtf8 = await project(multibyte);
    expect(projectedUtf8.type).toBe("text");
    if (projectedUtf8.type === "text") {
      expect(projectedUtf8.value.startsWith("START_")).toBe(true);
      expect(projectedUtf8.value.endsWith("_END")).toBe(true);
      expect(projectedUtf8.value).toContain("characters left out");
    }

    const fileShaped = {
      data: `https://example.com/${"a".repeat(60_000)}`,
      mediaType: "image/png",
      type: "file",
    };
    const projectedFile = await project(fileShaped);
    expect(projectedFile.type).toBe("text");
    if (projectedFile.type === "text") {
      expect(projectedFile.value).toContain("over 10000 tokens");
      expect(projectedFile.value.length).toBeLessThan(60_000);
    }
  });

  it("routes pinned task and execute entry points to runJsProgram", async () => {
    mocks.runJsProgram.mockResolvedValue({ ok: true });
    const ctx = { callId: "call" } as never;

    await expect(runWorkflowProgramTask({ js: "return 1", maxSubagents: 3 }, ctx)).resolves.toEqual(
      { ok: true },
    );
    await expect(
      runWorkflowProgramExecute({ js: "return 2", maxSubagents: 5 }, ctx),
    ).resolves.toEqual({ ok: true });
    expect(mocks.runJsProgram).toHaveBeenNthCalledWith(1, "return 1", ctx, { maxSubagents: 3 });
    expect(mocks.runJsProgram).toHaveBeenNthCalledWith(2, "return 2", ctx, { maxSubagents: 5 });
  });

  it("uses custom toModelOutput when configured and preserves program options across object spread", async () => {
    const custom = () => ({ type: "text" as const, value: "custom-output" });
    const taskTool = workflow({ maxSubagents: 7, toModelOutput: custom });
    const execTool = workflow({ maxSubagents: 8, mode: "execute", toModelOutput: custom });
    const codeTool = workflow({
      maxSubagents: 9,
      mode: "execute",
      toModelOutput: custom,
      tools: true,
    });

    expect(await taskTool.toModelOutput!({ ok: true })).toEqual({
      type: "text",
      value: "custom-output",
    });
    expect(await execTool.toModelOutput!({ ok: true })).toEqual({
      type: "text",
      value: "custom-output",
    });
    expect(await codeTool.toModelOutput!({ ok: true })).toEqual({
      type: "text",
      value: "custom-output",
    });

    const spreadTask = { ...taskTool, description: "Overridden description" };
    expect(readWorkflowProgramOptions(spreadTask)).toEqual({ maxSubagents: 7 });
    const spreadExec = { ...execTool, description: "Overridden execute" };
    expect(readWorkflowProgramOptions(spreadExec)).toEqual({ maxSubagents: 8 });
  });

  it("preserves and enforces approval on lowered workflow({ mode: 'execute', tools: true }) tools", async () => {
    const policy = always();
    const gated = Object.assign(workflow({ maxSubagents: 4, mode: "execute", tools: true }), {
      approval: policy,
      availableInSubagents: false,
    });
    const scripted = createScriptedModel([
      { toolCall: { id: "wf-1", input: { js: "return 1;" }, name: "workflow" } },
      "Finished.",
    ]);
    const coreInput = toServerCoreAgentInput(
      { model: scripted.model, tools: { workflow: gated } },
      "gated-wf",
      undefined,
      undefined,
      { workflowRuns: true },
    );
    const core = createCoreAgent(coreInput);
    const lowered = core.harness.layers
      .find((l) => l.staticTools?.has("workflow"))
      ?.staticTools?.get("workflow")?.definition;
    expect(lowered?.approval).toBe(policy);
    expect(lowered?.availableInSubagents).toBe(false);
    expect(lowered?.rootOnly).toBe(true);

    const session = createCoreSession({ agent: coreInput, storage: memory() });
    const result = await session.send("Run the workflow.");
    expect(result.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request.kind).toBe("approval");
    await session.close();
  });
});

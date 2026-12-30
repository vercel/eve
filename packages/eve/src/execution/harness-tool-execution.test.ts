import { describe, expect, it } from "vitest";

import type { ContextContainer } from "#context/container.js";
import type { SessionParent, SessionTurn } from "#context/keys.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";
import type { ResolvedToolDefinition } from "#compiler/types.js";
import { runWithActiveSessionContext } from "#testing/active-session-context.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import { mockTool } from "#testing/mocks/mock-tool.js";

const WEATHER_INPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    city: {
      type: "string",
    },
  },
  required: ["city"],
  type: "object",
};

interface SessionRunInit {
  readonly parent?: SessionParent;
  readonly sandbox?: MockSandbox;
  readonly sessionId?: string;
  readonly turn?: SessionTurn;
}

const runSession = <T>(
  init: SessionRunInit | undefined,
  fn: (ctx: ContextContainer) => Promise<T> | T,
): Promise<T> =>
  runWithActiveSessionContext(
    {
      ...(init?.parent !== undefined && { parent: init.parent }),
      ...(init?.sandbox !== undefined && { sandbox: init.sandbox.access }),
      sessionId: init?.sessionId ?? "session_test",
      turn: init?.turn ?? { id: "turn_test_001", sequence: 1 },
    },
    fn,
  );

async function executeTool(tool: ResolvedToolDefinition, input: unknown): Promise<unknown> {
  if (tool.execute === undefined) throw new Error(`Tool "${tool.name}" is not executable.`);
  const execute = createToolExecuteWithAuth({
    execute: tool.execute as (toolInput: unknown, ctx: unknown) => unknown,
    scope: tool.name,
  });
  return await execute(input, { messages: [], toolCallId: "call_test" });
}

describe("authored tool execution", () => {
  it("executes authored tools through the harness-owned pipeline", async () => {
    const weatherTool = mockTool({
      name: "get_weather",
      description: "Get the weather.",
      inputSchema: WEATHER_INPUT_SCHEMA,
      execute(input) {
        return {
          city: (input as { city: string }).city,
          temperatureF: 72,
        };
      },
    });

    const result = await runSession(undefined, async () => {
      return await executeTool(weatherTool, { city: "Brooklyn" });
    });

    expect(result).toEqual({
      city: "Brooklyn",
      temperatureF: 72,
    });
  });

  it("propagates authored execution failures as exceptions", async () => {
    const weatherTool = mockTool({
      name: "get_weather",
      description: "Get the weather.",
      inputSchema: WEATHER_INPUT_SCHEMA,
      execute() {
        throw new Error("weather upstream unavailable");
      },
    });

    await expect(
      runSession(undefined, async () => {
        return await executeTool(weatherTool, { city: "Brooklyn" });
      }),
    ).rejects.toThrow("weather upstream unavailable");
  });

  it("exposes session metadata to authored tool execution across async work", async () => {
    const sessionProbe = mockTool({
      name: "session_probe",
      async execute(_input, ctx) {
        await Promise.resolve();
        return ctx.session;
      },
    });

    const result = await runSession(
      {
        sessionId: "session_async_session",
        turn: { id: "turn_async_session_001", sequence: 1 },
      },
      async () => executeTool(sessionProbe, {}),
    );

    expect(result).toEqual({
      auth: {
        current: null,
        initiator: null,
      },
      id: "session_async_session",
      turn: {
        id: "turn_async_session_001",
        sequence: 1,
      },
    });
  });

  it("exposes parent session lineage to authored child tool execution", async () => {
    const sessionProbe = mockTool({
      name: "session_probe",
      execute(_input, ctx) {
        return ctx.session;
      },
    });

    const result = await runSession(
      {
        parent: {
          callId: "call_parent_001",
          rootSessionId: "session_parent",
          sessionId: "session_parent",
          turn: { id: "turn_parent_001", sequence: 4 },
        },
        sessionId: "session_child",
        turn: { id: "turn_child_001", sequence: 1 },
      },
      async () => executeTool(sessionProbe, {}),
    );

    expect(result).toEqual({
      auth: {
        current: null,
        initiator: null,
      },
      parent: {
        callId: "call_parent_001",
        rootSessionId: "session_parent",
        sessionId: "session_parent",
        turn: { id: "turn_parent_001", sequence: 4 },
      },
      id: "session_child",
      turn: { id: "turn_child_001", sequence: 1 },
    });
  });

  it("allows authored tools to lazily resolve the sandbox through ctx.getSandbox()", async () => {
    const sandbox = mockSandbox({ id: "sbx_tool" });
    const sandboxTool = mockTool({
      name: "sandbox_probe",
      async execute(_input, ctx) {
        const live = await ctx.getSandbox();
        await live.writeTextFile({ content: "sandbox-note", path: "note.txt" });
        const content = await live.readTextFile({ path: "note.txt" });
        return { content };
      },
    });

    const result = (await runSession({ sandbox }, async () => executeTool(sandboxTool, {}))) as {
      content: string;
    };

    expect(result.content).toBe("sandbox-note");
    expect(sandbox.files.get("/workspace/note.txt")).toBe("sandbox-note");
  });

  it("lets authored tools resolve backend-native sandbox paths through ctx.getSandbox()", async () => {
    const sandbox = mockSandbox({
      id: "sbx_resolve",
      run: async ({ command }) => {
        if (command.includes("/workspace/reports/output.txt")) {
          return { exitCode: 0, stderr: "", stdout: "resolved-path\n" };
        }

        return { exitCode: 1, stderr: `unexpected command: ${command}`, stdout: "" };
      },
    });
    const resolveTool = mockTool({
      name: "sandbox_resolve",
      async execute(_input, ctx) {
        const live = await ctx.getSandbox();
        const reportPath = live.resolvePath("/workspace/reports/output.txt");
        await live.writeTextFile({
          content: "resolved-path",
          path: "/workspace/reports/output.txt",
        });
        const result = await live.run({ command: `cat ${JSON.stringify(reportPath)}` });
        return { reportPath, stdout: result.stdout.trim() };
      },
    });

    const result = await runSession({ sandbox }, async () => executeTool(resolveTool, {}));

    expect(result).toEqual({
      reportPath: "/workspace/reports/output.txt",
      stdout: "resolved-path",
    });
  });
});

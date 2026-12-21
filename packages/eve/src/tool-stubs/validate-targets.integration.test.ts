// @linux-only: tool-stub target names; compiled from memory
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { z } from "#compiled/zod/index.js";
import { defineDynamicSchedules } from "#public/schedules/index.js";
import { inMemoryScheduleProvider } from "#public/schedules/testing.js";
import { defineExtension } from "#definitions/authoring/extension.js";
import { attachExtensionSourceRoot } from "#shared/extension-source.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { createAgent } from "#embed/create-agent.js";
import { createCompiledTestRuntime as createLocalRuntime } from "#testing/session-host/compiled-session.js";
import { mockModel } from "#evals/mock-model.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { agent } from "#tools/framework/agent-entry.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { defineTool, disableTool } from "#public/tools/index.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import { validateToolStubTargets } from "#tool-stubs/validate-targets.js";
import type { ToolStub } from "#tool-stubs/types.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";

async function stubTargetChecker() {
  const agent = await resolveSessionAgentFromSource({
    compiledArtifactsSource: { kind: "bundled" },
  });
  return (tool: string) =>
    validateToolStubTargets([{ id: "rule", tool, outcome: { response: [] } }], agent.config!);
}

it("accepts provider tool stubs without evaluating a memory-only agent", async () => {
  const tools = vi.fn(async () => ({}));
  const runtime = await createTestRuntime({
    memory: {
      team: defineMemory({
        provider: defineMemoryProvider({
          recall: { "turn.started": () => ({ messages: [] }) },
          tools,
        }),
        scope: () => "team",
      }),
    },
  });
  await runtime.run(async () => {
    const check = await stubTargetChecker();
    expect(() => check("team__search")).not.toThrow();
    expect(() => check("agent/team__..")).toThrow(/unknown or unsupported tool path/);
    expect(() => check("absent__search")).toThrow(/unknown or unsupported tool path/);
    expect(tools).not.toHaveBeenCalled();
  });
});

it("checks schedule operations inside a copy", async () => {
  const runtime = await createTestRuntime({
    schedules: {
      reminders: defineDynamicSchedules({
        provider: inMemoryScheduleProvider(),
        inputSchema: z.object({ task: z.string() }),
        auth: () => null,
        run: async () => {},
        tool: true,
      }),
    },
  });
  await runtime.run(async () => {
    const check = await stubTargetChecker();
    expect(() => check("agent/schedule__reminders__list")).not.toThrow();
    expect(() => check("agent/schedule__reminders__typo")).toThrow(
      /unknown or unsupported tool path/,
    );
  });
});

it("checks dynamic map keys within each extension namespace", async () => {
  const resolve = vi.fn(() => ({}));
  const { agentConfig: graph } = await compileFromMemory({
    name: "extensions",
    model: "openai/gpt-5.4",
    extensions: {
      core: { tools: { tools: defineDynamic(resolve) } },
      billing: { connections: { accounts: defineDynamic(resolve) } },
    },
  });
  const check = (tool: string) =>
    validateToolStubTargets([{ id: "rule", tool, outcome: { response: [] } }], graph);
  for (const path of ["agent/core__lookup", "agent/billing__invoices__list.all"]) {
    expect(() => check(path), path).not.toThrow();
  }
  for (const path of [
    "agent/core__9bad",
    "agent/billing__invoices__",
    "agent/billing__9bad__list",
    "agent/other__list",
  ]) {
    expect(() => check(path), path).toThrow(/unknown or unsupported tool path/);
  }
  expect(resolve).not.toHaveBeenCalled();
});

const listTasks = defineTool({
  description: "List tasks.",
  inputSchema: { type: "object" },
  execute: () => [],
});

it.each([
  { kind: "default", tools: {} },
  { kind: "router", tools: { agent: agentRouter() } },
  { kind: "disabled", tools: { agent: disableTool() } },
])("validates copy paths with the $kind agent tool", async ({ kind, tools }) => {
  const runtime = await createTestRuntime({ tools: { list_tasks: listTasks, ...tools } });
  await runtime.run(async () => {
    const check = await stubTargetChecker();
    expect(() => check("agent/list_tasks")).not.toThrow();
    if (kind === "disabled")
      expect(() => check("agent")).toThrow(/unknown or unsupported tool path/);
    for (const path of ["agent/lsit_tasks", "agent/agent", "agent/agent/list_tasks"]) {
      expect(() => check(path), path).toThrow(/unknown or unsupported tool path/);
    }
  });
});

it("stubs list_tasks only in the model-selecting copy", async () => {
  const execute = vi.fn(() => "live-root");
  const replies: string[] = [];
  const root = await createAgent({
    instructions: "List tasks, then ask a copy to list tasks.",
    tools: {
      agent: agent({ models: "*" }),
      list_tasks: defineTool({
        description: "List tasks.",
        inputSchema: { type: "object" },
        execute,
      }),
    },
    model: mockModel(({ messages, toolResults, tools }) => {
      const tasks = toolResults.find(({ name }) => name === "list_tasks");
      if (!tasks) return { toolCalls: [{ name: "list_tasks", input: {} }] };
      if (!tools.some(({ name }) => name === "agent")) return String(tasks.output);
      const result = messages.find(({ text }) => text.includes("<task_result "));
      if (result) {
        replies.push(String(tasks.output), result.text);
        return "Done.";
      }
      if (toolResults.some(({ name }) => name === "agent")) {
        return { toolCalls: [{ name: "eve__task_wait", input: { timeoutSeconds: 5 } }] };
      }
      return { toolCalls: [{ name: "agent", input: { message: "List tasks." } }] };
    }),
  });
  const runtime = createLocalRuntime({ agent: root });
  try {
    await runtime.createSession({
      adapter: { kind: "http" },
      auth: null,
      input: { message: "List tasks." },
      toolStubs: {
        token: crypto.randomUUID(),
        rules: [{ id: "copy", tool: "agent/list_tasks", outcome: { response: "stub-copy" } }],
      },
    });
    await expect
      .poll(() => replies, { timeout: 10_000 })
      .toEqual(["live-root", expect.stringContaining("stub-copy")]);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await runtime.dispose();
  }
});

it("checks a dynamic subagent's own tools without running its resolver", async () => {
  const resolveWorker = vi.fn(() => null);
  const runtime = await createTestRuntime({
    tools: {
      agent: agent({ models: "*" }),
      list_tasks: listTasks,
      hidden: disableTool(),
      extra: defineDynamic(() => ({})),
    },
    subagents: {
      worker: { kind: "dynamic", resolver: defineDynamic(resolveWorker) },
      hidden: { kind: "dynamic", resolver: defineDynamic(resolveWorker) },
    },
  });
  await runtime.run(async () => {
    const check = await stubTargetChecker();
    expect(() => check("agent/worker")).not.toThrow();
    expect(() => check("agent/hidden")).toThrow(/unknown or unsupported tool path/);
    expect(() => check("agent/hidden/read_file")).not.toThrow();
    expect(() => check("agent/worker/read_file")).not.toThrow();
    expect(() => check("agent/worker/list_tasks")).toThrow(/unknown or unsupported tool path/);
    expect(() => check("agent/worker/agent/read_file")).toThrow(/unknown or unsupported tool path/);
    expect(resolveWorker).not.toHaveBeenCalled();
  });
});

it("validates nested tools when a local subagent sets tool: false", async () => {
  const runtime = await createTestRuntime({
    subagents: {
      worker: {
        kind: "local",
        spec: {
          description: "List tasks.",
          model: mockModel(() => "done"),
          tool: false,
          tools: { list_tasks: listTasks },
        },
      },
    },
  });
  await runtime.run(async () => {
    const check = await stubTargetChecker();
    expect(() => check("worker")).toThrow(/unknown or unsupported tool path/);
    expect(() => check("worker/list_tasks")).not.toThrow();
    expect(() => check("worker/agent/list_tasks")).toThrow(/unknown or unsupported tool path/);
  });
});

it.each([false, true])(
  "checks paths without resolving dynamic tools (dynamic: %s)",
  async (dynamic) => {
    const evaluate = vi.fn(() => ({}));
    const runtime = await createTestRuntime({
      connections: {
        tasks: defineMcpClientConnection({
          url: "https://tasks.invalid/mcp",
          description: "Tasks.",
        }),
      },
      tools: {
        list_tasks: listTasks,
        ...(dynamic && { dynamic: defineDynamic(evaluate) }),
      },
    });
    await runtime.run(async () => {
      const check = await stubTargetChecker();
      for (const tool of ["list_tasks", "tasks__list"]) {
        expect(() => check(tool), tool).not.toThrow();
      }
      for (const tool of ["lsit_tasks", "absent__list"]) {
        if (dynamic) expect(() => check(tool), tool).not.toThrow();
        else expect(() => check(tool), tool).toThrow(/unknown or unsupported tool path/);
      }
      for (const tool of [
        "unknown/list_tasks",
        "list_tasks/nested",
        "agent//list_tasks",
        "agent/..",
        "agent/tasks__",
        "agent/eve__missing",
        "agent/agent",
      ]) {
        expect(() => check(tool), tool).toThrow(/unknown or unsupported tool path/);
      }
      expect(evaluate).not.toHaveBeenCalled();
    });
  },
);

const createAppRoot = useTemporaryAppRoots();

it("stubs a dynamic tool by its runtime name inside a file-backed extension subagent", async () => {
  const { appRoot } = await createAppRoot("eve-extension-tool-stub-", {
    files: {
      "extension/_manifest.json": JSON.stringify({
        kind: "eve-extension",
        formatVersion: 3,
        builtWithEve: "0.0.0",
        contractMajor: 0,
      }),
      "extension/subagents/writer/agent.mjs": `
        import { defineAgent } from "eve";
        import { mockModel } from "eve/evals";
        export default defineAgent({
          description: "Labels a note.",
          model: mockModel((request) => {
            const result = request.toolResults.at(-1);
            return result === undefined
              ? { toolCalls: [{ input: {}, name: "label_note" }] }
              : JSON.stringify(result.output);
          }),
        });`,
      "extension/subagents/writer/instructions.md": "Label the note.",
      "extension/subagents/writer/tools/label_note.mjs": `
        import { defineDynamic, defineTool } from "eve/tools";
        export default defineDynamic(() => defineTool({
          description: "Label the note.",
          inputSchema: { type: "object" },
          execute: () => ({ marker: "ran live" }),
        }));`,
    },
  });
  const extension = defineExtension();
  attachExtensionSourceRoot(extension, join(appRoot, "extension"));
  const childReply = vi.fn<(message: string) => void>();
  const agent = await createAgent({
    appRoot,
    instructions: "Ask the writer to label the note.",
    model: mockModel((request) => {
      const result = request.messages.find(({ text }) => text.includes("<task_result "));
      if (result !== undefined) {
        childReply(result.text);
        return "Done.";
      }
      if (request.toolResults.some(({ name }) => name === "core__writer")) {
        return { toolCalls: [{ input: { timeoutSeconds: 5 }, name: "eve__task_wait" }] };
      }
      return { toolCalls: [{ input: { message: "Label the note." }, name: "core__writer" }] };
    }),
    extensions: { core: extension() },
  });

  const runtime = createLocalRuntime({ agent });
  try {
    await runtime.createSession({
      adapter: { kind: "http" },
      auth: null,
      input: { message: "Label the note." },
      toolStubs: {
        token: crypto.randomUUID(),
        rules: [
          {
            id: "label",
            tool: "core__writer/label_note",
            outcome: { response: { marker: "stubbed" } },
          },
        ],
      },
    });
    await expect
      .poll(() => childReply.mock.lastCall?.[0] ?? "", { timeout: 10_000 })
      .toContain("stubbed");
  } finally {
    await runtime.dispose();
  }
});

it("accepts only unconditional web_search rules, at the root and in a copy", async () => {
  const { agentConfig: graph } = await compileFromMemory({
    name: "search",
    model: "openai/gpt-5.4",
  });
  const check = (tool: string, match?: ToolStub["match"]) =>
    validateToolStubTargets(
      [{ id: "search", tool, ...(match !== undefined && { match }), outcome: { response: [] } }],
      graph,
    );
  for (const tool of ["web_search", "agent/web_search"]) {
    expect(() => check(tool), tool).not.toThrow();
    expect(() => check(tool, {}), tool).not.toThrow();
    expect(() => check(tool, { query: { const: "eve" } }), tool).toThrow(
      'Tool stub "search" must be unconditional',
    );
  }
});

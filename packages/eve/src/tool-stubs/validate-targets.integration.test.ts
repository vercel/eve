// @linux-only: tool-stub target names; compiled from memory
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { defineExtension } from "#definitions/authoring/extension.js";
import { attachExtensionSourceRoot } from "#shared/extension-source.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { mockModel } from "#evals/mock-model.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { validateToolStubTargets } from "#tool-stubs/validate-targets.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";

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
    const { graph } = await getCompiledRuntimeAgentBundle({
      compiledArtifactsSource: { kind: "bundled" },
    });
    const check = (tool: string) =>
      validateToolStubTargets([{ id: "rule", tool, outcome: { response: [] } }], graph);
    expect(() => check("team__search")).not.toThrow();
    expect(() => check("absent__search")).toThrow(/unknown or unsupported tool path/);
    expect(tools).not.toHaveBeenCalled();
  });
});

it.each([false, true])(
  "checks paths without resolving dynamic tools (dynamic: %s)",
  async (dynamic) => {
    const evaluate = vi.fn(() => ({}));
    const lookup = defineTool({
      description: "List tasks.",
      inputSchema: { type: "object" },
      execute: () => [],
    });
    const runtime = await createTestRuntime({
      connections: {
        tasks: defineMcpClientConnection({
          url: "https://tasks.invalid/mcp",
          description: "Tasks.",
        }),
      },
      tools: {
        list_tasks: lookup,
        ...(dynamic && { dynamic: defineDynamic(evaluate) }),
      },
    });
    await runtime.run(async () => {
      const { graph } = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: { kind: "bundled" },
      });
      const check = (tool: string) =>
        validateToolStubTargets([{ id: "rule", tool, outcome: { response: [] } }], graph);
      for (const tool of ["list_tasks", "agent/list_tasks", "tasks__list"]) {
        expect(() => check(tool), tool).not.toThrow();
      }
      for (const tool of ["lsit_tasks", "absent__list"]) {
        if (dynamic) expect(() => check(tool), tool).not.toThrow();
        else expect(() => check(tool), tool).toThrow(/unknown or unsupported tool path/);
      }
      for (const tool of ["unknown/list_tasks", "list_tasks/nested", "agent//list_tasks"]) {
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

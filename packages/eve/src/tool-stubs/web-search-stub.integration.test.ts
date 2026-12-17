// @linux-only: provider tool stubs; compiled from memory
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { mockModel, type MockModelTool } from "#evals/mock-model.js";
import { agent } from "#tools/framework/agent-entry.js";
import { always } from "#public/tools/approval/index.js";
import type { ToolStub } from "#tool-stubs/types.js";

const providerTools = vi.hoisted(() => ({ built: [] as string[] }));

vi.mock("#execution/model-port/provider-tools.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("#execution/model-port/provider-tools.js")>();
  return {
    ...original,
    resolveWebSearchProviderTool: async (
      backend: Parameters<typeof original.resolveWebSearchProviderTool>[0],
    ) => {
      providerTools.built.push(backend);
      return await original.resolveWebSearchProviderTool(backend);
    },
  };
});

beforeEach(() => {
  providerTools.built.length = 0;
});

const GATEWAY = { modelId: "openai/gpt-5", provider: "gateway" };
const DIRECT = { modelId: "gpt-5", provider: "openai" };

async function searchOnce(input: {
  approveEveryCall?: boolean;
  model: { modelId: string; provider: string };
  stubs?: ToolStub[];
}) {
  const offered: (MockModelTool | undefined)[] = [];
  const replies: string[] = [];
  const root = await createAgent({
    ...(input.approveEveryCall === true && { approval: always() }),
    instructions: "Search the web, then answer.",
    model: mockModel({
      ...input.model,
      respond: ({ toolResults, tools }) => {
        const search = toolResults.find(({ name }) => name === "web_search");
        if (search !== undefined) {
          replies.push(JSON.stringify(search.output));
          return "Done.";
        }
        const tool = tools.find(({ name }) => name === "web_search");
        offered.push(tool);
        if (tool?.inputSchema === undefined) {
          replies.push("no local web_search");
          return "Done.";
        }
        return { toolCalls: [{ name: "web_search", input: { query: "eve release notes" } }] };
      },
    }),
  });
  const runtime = createLocalRuntime({ agent: root });
  try {
    await runtime.createSession({
      adapter: { kind: "http" },
      auth: null,
      input: { message: "What changed in eve?" },
      ...(input.stubs !== undefined && {
        toolStubs: { token: crypto.randomUUID(), rules: input.stubs },
      }),
    });
    await expect.poll(() => replies, { timeout: 10_000 }).toHaveLength(1);
    return { offered, reply: replies[0] };
  } finally {
    await runtime.dispose();
  }
}

const STUB: ToolStub = {
  id: "search",
  tool: "web_search",
  outcome: { response: { results: [{ title: "eve 1.0", url: "https://example.com/eve" }] } },
};

describe("web_search stubs", () => {
  it.each([
    { label: "AI Gateway", model: GATEWAY },
    { label: "a direct provider", model: DIRECT },
  ])("answer from the stub without building provider search on $label", async ({ model }) => {
    const { offered, reply } = await searchOnce({ model, stubs: [STUB] });
    expect(offered[0]?.inputSchema).toMatchObject({
      properties: { query: { type: "string" } },
      required: ["query"],
    });
    expect(reply).toContain("https://example.com/eve");
    expect(providerTools.built).toEqual([]);
  });

  it.each([
    { backend: "parallel", model: GATEWAY },
    { backend: "openai", model: DIRECT },
  ])("keep $backend search in sessions without a stub", async ({ backend, model }) => {
    const { offered, reply } = await searchOnce({ model });
    expect(offered[0]).toEqual({ name: "web_search" });
    expect(reply).toBe("no local web_search");
    expect(new Set(providerTools.built)).toEqual(new Set([backend]));
  });

  it("answers from the stub without the agent-wide approval policy", async () => {
    const { reply } = await searchOnce({ approveEveryCall: true, model: GATEWAY, stubs: [STUB] });
    expect(reply).toContain("https://example.com/eve");
  });

  it("offers no web_search to a model without search, even with a stub", async () => {
    const { offered, reply } = await searchOnce({
      model: { modelId: "model", provider: "eve-mock" },
      stubs: [STUB],
    });
    expect(offered[0]).toBeUndefined();
    expect(reply).toBe("no local web_search");
    expect(providerTools.built).toEqual([]);
  });

  it("rejects a conditional web_search stub", async () => {
    await expect(
      searchOnce({
        model: GATEWAY,
        stubs: [{ ...STUB, match: { query: { const: "eve" } } }],
      }),
    ).rejects.toThrow('Tool stub "search" must be unconditional');
  });

  it("checks a subagent's web_search rule at its own path", async () => {
    const runtime = createLocalRuntime({
      agent: await createAgent({
        instructions: "Delegate searches to a copy.",
        model: mockModel({ ...GATEWAY, respond: "Done." }),
        tools: { agent: agent({ models: "*" }) },
      }),
    });
    const create = (rule: ToolStub) =>
      runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: { message: "Search." },
        toolStubs: { token: crypto.randomUUID(), rules: [rule] },
      });
    try {
      await expect(create({ ...STUB, tool: "agent/web_search" })).resolves.toBeDefined();
      await expect(
        create({ ...STUB, tool: "agent/web_search", match: { query: { const: "eve" } } }),
      ).rejects.toThrow('Tool stub "search" must be unconditional');
    } finally {
      await runtime.dispose();
    }
  });
});

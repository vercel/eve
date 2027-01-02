// @linux-only: provider tool stubs; compiled from memory
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "#embed/create-agent.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createAgent as createEmbeddedAgent } from "#hosts/runtime/server-runtime.js";
import { mockModel, type MockModelTool } from "#evals/mock-model.js";
import { always } from "#public/tools/approval/index.js";
import { agent } from "#tools/framework/agent-entry.js";
import type { ToolStub } from "#tool-stubs/types.js";

const providerTools = vi.hoisted(() => ({ built: [] as string[] }));

vi.mock("#execution/model-port/provider-tools.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("#execution/model-port/provider-tools.js")>();
  return {
    ...original,
    resolveWebSearchProviderTool: async (
      backend: Parameters<typeof original.resolveWebSearchProviderTool>[0],
      selection?: Parameters<typeof original.resolveWebSearchProviderTool>[1],
    ) => {
      providerTools.built.push(backend);
      return await original.resolveWebSearchProviderTool(backend, selection);
    },
  };
});

beforeEach(() => {
  providerTools.built.length = 0;
});

const GATEWAY = { modelId: "openai/gpt-5", provider: "gateway" };
const STUB_RESPONSE = { results: [{ title: "eve 1.0", url: "https://example.com/eve" }] };
const STUB: ToolStub = { id: "search", tool: "web_search", outcome: { response: STUB_RESPONSE } };
const STUBBED_INPUT = {
  type: "object",
  properties: { query: { type: "string", description: "What to search for." } },
  required: ["query"],
  additionalProperties: false,
};

async function searchOnce(input: {
  approveEveryCall?: boolean;
  model: { modelId: string; provider: string };
  stubs?: ToolStub[];
}) {
  let offered: MockModelTool | undefined;
  let searched: unknown;
  let done = false;
  const root = await createAgent({
    ...(input.approveEveryCall === true && { approval: always() }),
    instructions: "Search the web, then answer.",
    model: mockModel({
      ...input.model,
      respond: ({ toolResults, tools }) => {
        const search = toolResults.find(({ name }) => name === "web_search");
        if (search !== undefined) searched = search.output;
        offered ??= tools.find(({ name }) => name === "web_search");
        if (search !== undefined || offered?.inputSchema === undefined) {
          done = true;
          return "Done.";
        }
        return { toolCalls: [{ name: "web_search", input: { query: "eve release notes" } }] };
      },
    }),
  });
  const embedded = createEmbeddedAgent(root.config!);
  const runtime = createEmbeddedRuntime(embedded);
  try {
    await runtime.createSession({
      adapter: { kind: "http" },
      auth: null,
      input: { message: "What changed in eve?" },
      ...(input.stubs !== undefined && {
        toolStubs: { token: crypto.randomUUID(), rules: input.stubs },
      }),
    });
    await expect.poll(() => done, { timeout: 10_000 }).toBe(true);
    return { offered, searched };
  } finally {
    await embedded.close();
  }
}

describe("web_search stubs", () => {
  it.each([
    { label: "AI Gateway", model: GATEWAY },
    { label: "direct OpenAI", model: { modelId: "gpt-5", provider: "openai" } },
    { label: "direct Anthropic", model: { modelId: "claude-sonnet-4-5", provider: "anthropic" } },
    { label: "direct Google", model: { modelId: "gemini-3-pro", provider: "google" } },
  ])("a web_search stub replaces provider search on $label", async ({ model }) => {
    const { offered, searched } = await searchOnce({ model, stubs: [STUB] });
    expect(offered?.inputSchema).toEqual(STUBBED_INPUT);
    expect(searched).toEqual(STUB_RESPONSE);
    expect(providerTools.built).toEqual([]);
  });

  it.each([
    { backend: "parallel", model: GATEWAY },
    { backend: "openai", model: { modelId: "gpt-5", provider: "openai" } },
  ])("sessions without a web_search stub keep $backend search", async ({ backend, model }) => {
    const { offered } = await searchOnce({ model });
    expect(offered).toEqual({ name: "web_search" });
    expect(new Set(providerTools.built)).toEqual(new Set([backend]));
  });

  it("an agent-wide approval policy doesn't gate a stubbed search", async () => {
    const { searched } = await searchOnce({
      approveEveryCall: true,
      model: GATEWAY,
      stubs: [STUB],
    });
    expect(searched).toEqual(STUB_RESPONSE);
  });

  it("a model without web search gets no web_search, even with a stub", async () => {
    const { offered } = await searchOnce({
      model: { modelId: "model", provider: "eve-mock" },
      stubs: [STUB],
    });
    expect(offered).toBeUndefined();
    expect(providerTools.built).toEqual([]);
  });

  it.each([
    { rule: "agent/web_search", copyOffered: STUBBED_INPUT },
    { rule: "web_search", copyOffered: undefined },
  ])("a $rule rule decides whether the copy's search is stubbed", async ({ rule, copyOffered }) => {
    const copyTools: (MockModelTool | undefined)[] = [];
    let done = false;
    const root = await createAgent({
      instructions: "Ask a copy to search.",
      tools: { agent: agent({ models: "*" }) },
      model: mockModel({
        ...GATEWAY,
        respond: ({ messages, toolResults, tools }) => {
          if (!tools.some(({ name }) => name === "agent")) {
            copyTools.push(tools.find(({ name }) => name === "web_search"));
            return "Copy done.";
          }
          if (messages.some(({ text }) => text.includes("<task_result "))) {
            done = true;
            return "Done.";
          }
          if (toolResults.some(({ name }) => name === "agent")) {
            return { toolCalls: [{ name: "eve__task_wait", input: { timeoutSeconds: 5 } }] };
          }
          return { toolCalls: [{ name: "agent", input: { message: "Search." } }] };
        },
      }),
    });
    const embedded = createEmbeddedAgent(root.config!);
    const runtime = createEmbeddedRuntime(embedded);
    try {
      await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: { message: "Search." },
        toolStubs: { token: crypto.randomUUID(), rules: [{ ...STUB, tool: rule }] },
      });
      await expect.poll(() => done, { timeout: 10_000 }).toBe(true);
      expect(copyTools[0]?.inputSchema).toEqual(copyOffered);
      expect(copyTools[0]?.name).toBe("web_search");
    } finally {
      await embedded.close();
    }
  });
});

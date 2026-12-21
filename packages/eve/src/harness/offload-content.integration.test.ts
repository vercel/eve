import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createCompiledTestRuntime as createLocalRuntime } from "#testing/session-host/compiled-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createStatefulMcpServer } from "#testing/stateful-mcp-server.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineInstructions } from "#public/instructions/index.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { defineTool } from "#tools/definition.js";
import { offloadContent } from "#tools/offload-content.js";

const ISSUES = Array.from({ length: 100 }, (_, index) => ({
  body: `Body of issue ${index}. `.repeat(250),
  labels: [{ name: "bug" }, { name: "regression" }],
  number: index + 1,
  state: index % 4 === 0 ? "closed" : "open",
  title: `Issue ${index + 1}`,
  user: { login: `user${index}` },
}));
const ISSUES_JSON = JSON.stringify(ISSUES);
const OPEN = ISSUES.filter((issue) => issue.state === "open").length;
const NOTE_PATH = /\/tmp\/\.eve\/tool-results\/[^\s"\\]+\.json/;

function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

describe("offloadContent on an MCP tool turn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a large MCP tool result out of the next model request", async () => {
    vi.stubGlobal(
      "fetch",
      createStatefulMcpServer((server) => {
        server.registerTool("list_issues", { description: "List the issues." }, () => ({
          content: [{ text: ISSUES_JSON, type: "text" }],
        }));
      }).fetch,
    );
    const read: { text?: string } = {};
    const prompts: string[] = [];
    const steps = [
      () =>
        toolCallStreamResult({
          input: JSON.stringify({ query: "issues__list" }),
          toolCallId: "call-search",
          toolName: "eve__search",
        }),
      () =>
        toolCallStreamResult({
          input: JSON.stringify({ input: {}, name: "issues__list_issues" }),
          toolCallId: "call-list",
          toolName: "eve__tool",
        }),
      (prompt: string) => {
        const path = NOTE_PATH.exec(prompt)?.[0];
        if (path === undefined) throw new Error("The next model request has no saved-result note.");
        return toolCallStreamResult({
          input: JSON.stringify({ path }),
          toolCallId: "call-read",
          toolName: "read_result",
        });
      },
      (prompt: string) => {
        expect(prompt).toContain(`"open":${OPEN}`);
        expect(read.text).toBe(ISSUES_JSON);
        return textStreamResult(`${OPEN} issues are open.`);
      },
    ];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const prompt = JSON.stringify(
            options.prompt.filter((message) => message.role !== "system"),
          );
          prompts.push(prompt);
          return steps[prompts.length - 1]!(prompt);
        },
        modelId: "offload",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        } as never),
        name: "offload-mcp",
      },
      connections: {
        issues: defineMcpClientConnection({
          description: "Repository issues.",
          toolCall: { toModelOutput: offloadContent({ maxBytes: 80_000 }) },
          url: "https://issues.example.com/mcp",
        }),
      },
      instructions: { agent: defineInstructions({ content: "You are a triage assistant." }) },
      tools: {
        read_result: defineTool({
          description: "Read a saved tool result and count its open issues.",
          execute: async (input, ctx) => {
            const { path } = input as { path: string };
            const sandbox = await ctx.getSandbox();
            read.text = (await sandbox.readTextFile({ path })) ?? undefined;
            const items = JSON.parse(read.text ?? "[]") as { state: string }[];
            return { open: items.filter((item) => item.state === "open").length };
          },
          inputSchema: { properties: { path: { type: "string" } }, type: "object" },
        }),
      },
    });
    await test.run(async () => {
      const runtime = createLocalRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const address = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: "offload-mcp",
        runtime,
      });
      await (await address.send("How many of these issues are open?", { auth: null })).result();
    });

    expect(prompts).toHaveLength(4);
    expect(prompts[2]).not.toContain("Body of issue 50.");
    const note = /Output of issues__list_issues[\s\S]*?entire file\./.exec(prompts[2]!)?.[0] ?? "";
    expect(approxTokens(note)).toBeLessThan(300);
  });
});

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { loadAgent } from "#hosts/runtime/load-agent.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const MODEL_GLOBAL = "__eveGatewayAgentTagModel";

const agentSource = (extra = "") => `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  defaultTools: false,
  ${extra}model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
    modelOptions: { gatewayAgentTag: true },
  })),
});
`;

describe("gatewayAgentTag", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("tags a subagent's Gateway calls with the subagent's name, not the root agent's", async () => {
    const app = await createAppRoot("eve-gateway-agent-tag-", {
      files: {
        "agent/agent.ts": agentSource(),
        "agent/instructions.md": "You coordinate releases.\n",
        "agent/subagents/reviewer/agent.ts": agentSource('description: "Reviews a release.",\n  '),
        "agent/subagents/reviewer/instructions.md": "You review releases.\n",
        "package.json": JSON.stringify({ name: "release-desk" }),
      },
    });
    const tags: unknown[] = [];
    const script = [
      () =>
        toolCallStreamResult({
          input: JSON.stringify({ prompt: "Review the release notes." }),
          toolCallId: "call-review",
          toolName: "reviewer",
        }),
      () => textStreamResult("The notes look right."),
      () => textStreamResult("The reviewer approved the notes."),
    ];
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          tags.push((options.providerOptions?.gateway as { tags?: unknown } | undefined)?.tags);
          return script[Math.min(tags.length - 1, script.length - 1)]!();
        },
        modelId: "anthropic/claude-sonnet-5",
        provider: "gateway",
      }),
    );

    const agent = createAgent(await loadAgent(app.agentRoot));
    const session = agent.session("gateway-agent-tag");
    try {
      await (await session.send("Check the release notes.")).result();
    } finally {
      delete (globalThis as Record<string, unknown>)[MODEL_GLOBAL];
      await (await session.end()).result().catch(() => {});
      await agent.close();
    }

    expect(tags.slice(0, 2)).toEqual([["agent:release-desk"], ["agent:reviewer"]]);
    expect(new Set(tags.slice(2).flat())).toEqual(new Set(["agent:release-desk"]));
  });
});

// @linux-only: in-process programmatic agent creation and session execution is OS-independent
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgent as createSessionAgent } from "#embed/create-agent.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { defineTool, defineWorkflowTool } from "#public/tools/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

function toolOutputsFrom(options: LanguageModelV4CallOptions): string[] {
  return options.prompt.flatMap((message) =>
    message.role === "tool"
      ? message.content.map((part) =>
          "output" in part ? JSON.stringify(part.output) : JSON.stringify(part),
        )
      : [],
  );
}

describe("createAgent (thin ergonomic wrapper over AgentSpec + buildAgentGraph)", () => {
  it("runs tools, workflow tools, inline extensions, and JustBashSandbox with zero config boilerplate", async () => {
    const outputs: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ value: 21 }),
              toolCallId: "call_double",
              toolName: "double",
            });
          }
          if (results.length === 1) {
            outputs.push(results[0]!);
            return toolCallStreamResult({
              input: JSON.stringify({ tag: "release" }),
              toolCallId: "call_ext",
              toolName: "ops__tag",
            });
          }
          outputs.push(results[1]!);
          return textStreamResult("All done.");
        },
        modelId: "create-agent-ergonomic",
        provider: "eve-test",
      }),
    );

    const agent = createAgent({
      extensions: {
        ops: {
          instructions: "Tag releases cleanly.",
          skills: {
            release: defineSkill({
              content: "Verify changelog first.",
              description: "Release guide.",
            }),
          },
          tools: {
            tag: defineTool({
              description: "Tag a release.",
              execute: async (input: { readonly tag: string }) => ({ tagged: input.tag }),
              inputSchema: {
                properties: { tag: { type: "string" } },
                required: ["tag"],
                type: "object",
              },
            }),
          },
        },
      },
      instructions: "Help ship safely.",
      model,
      name: "shipper",
      sandbox: JustBashSandbox.environment(),
      tools: {
        double: defineWorkflowTool({
          description: "Double a number.",
          execute: async (input: { readonly value: number }) => ({ doubled: input.value * 2 }),
          inputSchema: {
            properties: { value: { type: "number" } },
            required: ["value"],
            type: "object",
          },
        }),
      },
    });

    const session = agent.session("shipper-1");
    try {
      const result = await (await session.send("Double 21 and tag release.")).result();
      expect(result.reply).toBe("All done.");
      expect(outputs[0]).toContain("42");
      expect(outputs[1]).toContain("release");
    } finally {
      await (await session.end()).result().catch(() => {});
      await agent.close();
    }
  });

  it("supports plain-object nested subagents, defineRemoteAgent, and same-name isolation", async () => {
    const parentMessages: string[] = [];
    const childModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("CHILD_REVIEW_OK"),
        modelId: "create-agent-child",
        provider: "eve-test",
      }),
    );
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const allText = JSON.stringify(options.prompt);
          parentMessages.push(allText);
          if (allText.includes("CHILD_REVIEW_OK")) {
            return textStreamResult("Reviewed.");
          }
          if (toolOutputsFrom(options).length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ prompt: "Review this." }),
              toolCallId: "call_reviewer",
              toolName: "reviewer",
            });
          }
          return textStreamResult("Delegated.");
        },
        modelId: "create-agent-parent",
        provider: "eve-test",
      }),
    );

    const agentAConfig = {
      instructions: "Delegate to reviewer.",
      model: parentModel,
      name: "shared",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        external: defineRemoteAgent({
          description: "Remote specialist.",
          url: "https://remote.example.test",
        }),
        reviewer: {
          description: "Reviews code.",
          instructions: "Return CHILD_REVIEW_OK.",
          model: childModel,
          sandbox: defineParentSandbox(),
        },
      },
    };
    const agentBConfig = {
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("REPLY_B"),
          modelId: "create-agent-b",
          provider: "eve-test",
        }),
      ),
      name: "shared",
      sandbox: JustBashSandbox.environment(),
    };
    const [sessionAgentA, sessionAgentB] = await Promise.all([
      createSessionAgent(agentAConfig),
      createSessionAgent(agentBConfig),
    ]);
    expect(sessionAgentA.reference).not.toEqual(sessionAgentB.reference);
    const roster = sessionAgentA.roster({});
    const remoteAction = roster.resolveAction("call_ext", { message: "Ping", target: "external" });
    expect(roster.startTarget(remoteAction, true)).toMatchObject({
      action: { nodeId: "subagents/external" },
      kind: "remote",
    });

    const agentA = createAgent(agentAConfig);
    const agentB = createAgent(agentBConfig);
    const sessionA = agentA.session("shared-a");
    const sessionB = agentB.session("shared-b");
    try {
      const [, replyB] = await Promise.all([
        sessionA.send("Review.").then((turn) => turn.result()),
        sessionB.send("Hi.").then((turn) => turn.result()),
      ]);
      expect(replyB.reply).toBe("REPLY_B");
      await expect
        .poll(() => parentMessages.join("\n"), { timeout: 10_000 })
        .toContain("CHILD_REVIEW_OK");
    } finally {
      await Promise.all([
        sessionA
          .end()
          .then((delivery) => delivery.result())
          .catch(() => {}),
        sessionB
          .end()
          .then((delivery) => delivery.result())
          .catch(() => {}),
      ]);
      await Promise.all([agentA.close(), agentB.close()]);
    }
  });

  it("converts plain-object local and remote subagents inside inline extensions", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "create-agent-ext-subagents",
        provider: "eve-test",
      }),
    );
    const agent = await createSessionAgent({
      extensions: {
        ops: {
          subagents: {
            ext: defineRemoteAgent({ description: "Remote ops.", url: "https://ops.example.com" }),
            rev: { description: "Inline reviewer.", model, sandbox: defineParentSandbox() },
          },
        },
      },
      model,
      name: "ext-subagents-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const names = [...(agent.roster({}).remote?.subagentsByName.keys() ?? [])].sort();
    expect(names).toEqual(["ops__ext", "ops__rev"]);
  });
});

// @linux-only: in-process programmatic agent compilation and session execution is OS-independent
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#embed/session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { defineHook } from "#public/definitions/hook.js";
import { defineRemoteAgent } from "#public/definitions/remote-agent.js";
import { JustBashSandbox } from "#public/sandbox/just-bash.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

function systemPromptText(options: LanguageModelV4CallOptions): string {
  return options.prompt
    .filter((message) => message.role === "system")
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
}

function toolResultOutputs(options: LanguageModelV4CallOptions): string[] {
  const outputs: string[] = [];
  for (const message of options.prompt) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") outputs.push(JSON.stringify(part.output));
    }
  }
  return outputs;
}

describe("createAgent (unified compiler pipeline)", () => {
  it("runs instructions, skills, hooks, and approval-gated tools via SessionHandle", async () => {
    const prompts: string[] = [];
    const hookEvents: string[] = [];
    let deployed = false;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          prompts.push(systemPromptText(options));
          const results = toolResultOutputs(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ target: "prod" }),
              toolCallId: "call-deploy",
              toolName: "deploy",
            });
          }
          return textStreamResult(`Deployed: ${results.at(-1)}`);
        },
        modelId: "create-agent-tools-scripted",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      hooks: {
        audit: defineHook({
          events: {
            "turn.settled": () => {
              hookEvents.push("turn.settled");
            },
            "turn.started": () => {
              hookEvents.push("turn.started");
            },
          },
        }),
      },
      instructions: "Always verify target before deploying.",
      model,
      modelContextWindowTokens: 200_000,
      name: "deployer",
      skills: {
        rollout: {
          content: "# Rollout checklist\nCheck canary health first.",
          description: "Production rollout checklist.",
        },
      },
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Deploy a target.",
          execute: async (input: { readonly target: string }) => {
            deployed = true;
            return { deployed: input.target };
          },
          inputSchema: {
            properties: { target: { type: "string" } },
            required: ["target"],
            type: "object",
          },
        }),
      },
    });

    expect(agent.compiled).toBeDefined();
    const session = await createSession(agent);
    try {
      const asked = await (await session.send("Deploy prod.")).result();
      expect(asked.interactions).toHaveLength(1);
      expect(deployed).toBe(false);

      const pending = await session.pending();
      expect(pending).toHaveLength(1);
      const answered = await (
        await session.respond([{ interactionId: pending[0]!.interactionId, optionId: "approve" }])
      ).result();

      expect(deployed).toBe(true);
      expect(answered.reply).toContain("prod");
      expect(prompts[0]).toContain("Always verify target before deploying.");
      expect(prompts[0]).toContain("rollout");
      expect(hookEvents).toEqual(["turn.started", "turn.settled"]);
    } finally {
      await session.end().catch(() => {});
    }
  });

  it("executes a real bash command in JustBashSandbox without code-sandbox.ts", async () => {
    const outputs: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          const results = toolResultOutputs(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ command: "echo hello-from-unified-sandbox" }),
              toolCallId: "call-bash",
              toolName: "bash",
            });
          }
          outputs.push(results.at(-1) ?? "");
          return textStreamResult("Ran bash successfully.");
        },
        modelId: "create-agent-sandbox-scripted",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      instructions: "Run shell commands when asked.",
      model,
      modelContextWindowTokens: 200_000,
      name: "sandboxed-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const session = await createSession(agent);
    try {
      const result = await (await session.send("Echo a greeting.")).result();
      expect(result.reply).toBe("Ran bash successfully.");
      expect(outputs[0]).toContain("hello-from-unified-sandbox");
    } finally {
      await session.end().catch(() => {});
    }
  });

  it("runs a defineWorkflowTool in process without eve build", async () => {
    const outputs: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          const results = toolResultOutputs(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ value: 21 }),
              toolCallId: "call-double",
              toolName: "double",
            });
          }
          outputs.push(results.at(-1) ?? "");
          return textStreamResult("Doubled.");
        },
        modelId: "create-agent-workflow-scripted",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "workflow-agent",
      tools: {
        double: defineWorkflowTool({
          description: "Double a number in a workflow.",
          execute: async (input: { readonly value: number }) => ({ doubled: input.value * 2 }),
          inputSchema: {
            properties: { value: { type: "number" } },
            required: ["value"],
            type: "object",
          },
        }),
      },
    });

    const session = await createSession(agent);
    try {
      const result = await (await session.send("Double 21.")).result();
      expect(result.reply).toBe("Doubled.");
      expect(outputs[0]).toContain("42");
    } finally {
      await session.end().catch(() => {});
    }
  });

  it("compiles nested local subagents and remote subagents through the single compiled roster", async () => {
    const grandchildPrompts: string[] = [];
    const childPrompts: string[] = [];
    const parentMessages: string[] = [];

    const grandchildModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          grandchildPrompts.push(systemPromptText(options));
          return textStreamResult("GRANDCHILD_VERIFIED");
        },
        modelId: "grandchild-model",
        provider: "eve-test",
      }),
    );

    const childModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          childPrompts.push(systemPromptText(options));
          const allText = JSON.stringify(options.prompt);
          if (allText.includes("GRANDCHILD_VERIFIED")) {
            return textStreamResult("REVIEWED_WITH_GRANDCHILD_VERIFIED");
          }
          const results = toolResultOutputs(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "Verify patch" }),
              toolCallId: "call-verifier",
              toolName: "verifier",
            });
          }
          return textStreamResult("Waiting for verifier.");
        },
        modelId: "child-model",
        provider: "eve-test",
      }),
    );

    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          const allText = JSON.stringify(options.prompt);
          parentMessages.push(allText);
          if (allText.includes("REVIEWED_WITH_GRANDCHILD_VERIFIED")) {
            return textStreamResult("All reviewed.");
          }
          const results = toolResultOutputs(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "Review diff" }),
              toolCallId: "call-reviewer",
              toolName: "reviewer",
            });
          }
          return textStreamResult("Waiting for reviewer.");
        },
        modelId: "parent-model",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      instructions: "Delegate code reviews to reviewer.",
      model: parentModel,
      modelContextWindowTokens: 200_000,
      name: "lead",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        external: defineRemoteAgent({
          description: "Remote specialist.",
          url: "https://remote.example.test",
        }),
        reviewer: {
          description: "Reviews code diffs and delegates verification.",
          instructions: "Delegate verification to verifier.",
          model: childModel,
          modelContextWindowTokens: 200_000,
          sandbox: JustBashSandbox.environment(),
          subagents: {
            verifier: {
              description: "Verifies patches.",
              instructions: "Return GRANDCHILD_VERIFIED.",
              model: grandchildModel,
              modelContextWindowTokens: 200_000,
              sandbox: JustBashSandbox.environment(),
            },
          },
        },
      },
    });

    const roster = agent.roster({});
    const remoteAction = roster.resolveAction("call-remote", {
      message: "Ping",
      target: "external",
    });
    expect(remoteAction.nodeId).toBe("subagents/external");

    const session = await createSession(agent);
    try {
      const result = await (await session.send("Review this change.")).result();
      expect(result.reply).toBe("All reviewed.");
      expect(childPrompts[0]).toContain("Delegate verification to verifier.");
      expect(grandchildPrompts[0]).toContain("Return GRANDCHILD_VERIFIED.");
      expect(parentMessages.at(-1)).toContain("REVIEWED_WITH_GRANDCHILD_VERIFIED");
    } finally {
      await session.end().catch(() => {});
    }
  });

  it("isolates distinct createAgent instances that share the same name", async () => {
    const modelA = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("REPLY_FROM_A"),
        modelId: "same-name-a",
        provider: "eve-test",
      }),
    );
    const modelB = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("REPLY_FROM_B"),
        modelId: "same-name-b",
        provider: "eve-test",
      }),
    );

    const [agentA, agentB] = await Promise.all([
      createAgent({ model: modelA, modelContextWindowTokens: 200_000, name: "shared-name" }),
      createAgent({ model: modelB, modelContextWindowTokens: 200_000, name: "shared-name" }),
    ]);
    expect(agentA.reference).not.toEqual(agentB.reference);

    const [sessionA, sessionB] = await Promise.all([createSession(agentA), createSession(agentB)]);
    try {
      const [replyA, replyB] = await Promise.all([
        sessionA.send("hi").then((turn) => turn.result()),
        sessionB.send("hi").then((turn) => turn.result()),
      ]);
      expect(replyA.reply).toBe("REPLY_FROM_A");
      expect(replyB.reply).toBe("REPLY_FROM_B");
    } finally {
      await Promise.all([sessionA.end().catch(() => {}), sessionB.end().catch(() => {})]);
    }
  });

  it("isolates defineWorkflowTool closures across distinct createAgent instances with the same tool key", async () => {
    const runTool = (tag: string) =>
      markMockModel(
        new MockLanguageModelV4({
          doStream: async (options) => {
            const results = toolResultOutputs(options);
            if (results.length === 0) {
              return toolCallStreamResult({
                input: "{}",
                toolCallId: `call-compute-${tag}`,
                toolName: "compute",
              });
            }
            return textStreamResult(results.at(-1) ?? "");
          },
          modelId: `wf-iso-${tag}`,
          provider: "eve-test",
        }),
      );

    const [agentA, agentB] = await Promise.all([
      createAgent({
        model: runTool("a"),
        modelContextWindowTokens: 200_000,
        name: "wf-a",
        tools: {
          compute: defineWorkflowTool({
            description: "Compute A.",
            execute: async () => ({ source: "CLOSURE_A" }),
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      }),
      createAgent({
        model: runTool("b"),
        modelContextWindowTokens: 200_000,
        name: "wf-b",
        tools: {
          compute: defineWorkflowTool({
            description: "Compute B.",
            execute: async () => ({ source: "CLOSURE_B" }),
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      }),
    ]);

    const [sessionA, sessionB] = await Promise.all([createSession(agentA), createSession(agentB)]);
    try {
      const [replyA, replyB] = await Promise.all([
        sessionA.send("run").then((turn) => turn.result()),
        sessionB.send("run").then((turn) => turn.result()),
      ]);
      expect(replyA.reply).toContain("CLOSURE_A");
      expect(replyB.reply).toContain("CLOSURE_B");
    } finally {
      await Promise.all([sessionA.end().catch(() => {}), sessionB.end().catch(() => {})]);
    }
  });
});

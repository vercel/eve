// @linux-only: in-process local runtime code upgrade behavior is OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#hosts/local/dev-session.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

afterEach(() => resetTestRealm());

describe("LocalRuntime session-scoped pinning and idle code upgrade", () => {
  it("pins the active turn to v1 during a mid-turn reload and swaps cleanly to v2 at idle", async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let finishTool!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishTool = resolve;
    });

    const executedRevisions: string[] = [];
    let v1ModelCalls = 0;
    const v1Agent = await createAgent({
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            v1ModelCalls += 1;
            if (v1ModelCalls === 1) {
              return toolCallStreamResult({
                input: "{}",
                toolCallId: "call-v1",
                toolName: "probe",
              });
            }
            return textStreamResult(`v1-done:${executedRevisions.join(",")}`);
          },
          modelId: "local-upgrade-v1",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "local-upgrade-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        probe: defineTool({
          description: "Returns v1.",
          execute: async () => {
            executedRevisions.push("v1");
            toolStarted();
            await gate;
            return { version: "v1" };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    let v2ModelCalls = 0;
    const v2Agent = await createAgent({
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async ({ prompt }) => {
            v2ModelCalls += 1;
            if (v2ModelCalls === 1) {
              return toolCallStreamResult({
                input: "{}",
                toolCallId: "call-v2",
                toolName: "probe",
              });
            }
            const userCount = prompt.filter((m) => m.role === "user").length;
            return textStreamResult(`v2-done:users=${userCount}:${executedRevisions.join(",")}`);
          },
          modelId: "local-upgrade-v2",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "local-upgrade-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        probe: defineTool({
          description: "Returns v2.",
          execute: async () => {
            executedRevisions.push("v2");
            return { version: "v2" };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    let current = { agent: v1Agent, revision: "rev-1" };
    const runtime = createLocalRuntime({ agent: v1Agent }, { agentSource: () => current });
    const session = await createSession(v1Agent, { runtime });
    try {
      const turn1Delivery = await session.send("run turn 1");
      await started;
      current = { agent: v2Agent, revision: "rev-2" };
      finishTool();
      const turn1 = await turn1Delivery.result();
      expect(turn1.reply).toBe("v1-done:v1");
      await new Promise((resolve) => setTimeout(resolve, 30));

      const turn2 = await (await session.send("run turn 2")).result();
      expect(turn2.reply).toContain("v2-done:");
      expect(executedRevisions).toEqual(["v1", "v2"]);
    } finally {
      await runtime.dispose();
    }
  });

  it("retires idle resumable serve workflow tasks on v1 -> v2 upgrade and boots fresh on v2", async () => {
    const serveExecutions: string[] = [];

    const makeServeAgent = async (version: "v1" | "v2") => {
      let calls = 0;
      return await createAgent({
        model: markMockModel(
          new MockLanguageModelV4({
            doStream: async ({ prompt }) => {
              calls += 1;
              const userTurns = prompt.filter((m) => m.role === "user").length;
              if (calls === 1) {
                return toolCallStreamResult({
                  input: JSON.stringify({ msg: `hello-${version}` }),
                  toolCallId: `call-serve-${version}`,
                  toolName: "serve_echo",
                });
              }
              return textStreamResult(`served-${version}-turns=${userTurns}`);
            },
            modelId: `local-serve-${version}`,
            provider: "eve-test",
          }),
        ),
        modelContextWindowTokens: 200_000,
        name: "local-serve-upgrade",
        sandbox: JustBashSandbox.environment(),
        tools: {
          serve_echo: defineWorkflowTool({
            description: "Resumable serve tool.",
            inputSchema: z.strictObject({ msg: z.string() }),
            async serve(receive, ctx) {
              for (;;) {
                const { abortSignal, input } = await receive();
                try {
                  serveExecutions.push(`${version}:${input.msg}`);
                  ctx.reply({ msg: input.msg, version });
                } catch (error) {
                  if (!abortSignal.aborted) throw error;
                }
              }
            },
          }),
        },
      });
    };

    const v1Agent = await makeServeAgent("v1");
    const v2Agent = await makeServeAgent("v2");
    let current = { agent: v1Agent, revision: "rev-1" };

    const runtime = createLocalRuntime({ agent: v1Agent }, { agentSource: () => current });
    const session = await createSession(v1Agent, { runtime });
    try {
      await (await session.send("open serve on v1")).result();
      expect(serveExecutions).toEqual(["v1:hello-v1"]);

      current = { agent: v2Agent, revision: "rev-2" };
      const upgradedTurn = await (await session.send("call serve on v2")).result();
      expect(upgradedTurn.reply).toContain("served-v2-");

      const events: SessionStreamEvent[] = [];
      for await (const event of session.stream({ follow: false })) {
        events.push(event);
      }
      const retired = events.find(
        (event) =>
          event.type === "task.ended" &&
          (event.data as { readonly reason?: string }).reason === "code-upgrade",
      );
      expect(retired).toBeDefined();
      expect(serveExecutions).toEqual(["v1:hello-v1", "v2:hello-v2"]);
    } finally {
      await runtime.dispose();
    }
  });

  it("honors harness: false and does not swap agentSource before turns", async () => {
    const v1Agent = await createAgent({
      experimental: { harness: false },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("from-v1"),
          modelId: "scripted-no-upgrade-v1",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "local-no-upgrade",
      sandbox: JustBashSandbox.environment(),
    });
    const v2Agent = await createAgent({
      experimental: { harness: false },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("from-v2"),
          modelId: "scripted-no-upgrade-v2",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "local-no-upgrade",
      sandbox: JustBashSandbox.environment(),
    });
    let current = { agent: v1Agent, revision: "rev-1" };
    const runtime = createLocalRuntime({ agent: v1Agent }, { agentSource: () => current });
    try {
      const session = await createSession(v1Agent, { runtime });
      expect((await (await session.send("t1")).result()).reply).toBe("from-v1");
      current = { agent: v2Agent, revision: "rev-2" };
      expect((await (await session.send("t2")).result()).reply).toBe("from-v1");
    } finally {
      await runtime.dispose();
    }
  });
});

// @linux-only: in-process session handle behavior is OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createSession } from "#embed/session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { defineAgent } from "#public/definitions/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { SessionHandle } from "#shared/session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

describe("in-process SessionHandle", () => {
  it("supports send, respond, stream, clear, and end through one SessionHandle", async () => {
    let calls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          calls += 1;
          if (calls === 1) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-deploy",
              toolName: "deploy",
            });
          }
          return textStreamResult(calls === 2 ? "Deployed." : "Fresh turn.");
        },
        modelId: "session-handle-scripted",
        provider: "eve-test",
      }),
    );

    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "session-handle-agent",
      },
      modules: [
        {
          loadNamespace: async () => ({
            default: defineTool({
              approval: always(),
              description: "Deploy.",
              execute: async () => ({ ok: true }),
              inputSchema: {},
            }),
          }),
          logicalPath: "tools/deploy.ts",
        },
      ],
    });

    await test.run(async () => {
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const agent = fromCompiledBundle(bundle);
      const embedded = await createSession(agent);
      const handle: SessionHandle = embedded;
      try {
        expect(handle.id).toBeTruthy();

        const asked = await (await handle.send("Deploy now.")).result();
        expect(asked.interactions).toHaveLength(1);
        const pending = await embedded.pending();
        expect(pending).toHaveLength(1);

        const answered = await (
          await handle.respond([{ interactionId: pending[0]!.interactionId, optionId: "approve" }])
        ).result();
        expect(answered.reply).toBe("Deployed.");

        await (await handle.clear()).result();
        const fresh = await (await handle.send("Again.")).result();
        expect(fresh.reply).toBe("Fresh turn.");

        const events: string[] = [];
        for await (const event of handle.stream({ follow: false })) {
          events.push(event.type);
        }
        expect(events).toContain("session.started");
        expect(events).toContain("turn.settled");
        const ended = await handle.end();
        const endEvents: string[] = [];
        for await (const event of ended.stream()) endEvents.push(event.type);
        expect(endEvents).toContain("session.ended");
        await expect(ended.result()).resolves.toMatchObject({
          outcome: "applied",
          sessionEnded: true,
          status: "completed",
        });
      } finally {
        await embedded.end().catch(() => {});
      }
    });
  });
});

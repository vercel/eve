// @linux-only: in-process session handle behavior is OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { defineAgent } from "#definitions/code-agent.js";
import { eve } from "#definitions/defaults.js";
import { createSession } from "#embed/session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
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

    const agent = defineAgent({
      model: { model, modelContextWindowTokens: 200_000 },
      name: "session-handle-agent",
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Deploy.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
    });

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
    } finally {
      await embedded.close();
    }
  });

  it("runs default sandbox tools and subagent delegation on a code-defined agent", async () => {
    let rootCalls = 0;
    const rootModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          rootCalls += 1;
          if (rootCalls === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ prompt: "Check the release." }),
              toolCallId: "call-reviewer",
              toolName: "reviewer",
            });
          }
          const sawToolResult = prompt.some(
            (message) =>
              message.role === "tool" &&
              message.content.some((part) => part.type === "tool-result"),
          );
          return textStreamResult(sawToolResult ? "Reviewer signed off." : "Missing result.");
        },
        modelId: "root-scripted",
        provider: "eve-test",
      }),
    );
    const reviewerModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Looks good."),
        modelId: "reviewer-scripted",
        provider: "eve-test",
      }),
    );

    const reviewer = defineAgent({
      description: "Reviews a release.",
      instructions: "Review the release.",
      model: { model: reviewerModel, modelContextWindowTokens: 200_000 },
      name: "reviewer",
    });
    const root = defineAgent({
      definitions: eve.defaults(),
      instructions: "Delegate release checks to reviewer.",
      model: { model: rootModel, modelContextWindowTokens: 200_000 },
      name: "release-lead",
      subagents: { reviewer },
    });

    const session = await createSession(root);
    try {
      const result = await (await session.send("Review v1.")).result();
      expect(result.reply).toBe("Reviewer signed off.");
    } finally {
      await session.close();
    }
  });
});

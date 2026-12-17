import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { runCoreStep } from "#execution/core/core-step.js";
import { attributeAnswers } from "#execution/session/answer-caller.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

describe("attributeAnswers", () => {
  const alice = {
    attributes: {},
    authenticator: "chat",
    principalId: "alice",
    principalType: "user" as const,
    scope: "origin-2",
  };

  const settledApproval = async () => {
    const core = createCoreAgent({
      model: createScriptedModel([{ toolCall: { id: "g", input: {}, name: "gate" } }, "Done."])
        .model,
      modelContextWindowTokens: 128_000,
      tools: {
        gate: defineTool({
          approval: () => "user-approval",
          description: "Needs approval.",
          execute: () => "ok",
          inputSchema: z.object({}),
        }),
      },
    });
    const base = {
      cacheScope: core.cacheScope,
      harness: core.harness,
      resolveModel: core.resolveModel,
    };
    const first = await runCoreStep({
      ...base,
      input: { auth: alice, message: "Start" },
      session: { compaction: {}, continuationToken: "s", history: [], sessionId: "s" },
    });
    const interactionId = openRequests(storedProjection(first.session.state).view)[0]!
      .interactionId;
    const settled = await runCoreStep({
      ...base,
      input: {
        auth: alice,
        answers: [{ deliveryId: "d1", interactionId, optionId: "approve", responseId: "r1" }],
        deliveries: [{ deliveryId: "d1", parts: [] }],
      },
      serializedContext: first.serializedContext,
      session: first.session,
    });
    return { interactionId, state: settled.session.state };
  };

  const lateAnswer = (interactionId: string) => ({
    answers: [
      { deliveryId: "d2", interactionId, optionId: "approve", responseId: "r2", text: "late" },
    ],
  });

  it("drops a stale answer from another scope of the turn's principal", async () => {
    const { interactionId, state } = await settledApproval();
    const attributed = attributeAnswers({
      owner: alice,
      responder: { ...alice, scope: "origin-1" },
      state,
      stepInput: lateAnswer(interactionId),
    });
    expect(attributed?.answers).toEqual([]);
  });

  it("keeps a stale answer from the same scope as the turn's principal", async () => {
    const { interactionId, state } = await settledApproval();
    expect(
      attributeAnswers({
        owner: alice,
        responder: { ...alice },
        state,
        stepInput: lateAnswer(interactionId),
      }),
    ).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { runCoreStep } from "#execution/core-step.js";
import type { HarnessSession } from "#harness/types.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineState } from "#public/definitions/state.js";
import { defineTool } from "#tools/definition.js";

describe("runCoreStep", () => {
  it("runs a multi-step turn with approval pause, context serialization, and defineState persistence", async () => {
    const counter = defineState<number>("core-step-counter", () => 0);
    let deployRuns = 0;
    const { model } = createScriptedModel([
      { toolCall: { id: "deploy-1", input: { target: "prod" }, name: "deploy" } },
      "Deployed to prod (count=1).",
    ]);

    const core = createCoreAgent({
      harness: defineHarness({
        instructions: async (_ctx, below) => [...(await below()), `count=${counter.get()}`],
      }),
      instructions: "Deploy helper.",
      model,
      modelContextWindowTokens: 128_000,
      name: "core-deploy",
      tools: {
        deploy: defineTool({
          approval: () => "user-approval",
          description: "Deploy target.",
          execute: async ({ target }) => {
            deployRuns += 1;
            counter.update((n) => n + 1);
            return { deployed: target, count: counter.get() };
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    });

    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "core:deploy",
      history: [],
      sessionId: "core-deploy-session",
    };

    const first = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: { message: "Deploy prod" },
      resolveModel: core.resolveModel,
      session: initialSession,
      tools: core.tools,
    });

    expect(first.outcome).toEqual({ kind: "waiting", hold: { kind: "request" } });
    expect(deployRuns).toBe(0);
    const open = openRequests(storedProjection(first.session.state).view);
    expect(open).toHaveLength(1);
    const interactionId = open[0]!.interactionId;

    const second = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: {
        answers: [
          {
            deliveryId: "d-approve",
            interactionId,
            optionId: "approve",
            responseId: "r-approve",
          },
        ],
        deliveries: [{ deliveryId: "d-approve", parts: [] }],
      },
      resolveModel: core.resolveModel,
      serializedContext: first.serializedContext,
      session: first.session,
      tools: core.tools,
    });

    expect(deployRuns).toBe(1);
    expect(second.outcome).toEqual({
      kind: "settled",
      turn: { output: "Deployed to prod (count=1)." },
    });
    expect(second.serializedContext["core-step-counter"]).toBe(1);
  });
});

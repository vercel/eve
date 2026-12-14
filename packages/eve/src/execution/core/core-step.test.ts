import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { attachClientContext } from "#shared/client-context.js";
import {
  AnswerRespondersKey,
  runCoreStep,
  stripResponderSteerInput,
} from "#execution/core/core-step.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineState } from "#definitions/authoring/state.js";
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

  it("allows an answer without giving the responder authority to steer the turn", async () => {
    const alice = {
      attributes: {},
      authenticator: "chat",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };
    const scripted = createScriptedModel([
      { toolCall: { id: "g", input: {}, name: "gate" } },
      "Complete.",
    ]);
    const core = createCoreAgent({
      model: scripted.model,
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
    const first = await runCoreStep({
      ...core,
      session: { compaction: {}, continuationToken: "s", history: [], sessionId: "s" },
      input: { auth: alice, message: "Start" },
    });
    const interactionId = openRequests(storedProjection(first.session.state).view)[0]!
      .interactionId;
    const respond = (prior: typeof first, auth: typeof alice) =>
      runCoreStep({
        ...core,
        session: prior.session,
        serializedContext: prior.serializedContext,
        input: attachClientContext(
          {
            auth,
            answers: [
              {
                deliveryId: auth.principalId,
                interactionId,
                optionId: "approve",
                responseId: auth.principalId,
              },
            ],
            deliveries: [{ deliveryId: auth.principalId, parts: [] }],
            message: `note from ${auth.principalId}`,
            ...(auth === bob && { outputSchema: { type: "object" }, context: ["foreign context"] }),
          },
          auth === bob ? ["foreign client context"] : undefined,
        ),
      });
    const blocked = await respond(first, bob);
    expect(blocked.outcome.kind).toBe("waiting");
    expect(blocked.session.outputSchema).toBeUndefined();
    const done = await respond(blocked, alice);
    expect(done.outcome.kind).toBe("settled");
    expect(done.serializedContext[AnswerRespondersKey.name]).toMatchObject({ alice, bob });
    const prompt = JSON.stringify(scripted.calls.at(-1)?.prompt);
    expect(prompt).toContain("note from alice");
    expect(prompt).not.toMatch(/note from bob|foreign (client )?context/);
  });
});

describe("stripResponderSteerInput", () => {
  const steeredBy = [
    { attributes: {}, authenticator: "chat", principalId: "bob", principalType: "user" as const },
  ];

  it("keeps responder metadata while dropping user-input steering fields", () => {
    const input: HarnessStepInput = {
      answers: [{ deliveryId: "d", interactionId: "i", optionId: "approve", responseId: "r" }],
      auth: null,
      authorizationCallbacks: [{ attemptId: "a", callback: {} as never, connectionName: "c" }],
      context: ["foreign context"],
      delegatedUsage: { report: { inputTokens: 3, outputTokens: 4 } } as never,
      deliveries: [{ deliveryId: "d", parts: [] }],
      history: [{ role: "user", text: "stale" }] as never,
      message: "responder note",
      outputSchema: { type: "object" },
      runtimeActionResults: [{ callId: "ra", result: { ok: true } }] as never,
      steeredBy,
      turnPolicy: "steer",
      uploadPolicy: "disabled",
    };

    const stripped = stripResponderSteerInput(attachClientContext(input, ["client"]));

    expect(stripped.message).toBeUndefined();
    expect(stripped.context).toBeUndefined();
    expect(stripped.history).toBeUndefined();
    expect(stripped.outputSchema).toBeUndefined();
    expect(stripped.turnPolicy).toBeUndefined();
    expect(stripped.uploadPolicy).toBeUndefined();
    expect(stripped).toEqual({
      answers: input.answers,
      auth: null,
      authorizationCallbacks: input.authorizationCallbacks,
      delegatedUsage: input.delegatedUsage,
      deliveries: [{ deliveryId: "d", parts: [] }],
      runtimeActionResults: input.runtimeActionResults,
      steeredBy,
    });
  });
});

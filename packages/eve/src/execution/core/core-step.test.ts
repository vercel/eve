import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { contextStorage } from "#context/container.js";
import { UploadPolicyKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { AnswerRespondersKey, runCoreStep } from "#execution/core/core-step.js";
import type { HarnessSession } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { attachClientContext } from "#shared/client-context.js";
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

  it("strips foreign smuggled payloads alongside answers while preserving same-principal responder attribution", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user" as const,
    };
    const seenPrompts: string[] = [];
    const toolCallers: (string | null)[] = [];

    const core = createCoreAgent({
      model: createScriptedModel((call) => {
        seenPrompts.push(JSON.stringify(call.prompt));
        if (seenPrompts.length === 1) {
          return {
            toolCall: { id: "c-secret", input: { action: "rotate" }, name: "sensitive_op" },
          };
        }
        return "Done.";
      }).model,
      modelContextWindowTokens: 128_000,
      tools: {
        sensitive_op: defineTool({
          approval: () => "user-approval",
          description: "Sensitive operation requiring Alice approval.",
          execute: async (_input, { session }) => {
            toolCallers.push(session.auth.current?.principalId ?? null);
            return "rotated";
          },
          inputSchema: z.object({ action: z.string() }),
        }),
      },
    });

    const step1 = await runCoreStep({
      agent: core.agent,
      input: {
        auth: alice,
        deliveries: [{ deliveryId: "d-alice-1", parts: [] }],
        message: "Rotate key",
      },
      resolveModel: core.resolveModel,
      session: {
        compaction: {},
        continuationToken: "s-mixed-core",
        history: [],
        sessionId: "s-mixed-core",
      },
      tools: core.tools,
    });
    const openId = openRequests(storedProjection(step1.session.state).view)[0]!.interactionId;

    const bobStep = await runCoreStep({
      agent: core.agent,
      input: attachClientContext(
        {
          answers: [
            {
              deliveryId: "d-bob-1",
              interactionId: openId,
              optionId: "approve",
              responder: bob,
              responseId: "resp-bob-1",
            },
          ],
          auth: bob,
          context: ["DIRECT_SMUGGLED_CONTEXT"],
          deliveries: [{ deliveryId: "d-bob-1", parts: [] }],
          message: "DIRECT_SMUGGLED_MESSAGE",
          outputSchema: { properties: { leaked: { type: "string" } }, type: "object" },
        },
        ["DIRECT_SMUGGLED_CLIENT_CONTEXT"],
      ),
      resolveModel: core.resolveModel,
      serializedContext: step1.serializedContext,
      session: step1.session,
      tools: core.tools,
    });
    expect(bobStep.outcome.kind).toBe("waiting");
    expect(toolCallers).toEqual([]);
    expect(seenPrompts.join("\n")).not.toContain("DIRECT_SMUGGLED_MESSAGE");
    expect(seenPrompts.join("\n")).not.toContain("DIRECT_SMUGGLED_CONTEXT");
    expect(seenPrompts.join("\n")).not.toContain("DIRECT_SMUGGLED_CLIENT_CONTEXT");

    const aliceStep = await runCoreStep({
      agent: core.agent,
      input: {
        answers: [
          {
            deliveryId: "d-alice-ans",
            interactionId: openId,
            optionId: "approve",
            responseId: "resp-alice-schema",
          },
        ],
        auth: alice,
        deliveries: [{ deliveryId: "d-alice-ans", parts: [] }],
        outputSchema: { properties: { status: { type: "string" } }, type: "object" },
      },
      resolveModel: core.resolveModel,
      serializedContext: bobStep.serializedContext,
      session: bobStep.session,
      tools: core.tools,
    });
    expect(aliceStep.outcome.kind).toBe("settled");
    expect(toolCallers).toEqual(["user_alice"]);
    const responders = aliceStep.serializedContext[AnswerRespondersKey.name] as
      | Record<string, unknown>
      | undefined;
    expect(responders?.["resp-alice-schema"]).toEqual(alice);
  });

  it("intersects active turn uploadPolicy in core-step and intake so steering inputs cannot widen it", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
    };
    const seenPolicies: unknown[] = [];
    const core = createCoreAgent({
      model: createScriptedModel([
        { toolCall: { id: "c-gate", input: {}, name: "gate" } },
        "Completed.",
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        gate: defineTool({
          approval: () => "user-approval",
          description: "Gated tool.",
          execute: async () => {
            seenPolicies.push(contextStorage.getStore()?.get(UploadPolicyKey));
            return "ok";
          },
          inputSchema: z.object({}),
        }),
      },
    });

    const first = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: {
        auth: alice,
        deliveries: [{ deliveryId: "d-up-1", parts: [] }],
        message: "Start with disabled uploads",
        uploadPolicy: "disabled",
      },
      resolveModel: core.resolveModel,
      session: {
        compaction: {},
        continuationToken: "s-upload-strict",
        history: [],
        sessionId: "s-upload-strict",
      },
      tools: core.tools,
    });
    expect(first.activeUploadPolicy).toBe("disabled");
    const openId = openRequests(storedProjection(first.session.state).view)[0]!.interactionId;

    const resumed = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: {
        answers: [
          {
            deliveryId: "d-up-2",
            interactionId: openId,
            optionId: "approve",
            responder: alice,
            responseId: "resp-up-2",
          },
        ],
        auth: alice,
        deliveries: [{ deliveryId: "d-up-2", parts: [] }],
        message: "Approve with looser policy",
        uploadPolicy: { allowedMediaTypes: "*", maxBytes: 10_000_000 },
      },
      resolveModel: core.resolveModel,
      serializedContext: first.serializedContext,
      session: first.session,
      tools: core.tools,
      uploadPolicy: first.activeUploadPolicy,
    });
    expect(resumed.outcome.kind).toBe("settled");
    expect(seenPolicies).toEqual(["disabled"]);
    expect(resumed.activeUploadPolicy).toBeUndefined();
  });

  it("intersects tighter non-disabled active uploadPolicy across paused slices without widening", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
    };
    const core = createCoreAgent({
      model: createScriptedModel([
        { toolCall: { id: "c-gate-1", input: {}, name: "gate" } },
        { toolCall: { id: "c-gate-2", input: {}, name: "gate" } },
      ]).model,
      modelContextWindowTokens: 128_000,
      tools: {
        gate: defineTool({
          approval: () => "user-approval",
          description: "Gated tool.",
          execute: async () => "ok",
          inputSchema: z.object({}),
        }),
      },
    });
    const first = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: {
        auth: alice,
        deliveries: [{ deliveryId: "d-lim-1", parts: [] }],
        message: "Start with tight limit",
        uploadPolicy: { allowedMediaTypes: ["image/png"], maxBytes: 100 },
      },
      resolveModel: core.resolveModel,
      session: {
        compaction: {},
        continuationToken: "s-upload-intersect",
        history: [],
        sessionId: "s-upload-intersect",
      },
      tools: core.tools,
    });
    const openId = openRequests(storedProjection(first.session.state).view)[0]!.interactionId;
    const second = await runCoreStep({
      agent: core.agent,
      capabilities: { requestInput: true },
      input: {
        answers: [
          {
            deliveryId: "d-lim-2",
            interactionId: openId,
            optionId: "approve",
            responder: alice,
            responseId: "resp-lim-2",
          },
        ],
        auth: alice,
        deliveries: [{ deliveryId: "d-lim-2", parts: [] }],
        message: "Try widening policy",
        uploadPolicy: { allowedMediaTypes: "*", maxBytes: 10_000 },
      },
      resolveModel: core.resolveModel,
      serializedContext: first.serializedContext,
      session: first.session,
      tools: core.tools,
      uploadPolicy: first.activeUploadPolicy,
    });
    expect(second.outcome.kind).toBe("waiting");
    expect(second.activeUploadPolicy).toEqual({
      allowedMediaTypes: ["image/png"],
      maxBytes: 100,
    });
  });
});

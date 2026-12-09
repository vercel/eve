// @linux-only: step retry semantics on the Workflow world
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { AnyEventRequest } from "@workflow/world";
import { MockLanguageModelV4 } from "ai/test";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { workflowEntry } from "#execution/session/entry.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { buildSerializedContext } from "#internal/testing/entry-test-helpers.js";
import { captureTurnEvents } from "#internal/testing/events.js";
import { startSessionOwner } from "#internal/testing/workflow-test-helpers.js";
import { getWorld, resumeHook } from "#internal/workflow/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

vi.setConfig({ testTimeout: 90_000 });

const STORE_LATENCY_MS = 20;

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

const ofType = <T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
) =>
  events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);

it("does not run an approved call again when the process dies as it runs", async () => {
  const prompts: string[] = [];
  const ran: string[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (call: LanguageModelV4CallOptions) => {
        prompts.push(JSON.stringify(call.prompt));
        return prompts.length === 1
          ? toolCallStreamResult({ input: "{}", toolCallId: "deploy", toolName: "deploy" })
          : textStreamResult("Checked the deploy.");
      },
      modelId: "approved-call-crash",
      provider: "eve-test",
    }),
  );
  let dead = false;
  let interrupted = 0;
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name: "approved-call-crash",
    },
    tools: {
      deploy: defineTool({
        approval: { request: always() },
        description: "Deploy billing for Alice.",
        execute: () => {
          ran.push("deploy");
          if (ran.length === 1) dead = true;
          return { done: "deploy" };
        },
        inputSchema: z.object({}).passthrough(),
      }),
    },
  });
  const continuationToken = "http:approved-call-crash";
  const events: SessionStreamEvent[] = [];
  await runtime.run(async () => {
    const world = await getWorld();
    const createBatch = world.events.createBatch;
    world.events.createBatch = undefined;
    const streams = world.streams;
    const { write: streamWrite, writeMulti: streamWriteMulti } = streams;
    const latency = () => new Promise((resolve) => setTimeout(resolve, STORE_LATENCY_MS));
    streams.write = async (...args) => {
      await latency();
      if (!dead) await streamWrite.apply(streams, args);
    };
    if (streamWriteMulti !== undefined) {
      streams.writeMulti = async (...args) => {
        await latency();
        if (!dead) await streamWriteMulti.apply(streams, args);
      };
    }
    const create = world.events.create.bind(world.events);
    let sessionId: string | undefined;
    const spy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
      const [runId, event] = args as [string, AnyEventRequest];
      if (dead && runId === sessionId && event.eventType === "step_completed") {
        dead = false;
        interrupted += 1;
        forgetSessionLive(runId);
        throw new Error("Process exited after the tool ran, before its step completed");
      }
      return await create(...args);
    });
    const run = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Help Alice with her account." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: {
          ...buildSerializedContext({ auth: ALICE, channelKind: "http", continuationToken }),
          "eve.capabilities": { requestInput: true },
        },
      },
    ]);
    sessionId = run.runId;
    const stream = captureTurnEvents(run);
    const next = async (label: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = await Promise.race([
        stream.nextTurn(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out waiting for ${label} after: ${events.map((event) => event.type).join(", ")}`,
                ),
              ),
            60_000,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      events.push(...read);
      return read;
    };
    try {
      await next("deploy approval");
      const [opened] = ofType(events, "interaction.opened");
      await resumeHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
        auth: ALICE,
        delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
        kind: "send",
        payload: { answers: [{ interactionId: opened!.data.interactionId, optionId: "approve" }] },
      });
      while (ofType(await next("reply after the crash"), "turn.settled").length === 0);
    } finally {
      stream.dispose();
      spy.mockRestore();
      world.events.createBatch = createBatch;
      streams.write = streamWrite;
      streams.writeMulti = streamWriteMulti;
      await run.cancel().catch(() => {});
    }
  });
  const deploys = ofType(events, "call.requested").filter(
    ({ data }) => data.capability.name === "deploy",
  );
  expect(interrupted).toBe(1);
  expect(deploys).toHaveLength(1);
  expect(ran).toEqual(["deploy"]);
  expect(ofType(events, "call.settled").map(({ data }) => data.outcome)).toEqual(["abandoned"]);
  expect(prompts.at(-1)).toContain("The call may or may not have taken effect.");
});

import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { SessionAuthContext } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { buildSerializedContext, captureEvents } from "#internal/testing/entry-test-helpers.js";
import { filterEventsByType } from "#internal/testing/events.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import { defineModel } from "#models/definition.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "development");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function callerWith(gatewayRef: string, principalId = "user-1"): SessionAuthContext {
  return {
    attributes: { gatewayRef },
    authenticator: "test-idp",
    issuer: "test-idp",
    principalId,
    principalType: "user",
  };
}

function isTurnSettled(event: SessionStreamEvent): boolean {
  return event.type === "turn.settled";
}

function isApprovalOpened(event: SessionStreamEvent): boolean {
  return event.type === "interaction.opened" && event.data.request.kind === "approval";
}

const gatedAction = {
  loadNamespace: async () => ({
    default: defineTool({
      approval: always(),
      description: "Action requiring approval.",
      execute: async () => ({ ran: true }),
      inputSchema: {},
    }),
  }),
  logicalPath: "tools/gated_action.ts",
};

async function withGatewaySession(
  name: string,
  body: (session: {
    readonly refsSeen: string[];
    readonly send: (auth: SessionAuthContext, message: string) => Promise<void>;
    readonly answer: (auth: SessionAuthContext, interactionId: string) => Promise<void>;
    readonly nextUntil: (
      label: string,
      matches: (event: SessionStreamEvent) => boolean,
    ) => Promise<SessionStreamEvent[]>;
  }) => Promise<void>,
  firstMessage = "first",
) {
  const refsSeen: string[] = [];
  const modelFor = (ref: string) =>
    defineModel({
      auth: { getToken: async () => ({ token: ref }) },
      authKey: "gateway",
      create: ({ token }) =>
        markMockModel(
          new MockLanguageModelV4({
            doStream: async ({ prompt }) => {
              refsSeen.push(token);
              const ranTool = prompt.some((message) => message.role === "tool");
              return ranTool
                ? textStreamResult("ok")
                : prompt.some((message) => JSON.stringify(message).includes("gated"))
                  ? toolCallStreamResult({
                      input: "{}",
                      toolCallId: "call-gated",
                      toolName: "gated_action",
                    })
                  : textStreamResult("ok");
            },
            modelId: "gateway-model",
            provider: "eve-test",
          }),
        ),
      id: "gateway/model",
    });
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic((ctx) => ({
          model: modelFor(String(ctx.session.auth.current?.attributes.gatewayRef)),
          modelContextWindowTokens: 200_000,
        })),
      }),
      name,
    },
    modules: [gatedAction],
  });
  await runtime.run(async () => {
    const continuationToken = `http:${name}`;
    const run = await startTestSession("in-process", {
      kind: "initial",
      ownerDeploymentId: "dpl_inline",
      input: { message: firstMessage },
      serializedContext: {
        ...buildSerializedContext({
          auth: { ...callerWith("ref-1") },
          channelKind: "http",
          continuationToken,
        }),
        "eve.capabilities": { requestInput: true },
      },
    });
    const stream = captureEvents(run);
    const delivery = () =>
      createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" });
    try {
      await body({
        refsSeen,
        nextUntil: stream.nextUntil,
        send: async (auth, message) => {
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth,
            kind: "send",
            delivery: delivery(),
            payload: { message },
          });
        },
        answer: async (auth, interactionId) => {
          await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
            auth,
            kind: "send",
            delivery: delivery(),
            payload: { answers: [{ interactionId, optionId: "approve" }] },
          });
        },
      });
    } finally {
      stream.dispose();
      await run.cancel();
    }
  });
}

describe("the auth attributes a model and its tools read", () => {
  it("come from the new message when the same principal follows up between turns", async () => {
    await withGatewaySession("auth-refresh-between-turns", async (session) => {
      await session.nextUntil("first turn", isTurnSettled);
      await session.send(callerWith("ref-2"), "second");
      await session.nextUntil("second turn", isTurnSettled);
      expect(session.refsSeen).toEqual(["ref-1", "ref-2"]);
    });
  });

  it("come from the same principal's approval answer, not from before the approval", async () => {
    await withGatewaySession(
      "auth-refresh-approval-answer",
      async (session) => {
        const asked = await session.nextUntil("approval", isApprovalOpened);
        const interaction = filterEventsByType(asked, "interaction.opened").at(-1)!;
        await session.answer(callerWith("ref-2"), interaction.data.interactionId);
        await session.nextUntil("settled turn", isTurnSettled);
        expect(session.refsSeen).toEqual(["ref-1", "ref-2"]);
      },
      "first gated",
    );
  });

  it("stay the caller's when the same principal's answer matches no open request", async () => {
    await withGatewaySession(
      "auth-refresh-ignored-answer",
      async (session) => {
        const asked = await session.nextUntil("approval", isApprovalOpened);
        const interaction = filterEventsByType(asked, "interaction.opened").at(-1)!;
        await session.answer(callerWith("ref-ignored"), "no-such-interaction");
        await session.answer(callerWith("ref-2"), interaction.data.interactionId);
        await session.nextUntil("settled turn", isTurnSettled);
        expect(session.refsSeen).toEqual(["ref-1", "ref-2"]);
      },
      "first gated",
    );
  });

  it("stay the caller's when another principal answers the approval", async () => {
    await withGatewaySession(
      "auth-refresh-other-principal",
      async (session) => {
        const asked = await session.nextUntil("approval", isApprovalOpened);
        const interaction = filterEventsByType(asked, "interaction.opened").at(-1)!;
        await session.answer(callerWith("bob-ref", "bob"), interaction.data.interactionId);
        await session.nextUntil("refusal", (event) => event.type === "response.settled");
        await session.answer(callerWith("ref-1"), interaction.data.interactionId);
        await session.nextUntil("settled turn", isTurnSettled);
        expect(session.refsSeen).toEqual(["ref-1", "ref-1"]);
      },
      "first gated",
    );
  });
});

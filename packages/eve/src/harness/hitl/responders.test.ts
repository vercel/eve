import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { withCoreHost } from "#context/core-host.js";
import { SessionKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { checkResponders, weighResponders } from "#harness/hitl/responders.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { ToolAuthProvider } from "#tools/auth.js";

const RESPONDER = Object.freeze({
  attributes: Object.freeze({}),
  authenticator: "test",
  principalId: "bob",
  principalType: "user" as const,
});

const PROVIDER: ToolAuthProvider = {
  getToken: async () => ({ token: "unused" }),
};

function pendingApprovalView(): SessionView {
  const tables = emptySessionView();
  (tables.responses as Record<string, unknown>)["resp-1"] = {
    interactionId: "ask-1",
    introducedAt: 1,
    responseId: "resp-1",
    status: "submitted",
    value: { optionId: "approve" },
  };
  return {
    projection: { ...initialSessionProjection(), view: tables },
    relayedRequestIds: new Set(),
    responders: { "resp-1": { expiresAt: 10_000, responder: RESPONDER } },
    signIns: [],
    turn: {
      batches: [
        {
          assistant: [],
          key: { sequence: 0, stepIndex: 0, turnId: "turn-0" },
          work: {
            "call-1": {
              call: { input: {}, toolName: "deploy" },
              phase: {
                approval: {
                  interactionId: "ask-1",
                  request: { kind: "approval", prompt: "Approve deploy?" },
                  responseAuth: true,
                },
                kind: "awaiting_approval",
              },
            },
          },
        },
      ],
      remembered: {},
    },
  };
}

function sessionContext(): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: RESPONDER, initiator: RESPONDER },
    sessionId: "session-1",
    turn: { id: "turn-0", sequence: 0 },
  });
  return ctx;
}

describe("weighResponders standalone response auth", () => {
  it.each([
    [
      "getToken",
      async (auth: { getToken: (provider: ToolAuthProvider) => Promise<unknown> }) => {
        await auth.getToken(PROVIDER);
        return { status: "allowed" as const };
      },
    ],
    [
      "requireAuth",
      (auth: { requireAuth: (provider: ToolAuthProvider) => never }) => {
        auth.requireAuth(PROVIDER);
        return { status: "allowed" as const };
      },
    ],
  ])(
    "fails closed when a response policy calls %s on a standalone host",
    async (_method, policy) => {
      const errors: unknown[] = [];
      const definition = {
        approval: {
          request: () => "user-approval",
          response: async ({ auth }) => {
            try {
              return await policy(auth);
            } catch (error) {
              errors.push(error);
              throw error;
            }
          },
        },
        description: "deploy",
        execute: async () => "done",
        inputSchema: jsonSchema({ type: "object" }),
        name: "deploy",
      } as HarnessToolDefinition;

      const ctx = sessionContext();
      const weighed = await withCoreHost({}, () =>
        contextStorage.run(ctx, () =>
          weighResponders(pendingApprovalView(), {
            ctx,
            now: 100,
            tools: async () => new Map([["deploy", definition]]),
          }),
        ),
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(Error);
      expect((errors[0] as Error).message).toMatch(/full eve host/u);
      expect(weighed.events).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            outcome: "failed",
            responseId: "resp-1",
          }),
          type: "response.settled",
        }),
      ]);
    },
  );
});

describe("checkResponders expired interactions", () => {
  it("refuses direct answers targeting an interaction already settled as expired", () => {
    const tables = emptySessionView();
    (tables.interactions as Record<string, unknown>)["ask-expired"] = {
      interactionId: "ask-expired",
      introducedAt: 1,
      outcome: "expired",
      request: {
        expiresAt: "2026-12-23T12:00:10.000Z",
        kind: "approval",
        prompt: "Approve deploy?",
      },
      status: "settled",
      subject: { callId: "call-1" },
    };
    const view: SessionView = {
      projection: { ...initialSessionProjection(), view: tables },
      relayedRequestIds: new Set(),
      responders: {},
      signIns: [],
      turn: { batches: [], remembered: {} },
    };
    const checked = checkResponders(
      view,
      {
        answers: [
          {
            deliveryId: "del-1",
            interactionId: "ask-expired",
            optionId: "approve",
            responder: RESPONDER,
            responseId: "resp-late",
          },
        ],
      },
      Date.parse("2026-12-23T12:00:15.000Z"),
      undefined,
    );
    expect(checked.admit).toEqual([]);
    expect(checked.refused).toEqual([{ reason: "Interaction timed out", responseId: "resp-late" }]);
  });

  it("refuses a pending responder answer in weighResponders once its approval deadline has passed", async () => {
    const view = pendingApprovalView();
    (view.projection.view.interactions as Record<string, unknown>)["ask-1"] = {
      interactionId: "ask-1",
      introducedAt: 1,
      request: {
        expiresAt: "2026-12-23T12:00:30.000Z",
        kind: "approval",
        prompt: "Approve deploy?",
      },
      status: "open",
      subject: { callId: "call-1" },
    };
    const policyCalls: number[] = [];
    const definition = {
      approval: {
        request: () => "user-approval",
        response: async () => {
          policyCalls.push(1);
          return { status: "allowed" as const };
        },
      },
      description: "deploy",
      execute: async () => "done",
      inputSchema: jsonSchema({ type: "object" }),
      name: "deploy",
    } as HarnessToolDefinition;

    const ctx = sessionContext();
    const weighed = await withCoreHost({}, () =>
      contextStorage.run(ctx, () =>
        weighResponders(
          {
            ...view,
            responders: {
              "resp-1": {
                expiresAt: Date.parse("2026-12-23T12:10:00.000Z"),
                responder: RESPONDER,
              },
            },
          },
          {
            ctx,
            now: Date.parse("2026-12-23T12:00:40.000Z"),
            tools: async () => new Map([["deploy", definition]]),
          },
        ),
      ),
    );

    expect(policyCalls).toEqual([]);
    expect(weighed.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Interaction timed out",
          responseId: "resp-1",
        }),
        type: "response.settled",
      }),
    ]);
  });
});
